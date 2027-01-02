import type { NextFunction, Request, Response } from 'express';
import { getAuthPool, withTenantTransaction } from '../db.ts';
import { hashToken } from './security.ts';
import { SESSION_AUTH_QUERY } from './sessionQuery.ts';
import { isKnownTenantRole, isTenantRoleAllowed, type TenantRole } from './tenantRoles.ts';
import type { AuthorizationPrincipal } from './authorizationPrincipal.ts';

const SESSION_COOKIE = process.env.NODE_ENV === 'production' ? '__Host-pos_session' : 'pos_session';

export interface AuthenticatedRequest extends Request {
  // Internal-only authorization context. Never serialize or log sessionTokenHash.
  auth?: AuthorizationPrincipal;
  tenantAccess?: { tenantId: string; role: string; tier: string; lifecycle: string };
}

function cookieValue(req: Request, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const item of raw.split(';')) {
    const index = item.indexOf('=');
    if (index < 0 || item.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(item.slice(index + 1).trim()); } catch { return null; }
  }
  return null;
}


/**
 * Gate App Owner-only routes after requireSession has freshly validated the
 * session and active platform_owner_authorizations ledger row.
 *
 * Never use this middleware without requireSession immediately before it.
 * Browser-provided owner flags are not read.
 */
export function requirePlatformOwner(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  if (!req.auth) {
    res.status(401).json({ error: 'Sign-in required.' });
    return;
  }
  if (req.auth.isPlatformOwner !== true) {
    res.status(403).json({ error: 'Active App Owner authorization is required.' });
    return;
  }
  next();
}

export function requireTenantRoles(...allowedRoles: TenantRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const role = req.tenantAccess?.role;
    if (!isTenantRoleAllowed(role, allowedRoles)) {
      res.status(403).json({ error: 'Your tenant role is not permitted to perform this action.' });
      return;
    }
    next();
  };
}

export async function requireSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const raw = cookieValue(req, SESSION_COOKIE);
  if (!raw) {
    res.status(401).json({ error: 'Sign-in required.' });
    return;
  }
  try {
    const tokenHash = hashToken(raw);
    const result = await getAuthPool().query(SESSION_AUTH_QUERY, [tokenHash]);
    if (!result.rowCount) {
      res.status(401).json({ error: 'Session expired or revoked.' });
      return;
    }
    const row = result.rows[0];
    req.auth = {
      userId: row.user_id,
      googleSub: row.google_sub,
      email: row.email,
      isPlatformOwner: row.is_platform_owner,
      sessionTokenHash: tokenHash,
    };
    next();
  } catch {
    res.status(503).json({ error: 'Authentication service unavailable.' });
  }
}

export async function requireTenantAccess(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.auth) {
    res.status(401).json({ error: 'Sign-in required.' });
    return;
  }
  try {
    // Membership is the source of tenant authority. Do not join RLS-protected
    // tenant/subscription tables before setting the verified tenant GUCs.
    const authClient = await getAuthPool().connect();
    let memberships;
    try {
      await authClient.query('BEGIN');
      await authClient.query("SELECT set_config('app.current_user_id', $1, true)", [req.auth.userId]);
      memberships = await authClient.query(
        `SELECT tenant_id, role
           FROM public.tenant_memberships
          WHERE user_id=$1 AND status='active'
          ORDER BY created_at ASC`,
        [req.auth.userId],
      );
      await authClient.query('COMMIT');
    } catch (error) {
      await authClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      authClient.release();
    }
    if (memberships.rowCount !== 1) {
      res.status(403).json({
        error: memberships.rowCount
          ? 'Multiple active tenant memberships require an explicit server-validated tenant selection.'
          : 'No active tenant membership.',
      });
      return;
    }

    const membership = memberships.rows[0];
    if (!isKnownTenantRole(membership.role)) {
      res.status(403).json({ error: 'Tenant membership role is invalid or unsupported.' });
      return;
    }
    const tenant = await withTenantTransaction(membership.tenant_id, async (client) => {
      const result = await client.query(
        `SELECT t.tenant_id,t.tier::text AS tier,t.status::text AS lifecycle,
                t.trial_ends_at,t.grace_ends_at,t.payment_status::text AS payment_status,
                s.current_period_end,s.trial_end,s.grace_end
           FROM public.tenants t
           LEFT JOIN LATERAL (
             SELECT current_period_end,trial_end,grace_end
               FROM public.subscriptions
              WHERE tenant_id=t.tenant_id
              ORDER BY updated_at DESC,created_at DESC LIMIT 1
           ) s ON true
          WHERE t.tenant_id=$1
            AND t.status::text IN ('Active','Trial','Grace')`,
        [membership.tenant_id],
      );
      return result.rows[0] ?? null;
    });
    if (!tenant) {
      res.status(403).json({ error: 'Tenant is suspended, deleted, or unavailable.' });
      return;
    }

    const now = Date.now();
    const future = (value: string | Date | null) => value !== null && new Date(value).getTime() > now;
    const activePaid = tenant.lifecycle === 'Active'
      && tenant.payment_status === 'Paid'
      && future(tenant.current_period_end);
    const activeTrial = tenant.lifecycle === 'Trial'
      && (future(tenant.trial_ends_at) || future(tenant.trial_end));
    const activeGrace = tenant.lifecycle === 'Grace'
      && (future(tenant.grace_ends_at) || future(tenant.grace_end));
    if (!activePaid && !activeTrial && !activeGrace) {
      res.status(403).json({ error: 'Tenant subscription is not currently entitled to POS access.' });
      return;
    }
    req.tenantAccess = {
      tenantId: tenant.tenant_id,
      role: membership.role,
      tier: tenant.tier,
      lifecycle: tenant.lifecycle,
    };
    next();
  } catch {
    res.status(503).json({ error: 'Tenant authorization service unavailable.' });
  }
}

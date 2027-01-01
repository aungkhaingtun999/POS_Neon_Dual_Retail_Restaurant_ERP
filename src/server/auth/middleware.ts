import type { NextFunction, Request, Response } from 'express';
import { pool } from '../db.ts';
import { hashToken } from './security.ts';

const SESSION_COOKIE = process.env.NODE_ENV === 'production' ? '__Host-pos_session' : 'pos_session';

export interface AuthenticatedRequest extends Request {
  auth?: { userId: string; googleSub: string; email: string; isPlatformOwner: boolean };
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

export async function requireSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const raw = cookieValue(req, SESSION_COOKIE);
  if (!raw) {
    res.status(401).json({ error: 'Sign-in required.' });
    return;
  }
  try {
    const result = await pool.query(
      `SELECT u.id AS user_id,u.google_sub,u.email,
              EXISTS(SELECT 1 FROM public.platform_owner_authorizations po
                     WHERE po.user_id=u.id AND po.status='active') AS is_platform_owner
       FROM public.auth_sessions s
       JOIN public.app_users u ON u.id=s.user_id
       WHERE s.session_token_hash=$1 AND s.revoked_at IS NULL
         AND s.expires_at > now() AND u.status='active'`,
      [hashToken(raw)],
    );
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
    };
    await pool.query('UPDATE public.auth_sessions SET last_seen_at=now() WHERE session_token_hash=$1', [hashToken(raw)]);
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
  // This middleware intentionally does not accept tenant_id from query/body/header.
  // A user with multiple active memberships must use a future server-validated tenant selector.
  try {
    const result = await pool.query(
      `SELECT tm.tenant_id,tm.role,t.tier::text AS tier,t.status::text AS lifecycle,
              t.trial_ends_at,t.grace_ends_at,t.payment_status::text AS payment_status,
              s.current_period_end,s.trial_end,s.grace_end
       FROM public.tenant_memberships tm
       JOIN public.tenants t ON t.tenant_id=tm.tenant_id
       LEFT JOIN LATERAL (
         SELECT current_period_end,trial_end,grace_end
         FROM public.subscriptions
         WHERE tenant_id=t.tenant_id
         ORDER BY updated_at DESC,created_at DESC LIMIT 1
       ) s ON true
       WHERE tm.user_id=$1 AND tm.status='active'
         AND t.status::text IN ('Active','Trial','Grace')
       ORDER BY tm.created_at ASC`,
      [req.auth.userId],
    );
    if (result.rowCount !== 1) {
      res.status(403).json({ error: result.rowCount ? 'Multiple active tenant memberships require an explicit server-validated tenant selection.' : 'No active tenant membership.' });
      return;
    }
    const tenant = result.rows[0];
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
      role: tenant.role,
      tier: tenant.tier,
      lifecycle: tenant.lifecycle,
    };
    next();
  } catch {
    res.status(503).json({ error: 'Tenant authorization service unavailable.' });
  }
}

import { Router, type Request } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { createHash, randomBytes } from 'node:crypto';
import { getAuthPool, pool } from '../db.ts';
import { revokeSessionWithAuthorizationLock } from './revokeSession.ts';
import { createAuthRateLimiter } from './rateLimit.ts';
import { clearSessionCookie, createOpaqueToken, hashToken, sessionCookie } from './security.ts';
import { requireSession, requireTenantAccess, type AuthenticatedRequest } from './middleware.ts';

export const authRouter = Router();

const COOKIE_NAME = process.env.NODE_ENV === 'production' ? '__Host-pos_oauth_state' : 'pos_oauth_state';
const SESSION_COOKIE_NAME = process.env.NODE_ENV === 'production' ? '__Host-pos_session' : 'pos_session';
const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI;
const oauth = clientId && clientSecret && redirectUri
  ? new OAuth2Client(clientId, clientSecret, redirectUri)
  : null;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function cookie(name: string, value: string, maxAge: number): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function clearCookie(name: string): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function configuredOwnerSubjects(): Set<string> {
  return new Set((process.env.PLATFORM_OWNER_GOOGLE_SUBS ?? '')
    .split(',').map((value) => value.trim()).filter(Boolean));
}

authRouter.get('/google/start', createAuthRateLimiter('google-start', 10, 900), async (_req, res) => {
  if (!oauth || !clientId) {
    res.status(503).json({ error: 'Google sign-in is not configured on this server.' });
    return;
  }
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  try {
    await getAuthPool().query(
      `INSERT INTO public.auth_oauth_transactions(state_hash,nonce_hash,expires_at)
       VALUES ($1,$2,$3)`,
      [sha256(state), sha256(nonce), expiresAt],
    );
    res.setHeader('Set-Cookie', cookie(COOKIE_NAME, state, 300));
    res.redirect(oauth.generateAuthUrl({
      scope: ['openid', 'email', 'profile'],
      response_type: 'code',
      state,
      nonce,
      prompt: 'select_account',
      access_type: 'online',
    }));
  } catch {
    res.status(503).json({ error: 'Unable to start secure Google sign-in.' });
  }
});

authRouter.get('/google/callback', createAuthRateLimiter('google-callback', 20, 900), async (req, res) => {
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const stateCookie = readCookie(req, COOKIE_NAME);
  res.setHeader('Set-Cookie', clearCookie(COOKIE_NAME));
  if (!oauth || !clientId || !state || !code || !stateCookie || state !== stateCookie) {
    res.status(400).json({ error: 'Google sign-in could not be verified. Please restart sign-in.' });
    return;
  }

  const authDatabase = getAuthPool();
  let nonceHash: string;
  // Consume the OAuth state in a short transaction before contacting Google.
  // Never hold a PostgreSQL row lock across an external network request.
  const stateClient = await authDatabase.connect().catch(() => null);
  if (!stateClient) {
    res.status(503).json({ error: 'Authentication service unavailable.' });
    return;
  }
  try {
    await stateClient.query('BEGIN');
    const tx = await stateClient.query(
      `SELECT nonce_hash FROM public.auth_oauth_transactions
       WHERE state_hash=$1 AND consumed_at IS NULL AND expires_at > now()
       FOR UPDATE`,
      [sha256(state)],
    );
    if (!tx.rowCount) {
      await stateClient.query('ROLLBACK');
      res.status(400).json({ error: 'Sign-in request expired or was already used.' });
      return;
    }
    const consumed = await stateClient.query(
      `UPDATE public.auth_oauth_transactions SET consumed_at=now()
       WHERE state_hash=$1 AND consumed_at IS NULL
       RETURNING state_hash`,
      [sha256(state)],
    );
    if (!consumed.rowCount) {
      await stateClient.query('ROLLBACK');
      res.status(400).json({ error: 'Sign-in request expired or was already used.' });
      return;
    }
    nonceHash = tx.rows[0].nonce_hash;
    await stateClient.query('COMMIT');
  } catch {
    await stateClient.query('ROLLBACK').catch(() => undefined);
    res.status(503).json({ error: 'Authentication service unavailable.' });
    return;
  } finally {
    stateClient.release();
  }

  let payload: { sub: string; email: string; nonce: string; name?: string; picture?: string };
  try {
    const tokens = await oauth.getToken(code);
    if (!tokens.tokens.id_token) throw new Error('Missing Google ID token.');
    const ticket = await oauth.verifyIdToken({ idToken: tokens.tokens.id_token, audience: clientId });
    const verifiedPayload = ticket.getPayload();
    if (!verifiedPayload?.sub || verifiedPayload.email_verified !== true || !verifiedPayload.email) {
      throw new Error('Google identity is not verified.');
    }
    if (!verifiedPayload.nonce || sha256(verifiedPayload.nonce) !== nonceHash) {
      throw new Error('Google nonce validation failed.');
    }
    if (typeof req.query.nonce === 'string') {
      throw new Error('Unexpected nonce query parameter.');
    }
    payload = {
      sub: verifiedPayload.sub,
      email: verifiedPayload.email,
      nonce: verifiedPayload.nonce,
      name: verifiedPayload.name,
      picture: verifiedPayload.picture,
    };
  } catch {
    res.status(401).json({ error: 'Google sign-in was rejected. Please restart sign-in.' });
    return;
  }

  const db = await authDatabase.connect().catch(() => null);
  if (!db) {
    res.status(503).json({ error: 'Authentication service unavailable.' });
    return;
  }
  try {
    await db.query('BEGIN');
    const userResult = await db.query(
      `INSERT INTO public.app_users(google_sub,email,email_verified,display_name,avatar_url,last_login_at)
       VALUES ($1,$2,true,$3,$4,now())
       ON CONFLICT (google_sub) DO UPDATE SET
         email=EXCLUDED.email,email_verified=true,display_name=EXCLUDED.display_name,
         avatar_url=EXCLUDED.avatar_url,last_login_at=now(),updated_at=now()
       WHERE public.app_users.status='active'
       RETURNING id,google_sub,email,status`,
      [payload.sub, payload.email, payload.name ?? null, payload.picture ?? null],
    );
    if (!userResult.rowCount) throw new Error('This account is not active.');

    const user = userResult.rows[0];
    // Auth RLS scopes membership reads and audit inserts to this verified user.
    await db.query("SELECT set_config('app.current_user_id', $1, true)", [user.id]);
    const owner = configuredOwnerSubjects().has(user.google_sub);
    const ownerResult = owner
      ? await db.query(
          `INSERT INTO public.platform_owner_authorizations(user_id,status,granted_at)
           VALUES ($1,'active',now())
           ON CONFLICT (user_id) DO NOTHING`,
          [user.id],
        )
      : { rowCount: 0, rows: [] };
    const ownerStatus = owner
      ? await db.query(
          `SELECT id FROM public.platform_owner_authorizations WHERE user_id=$1 AND status='active'`,
          [user.id],
        )
      : { rowCount: 0, rows: [] };
    const membership = await db.query(
      `SELECT tenant_id,role
         FROM public.tenant_memberships
        WHERE user_id=$1 AND status='active'`,
      [user.id],
    );
    const ownerAuthorized = ownerResult.rowCount === 1 || ownerStatus.rowCount === 1;
    if (!ownerAuthorized && membership.rowCount === 0) {
      await db.query(
        `INSERT INTO public.auth_audit_events(user_id,event_type,details)
         VALUES ($1,'membership_access_denied','{"reason":"no_active_membership"}'::jsonb)`,
        [user.id],
      );
      await db.query('COMMIT');
      res.status(403).json({ error: 'Identity verified, but App Owner approval or active tenant membership is required.' });
      return;
    }

    const rawSession = createOpaqueToken();
    const ttl = Math.min(Math.max(Number(process.env.AUTH_SESSION_TTL_SECONDS ?? 28800), 300), 86400);
    await db.query(
      `INSERT INTO public.auth_sessions(user_id,session_token_hash,expires_at)
       VALUES ($1,$2,now()+($3 * interval '1 second'))`,
      [user.id, hashToken(rawSession), ttl],
    );
    await db.query(
      `INSERT INTO public.auth_audit_events(user_id,event_type,details)
       VALUES ($1,'google_login_succeeded',$2::jsonb)`,
      [user.id, JSON.stringify({ ownerAuthorized, activeMembershipCount: membership.rowCount })],
    );
    await db.query('COMMIT');
    res.setHeader('Set-Cookie', sessionCookie(rawSession, ttl));
    res.redirect('/auth/complete');
  } catch {
    await db.query('ROLLBACK').catch(() => undefined);
    res.status(503).json({ error: 'Authentication service unavailable.' });
  } finally {
    db.release();
  }
});

authRouter.post('/logout', async (req, res) => {
  const token = readCookie(req, SESSION_COOKIE_NAME);
  res.setHeader('Set-Cookie', clearSessionCookie());
  if (!token) {
    res.status(204).end();
    return;
  }
  try {
    await revokeSessionWithAuthorizationLock(hashToken(token), pool, getAuthPool());
    // The browser cookie is cleared and the server-side revoke transaction
    // either committed or the session was already absent/revoked.
    res.status(204).end();
  } catch {
    // Cookie clearing is best-effort local sign-out; do not report server-side
    // revocation as successful when the coordinated database transaction failed.
    res.status(503).json({ error: 'Local sign-out completed, but server-side session revocation could not be confirmed. Please retry sign-out.' });
  }
});

authRouter.get('/me', requireSession, (req, res) => {
  const auth = (req as AuthenticatedRequest).auth!;
  res.json({
    authenticated: true,
    user: { id: auth.userId, email: auth.email },
    platformOwner: auth.isPlatformOwner,
  });
});

authRouter.get('/tenant-access', requireSession, requireTenantAccess, (req, res) => {
  const access = (req as AuthenticatedRequest).tenantAccess!;
  res.json({ authorized: true, tenant: access });
});

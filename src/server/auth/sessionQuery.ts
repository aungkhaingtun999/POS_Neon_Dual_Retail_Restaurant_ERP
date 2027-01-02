/**
 * Atomically validates and touches a session in one statement.
 *
 * Combining the validity predicates with the UPDATE prevents a logout/revocation
 * that wins the row lock from being bypassed by a stale preceding SELECT.
 */
export const SESSION_AUTH_QUERY = `
  UPDATE public.auth_sessions AS s
     SET last_seen_at = now()
    FROM public.app_users AS u
   WHERE s.user_id = u.id
     AND s.session_token_hash = $1
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND u.status = 'active'
  RETURNING u.id AS user_id,
            u.google_sub,
            u.email,
            EXISTS (
              SELECT 1
                FROM public.platform_owner_authorizations AS po
               WHERE po.user_id = u.id
                 AND po.status = 'active'
            ) AS is_platform_owner
`;

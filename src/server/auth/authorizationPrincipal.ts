/**
 * Verified request principal retained for transaction-time authorization.
 *
 * sessionTokenHash is an internal credential verifier: never serialize it,
 * expose it to clients, or include it in logs.
 */
export interface AuthorizationPrincipal {
  readonly userId: string;
  readonly googleSub: string;
  readonly email: string;
  readonly isPlatformOwner: boolean;
  readonly sessionTokenHash: string;
}

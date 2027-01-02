import type { NextFunction, Request, Response } from 'express';

export interface PlatformOwnerGuardRequest extends Request {
  auth?: { readonly isPlatformOwner: boolean };
}

/**
 * Use only after requireSession has freshly resolved the active server-side
 * platform_owner_authorizations ledger row. Never trust browser-provided flags.
 */
export function requirePlatformOwner(
  req: PlatformOwnerGuardRequest,
  res: Response,
  next: NextFunction,
): void {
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

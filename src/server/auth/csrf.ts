import type { NextFunction, Request, Response } from 'express';

function originOnly(value: string): string | null {
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username || parsed.password || parsed.pathname !== '/'
      || parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function originMatches(origin: string | undefined, expectedOrigin: string): boolean {
  if (!origin) return false;
  const actual = originOnly(origin);
  const expected = originOnly(expectedOrigin);
  return actual !== null && expected !== null && actual === expected;
}

export function requireSameOriginForUnsafeRequests(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }

  const configuredOrigin = process.env.APP_ORIGIN;
  if (process.env.NODE_ENV === 'production' && !configuredOrigin) {
    res.status(503).json({ error: 'Request origin validation is not configured.' });
    return;
  }

  const expectedOrigin = configuredOrigin ?? `${req.protocol}://${req.get('host')}`;
  if (!originMatches(req.get('origin'), expectedOrigin)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return;
  }
  next();
}

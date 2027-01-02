import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_BYTES = 32;

export function createOpaqueToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function hashToken(token: string): string {
  if (!token || token.length > 512) {
    throw new Error('A valid token is required.');
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function equalTokenHashes(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  if (!token || !Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
    throw new Error('Invalid session cookie parameters.');
  }
  const production = process.env.NODE_ENV === 'production';
  const name = production ? '__Host-pos_session' : 'pos_session';
  const secure = production ? '; Secure' : '';
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export function clearSessionCookie(): string {
  const production = process.env.NODE_ENV === 'production';
  const name = production ? '__Host-pos_session' : 'pos_session';
  const secure = production ? '; Secure' : '';
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

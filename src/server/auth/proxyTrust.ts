/**
 * Parse the trusted reverse-proxy hop count used by Express for req.ip.
 * An invalid value must fail startup rather than silently weaken IP-based
 * authentication rate limiting.
 */
export function parseTrustProxyHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 10) {
    throw new Error('TRUST_PROXY_HOPS must be an integer between 0 and 10.');
  }
  return value;
}

/** Decimal half-up rounding to two places without binary floating-point tie errors. */
export function roundMoneyHalfUp(value: number, field = 'amount'): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${field}.`);
  const raw = String(value).toLowerCase();
  const match = raw.match(/^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/);
  if (!match) throw new Error(`Invalid ${field}.`);
  const whole = match[1];
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? 0);
  const digits = BigInt(whole + fraction);
  const scale = fraction.length - exponent;
  const centsPower = 2 - scale;
  let cents: bigint;
  if (centsPower >= 0) {
    cents = digits * (10n ** BigInt(centsPower));
  } else {
    const divisor = 10n ** BigInt(-centsPower);
    const quotient = digits / divisor;
    const remainder = digits % divisor;
    cents = quotient + (remainder * 2n >= divisor ? 1n : 0n);
  }
  // A JavaScript number cannot preserve every cent above MAX_SAFE_INTEGER.
  // Reject such values rather than silently persisting a rounded monetary amount.
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Invalid ${field}: amount exceeds the exact cent range.`);
  }
  return Number(cents) / 100;
}

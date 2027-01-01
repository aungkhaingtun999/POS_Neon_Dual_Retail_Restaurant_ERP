/** Validate positive quantities against PostgreSQL numeric(18,3) storage. */
export function validateStockQuantity(value: number, field = 'quantity'): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1_000_000_000_000_000) {
    throw new Error(`Invalid ${field}.`);
  }

  // Inspect the canonical decimal representation instead of multiplying by
  // 1,000: valid values such as 1.001 can fail that binary-float test.
  const raw = String(value).toLowerCase();
  const match = raw.match(/^(\\d+)(?:\\.(\\d*))?(?:e([+-]?\\d+))?$/);
  if (!match) throw new Error(`Invalid ${field}.`);
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  const exponent = Number(match[3] ?? 0);
  const decimalPlaces = fraction.length - exponent;
  if (decimalPlaces > 3) {
    throw new Error(`Invalid ${field}: maximum precision is three decimal places.`);
  }
  return value;
}

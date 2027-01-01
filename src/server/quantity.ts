/** Validate positive quantities against PostgreSQL numeric(18,3) storage. */
export function validateStockQuantity(value: number, field = 'quantity'): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1_000_000_000_000_000) {
    throw new Error(`Invalid ${field}.`);
  }
  // numeric(18,3) stores at most three fractional digits. Check the scaled
  // value before SQL so PostgreSQL cannot silently round the requested qty.
  if (!Number.isInteger(value * 1000)) {
    throw new Error(`Invalid ${field}: maximum precision is three decimal places.`);
  }
  return value;
}

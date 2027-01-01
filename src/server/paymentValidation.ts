export type PaymentMethod = 'cash' | 'kpay' | 'wave_money' | 'other';

/** Normalize the supported manual payment methods; this does not call a gateway. */
export function normalizePaymentMethod(value: unknown): PaymentMethod {
  const normalized = String(value ?? '').trim().toLowerCase().replace(/[\\s-]+/g, '_');
  if (normalized === 'cash' || normalized === 'kpay' || normalized === 'wave_money' || normalized === 'other') {
    return normalized;
  }
  throw new Error('Unsupported payment method.');
}

import { createHash } from 'node:crypto';

export const PROVISIONABLE_BUSINESS_TYPES = ['retail', 'restaurant', 'dual'] as const;
export type ProvisionableBusinessType = typeof PROVISIONABLE_BUSINESS_TYPES[number];
export type ProvisionableTier = 'free' | 'basic' | 'pro' | 'enterprise';
export type ProvisionableCycle = 'monthly' | 'annual';

/**
 * Client request data only. ownerUserId and ownerEmail are intentionally not
 * accepted here: those values must come from the transaction-time verified
 * App Owner principal and the server-side app_users row.
 */
export interface ProvisioningRequestInput {
  readonly idempotencyKey: string;
  readonly businessName: string;
  /** App Owner-selected email; canonical user UUID is resolved server-side from Auth DB. */
  readonly tenantOwnerEmail: string;
  readonly businessType: ProvisionableBusinessType;
  readonly tier: ProvisionableTier;
  readonly cycle: ProvisionableCycle;
  readonly unitPriceMinor: number;
  readonly currency: 'MMK';
  readonly region: string;
}

export interface CanonicalProvisioningRequest {
  readonly idempotencyKey: string;
  readonly businessName: string;
  readonly tenantOwnerEmail: string;
  readonly businessType: ProvisionableBusinessType;
  readonly tier: ProvisionableTier;
  readonly cycle: ProvisionableCycle;
  readonly unitPriceMinor: number;
  readonly currency: 'MMK';
  readonly region: string;
}

export class ProvisioningInputError extends Error {
  constructor(readonly field: string, message: string) {
    super(message);
    this.name = 'ProvisioningInputError';
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REGION_PATTERN = /^[A-Z]{2}-[A-Z0-9-]{2,20}$/;

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new ProvisioningInputError(field, `${field} must be a string.`);
  return value;
}

/**
 * Validate and canonicalize client-controlled provisioning fields.
 * Owner identity is deliberately absent and must be resolved from Auth DB.
 */
export function canonicalizeProvisioningRequest(input: unknown): CanonicalProvisioningRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProvisioningInputError('body', 'Provisioning request must be an object.');
  }
  const value = input as Record<string, unknown>;
  const idempotencyKey = requireString(value.idempotencyKey, 'idempotencyKey').toLowerCase();
  if (!UUID_PATTERN.test(idempotencyKey)) {
    throw new ProvisioningInputError('idempotencyKey', 'A valid UUID idempotency key is required.');
  }

  const businessName = requireString(value.businessName, 'businessName').trim().normalize('NFC');
  if ([...businessName].length < 2 || [...businessName].length > 160) {
    throw new ProvisioningInputError('businessName', 'Business name must contain 2–160 characters.');
  }

  const tenantOwnerEmail = requireString(value.tenantOwnerEmail, 'tenantOwnerEmail').trim().toLowerCase();
  if (tenantOwnerEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(tenantOwnerEmail)) {
    throw new ProvisioningInputError('tenantOwnerEmail', 'A valid tenant-owner email is required.');
  }

  const businessType = requireString(value.businessType, 'businessType');
  if (!(PROVISIONABLE_BUSINESS_TYPES as readonly string[]).includes(businessType)) {
    throw new ProvisioningInputError('businessType', 'Unsupported business type.');
  }

  const tier = requireString(value.tier, 'tier');
  if (!['free', 'basic', 'pro', 'enterprise'].includes(tier)) {
    throw new ProvisioningInputError('tier', 'Unsupported billing tier.');
  }

  const cycle = requireString(value.cycle, 'cycle');
  if (cycle !== 'monthly' && cycle !== 'annual') {
    throw new ProvisioningInputError('cycle', 'Unsupported billing cycle.');
  }

  if (!Number.isSafeInteger(value.unitPriceMinor) || (value.unitPriceMinor as number) < 0) {
    throw new ProvisioningInputError('unitPriceMinor', 'Unit price must be a non-negative safe integer in minor units.');
  }

  if (value.currency !== 'MMK') {
    throw new ProvisioningInputError('currency', 'Only MMK is currently supported.');
  }

  const region = requireString(value.region, 'region').trim().toUpperCase();
  if (!REGION_PATTERN.test(region)) {
    throw new ProvisioningInputError('region', 'Region must use the configured uppercase region-code format.');
  }

  return Object.freeze({
    idempotencyKey,
    businessName,
    tenantOwnerEmail,
    businessType: businessType as ProvisionableBusinessType,
    tier: tier as ProvisionableTier,
    cycle: cycle as ProvisionableCycle,
    unitPriceMinor: value.unitPriceMinor as number,
    currency: 'MMK',
    region,
  });
}

/**
 * Stable digest for comparing retries. Never trust a digest supplied by a
 * client; compute it from this canonical payload on the server.
 */
export function provisioningPayloadHash(request: CanonicalProvisioningRequest): string {
  const canonical = JSON.stringify({
    businessName: request.businessName,
    tenantOwnerEmail: request.tenantOwnerEmail,
    businessType: request.businessType,
    tier: request.tier,
    cycle: request.cycle,
    unitPriceMinor: request.unitPriceMinor,
    currency: request.currency,
    region: request.region,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** A reused idempotency key with a different payload is a conflict, not a retry. */
export function assertSameProvisioningPayload(existingHash: string, incomingHash: string): void {
  if (!/^[a-f0-9]{64}$/.test(existingHash) || !/^[a-f0-9]{64}$/.test(incomingHash)
    || existingHash !== incomingHash) {
    throw new ProvisioningInputError('idempotencyKey', 'Idempotency key was already used for a different provisioning request.');
  }
}

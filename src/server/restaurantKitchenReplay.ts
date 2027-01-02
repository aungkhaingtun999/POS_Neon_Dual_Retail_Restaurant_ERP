import type { KitchenItemStatus } from './restaurantService.ts';

/**
 * A repeated request for the status already persisted is a successful replay,
 * not an invalid state transition. This is safe because it performs no write.
 */
export function isKitchenItemStatusReplay(
  currentStatus: KitchenItemStatus,
  requestedStatus: KitchenItemStatus,
): boolean {
  return currentStatus === requestedStatus;
}

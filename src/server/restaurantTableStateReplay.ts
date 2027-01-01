export type ManualRestaurantTableState = 'free' | 'reserved' | 'cleaning';

/** An identical persisted state is a read-only retry, not a new mutation. */
export function isRestaurantTableStateReplay(
  currentState: string,
  requestedState: ManualRestaurantTableState,
): boolean {
  return currentState === requestedState;
}

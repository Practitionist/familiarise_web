/** Says when a door reached the appointment lock; dependency-free so a `jest.mock` factory can require it. */
let waiter: (() => void) | null = null;

/** Called by the mocked `withAppointmentLock` as a door reaches the lock. */
export function reachedLock(): void {
  const resolve = waiter;
  waiter = null;
  resolve?.();
}

/** Resolves when the next door reaches the appointment lock. */
export function untilDoorReachesLock(): Promise<void> {
  return new Promise((resolve) => {
    waiter = resolve;
  });
}

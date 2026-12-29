import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<true>();

/** Runs a door, so the auth hooks below it know the caller is the app. */
export function runAsMobileRequest<T>(run: () => Promise<T>): Promise<T> {
  return scope.run(true, run);
}

/** Server state, never a header: no caller can claim or shed it. */
export function isMobileRequest(): boolean {
  return scope.getStore() === true;
}

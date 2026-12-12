// A namespace import: a named `cache` import fails to link in a native ESM job bundle.
import * as React from "react";

/**
 * Memoizes `fn` per server render with React's `cache`. React 18 exports
 * `cache` only in the RSC build Next aliases in, so jobs and tests get the
 * plain function. Bound on first call so importing never touches `cache`.
 */
export function renderMemo<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  let bound: ((...args: Args) => Result) | undefined;
  return (...args) => {
    bound ??= typeof React.cache === "function" ? React.cache(fn) : fn;
    return bound(...args);
  };
}

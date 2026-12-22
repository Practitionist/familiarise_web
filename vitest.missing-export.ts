// A mock factory that lacks an export makes Vitest throw when the code under test reads it, and a
// `try` in that code can swallow the throw, so the suite passes for the wrong reason. This fails it.
import { afterAll } from "vitest";

declare global {
  var __vitest_mocker__:
    | { createError(message: string, codeFrame?: string): Error }
    | undefined;
  var missingMockExports: Set<string>;
}

const mocker = globalThis.__vitest_mocker__;
if (!mocker?.createError) {
  throw new Error(
    "vitest.missing-export.ts no longer fits this Vitest version: the mocker has no createError",
  );
}
const missing = new Set<string>();
globalThis.missingMockExports = missing;
const createError = mocker.createError;
mocker.createError = function (message, codeFrame) {
  const found = /No "[^"]*" export is defined on the "[^"]*" mock/.exec(
    message,
  );
  if (found) missing.add(found[0]);
  return createError.call(this, message, codeFrame);
};

afterAll(() => {
  if (missing.size === 0) return;
  throw new Error(
    `The code under test read exports a mock does not give:\n${[...missing].join("\n")}\nAdd each name to its vi.mock factory, as \`undefined\` if the test does not need it.`,
  );
});

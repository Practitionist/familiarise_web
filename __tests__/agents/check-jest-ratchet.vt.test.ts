/** @vitest-environment node */
import { describe, expect, it } from "vitest";

import { jestTestFiles } from "../../scripts/ci/check-jest-ratchet";

describe("jestTestFiles", () => {
  it("counts Jest suites and leaves out Vitest suites and helpers", () => {
    expect(
      jestTestFiles([
        "__tests__/a/x.test.ts",
        "__tests__/a/y.test.tsx",
        "__tests__/db/z.db.test.ts",
        "__tests__/a/x.vt.test.ts",
        "__tests__/a/y.vt.test.tsx",
        "__tests__/fixtures/helper.ts",
      ]),
    ).toEqual([
      "__tests__/a/x.test.ts",
      "__tests__/a/y.test.tsx",
      "__tests__/db/z.db.test.ts",
    ]);
  });
});

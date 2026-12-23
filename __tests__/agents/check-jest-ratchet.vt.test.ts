/** @vitest-environment node */
import { describe, expect, it } from "vitest";

import {
  jestTestFiles,
  ratchetFailure,
} from "../../scripts/ci/check-jest-ratchet";

describe("Jest ratchet", () => {
  it("counts Jest unit suites: no Vitest suite, database suite or helper", () => {
    expect(
      jestTestFiles([
        "__tests__/a/x.test.ts",
        "__tests__/a/y.test.tsx",
        "__tests__/db/z.db.test.ts",
        "__tests__/a/x.vt.test.ts",
        "__tests__/a/y.vt.test.tsx",
        "__tests__/fixtures/helper.ts",
      ]),
    ).toEqual(["__tests__/a/x.test.ts", "__tests__/a/y.test.tsx"]);
  });

  it("fails only when the count rises, naming the new file and how to convert it", () => {
    const before = ["__tests__/a/x.test.ts"];
    expect(ratchetFailure(before, ["__tests__/a/moved.test.ts"])).toBeNull();
    expect(
      ratchetFailure(before, [...before, "__tests__/a/new.test.ts"]),
    ).toContain(
      "node_modules/.bin/tsx scripts/dev/vitest/convert.ts '__tests__/a/new.test.ts'",
    );
  });
});

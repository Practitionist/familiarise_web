// The leak probes: two files in one worker, in a fixed order, under the suite's own setup files.
// `__tests__/agents/vitest-leaks.vt.test.ts` runs this.
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

import base from "./vitest.config.mjs";

class ByName extends BaseSequencer {
  async sort(files: TestSpecification[]) {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["__tests__/fixtures/vitest-leaks/*.probe.ts"],
    // Off for the negative control, which shows the probes can still see a leak.
    setupFiles: process.env.VITEST_LEAK_NO_RESET
      ? []
      : ["./vitest.env.ts", "./jest.setup.ts", "./vitest.setup.ts"],
    maxWorkers: 1,
    sequence: { ...base.test?.sequence, sequencer: ByName },
  },
});

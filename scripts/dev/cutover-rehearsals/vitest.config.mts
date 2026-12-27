/** Runs one `*.scenario.ts` of a cutover rehearsal under the database tier's setup and guard. */
import { defineConfig } from "vitest/config";

import dbTier from "../../../vitest.db.config.mts";

export default defineConfig({
  ...dbTier,
  test: {
    ...dbTier.test,
    include: ["scripts/dev/cutover-rehearsals/*.scenario.ts"],
  },
});

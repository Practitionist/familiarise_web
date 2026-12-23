/** Writes the help articles in content/help to a module the app can import. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createProcessor } from "@mdx-js/mdx";

import { supportArticles } from "../../app/support/_data/support-content";
import { GENERATED_FILE, renderHelpModule } from "../../lib/help/generate";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

renderHelpModule(ROOT, createProcessor, supportArticles)
  .then((source) => writeFileSync(path.join(ROOT, GENERATED_FILE), source))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });

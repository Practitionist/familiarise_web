// Measurement only: the same files as two projects. ELIGIBLE names the node files that may share a worker.
import { readFileSync } from "node:fs";

import { defineConfig, mergeConfig } from "vitest/config";

import base from "./vitest.config.mjs";

const list = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((f) => f.replace(".test.", ".vt.test."));
const escape = (f: string) => f.replace(/[[\]()]/g, "\\$&");
const node = list("scripts/dev/vitest-pilot/node.txt");
const jsdom = list("scripts/dev/vitest-pilot/jsdom.txt");
const shared = process.env.ELIGIBLE ? list(process.env.ELIGIBLE) : [];
const own = node.filter((f) => !shared.includes(f));
// `include` is replaced, not merged: merging would add every twin to each project.
const { include: _all, ...shared_ } = base.test ?? {};
const project = (name: string, files: string[], test: object) =>
  mergeConfig(
    { ...base, test: shared_ },
    {
      test: {
        name,
        include: files.map(escape),
        ...test,
        ...(process.env.POOL && name !== "shared"
          ? { pool: process.env.POOL }
          : {}),
      },
    },
  );

export default defineConfig({
  test: {
    projects: [
      project("node", own, { environment: "node" }),
      project("jsdom", jsdom, { environment: "jsdom" }),
      ...(shared.length
        ? [
            project("shared", shared, {
              environment: "node",
              pool: "threads",
              isolate: false,
            }),
          ]
        : []),
    ],
  },
});

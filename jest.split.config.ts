// Measurement only: the same files as a node project and a jsdom project.
import { readFileSync } from "node:fs";

import type { Config } from "jest";

export default async function split(): Promise<Config> {
  const { default: base }: { default: () => Promise<Config> } = await import(
    new URL("./jest.config.ts", import.meta.url).href
  );
  const resolved = await base();
  const project = (name: "node" | "jsdom"): Config => ({
    ...resolved,
    displayName: name,
    testEnvironment: name,
    testMatch: readFileSync(`scripts/dev/vitest-pilot/${name}.txt`, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((f) => `<rootDir>/${f}`),
  });
  return { projects: [project("node"), project("jsdom")] as Config["projects"] };
}

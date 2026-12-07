/**
 * `git`, resolved to a fixed location. A bare command name is resolved through PATH,
 * and on a machine that can write to any PATH entry "git" may not be git.
 */
import fs from "node:fs";

const GIT_CANDIDATES = [
  "/usr/bin/git",
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
  "/bin/git",
];

export function gitBin(): string {
  const found = GIT_CANDIDATES.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `git was not found in any fixed location (${GIT_CANDIDATES.join(", ")})`,
    );
  }
  return found;
}

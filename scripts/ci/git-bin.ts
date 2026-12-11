import fs from "node:fs";

/** Fixed git locations: a bare "git" resolves through PATH, whose entries may be writable. */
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

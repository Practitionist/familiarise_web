import fs from "node:fs";

/** Fixed git locations: a bare "git" resolves through PATH, whose entries may be writable. */
const GIT_CANDIDATES = [
  "/usr/bin/git",
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
  "/bin/git",
];

function firstExisting(name: string, candidates: string[]): string {
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(
      `${name} was not found in any fixed location (${candidates.join(", ")})`,
    );
  }
  return found;
}

export const gitBin = (): string => firstExisting("git", GIT_CANDIDATES);

/** The GitHub CLI, from a fixed location for the same reason. */
export const ghBin = (): string =>
  firstExisting(
    "gh",
    GIT_CANDIDATES.map((p) => p.replace(/git$/, "gh")),
  );

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const workflowYaml = (file: string): string =>
  readFileSync(path.join(__dirname, "../../.github/workflows", file), "utf8");

export const ciYaml = (): string => workflowYaml("ci.yaml");

/** The `run: |` script of the workflow step with this id, exactly as written. */
export function stepScript(id: string, file = "ci.yaml"): string {
  const workflow = workflowYaml(file);
  const at = workflow.indexOf(`        id: ${id}\n`);
  if (at === -1) throw new Error(`${file}: no step ${id}`);
  const marker = "        run: |\n";
  const lines = workflow
    .slice(workflow.indexOf(marker, at) + marker.length)
    .split("\n");
  const end = lines.findIndex((l) => l !== "" && !l.startsWith(" ".repeat(10)));
  return lines.slice(0, end === -1 ? lines.length : end).join("\n");
}

/** A git repository in a temporary directory with one commit per `commit()` call. */
export function throwawayRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "ci-repo-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=ci", "-c", "user.email=ci@example.com", ...args],
      { cwd: dir },
    )
      .toString()
      .trim();
  git("init", "-q");
  /** Writes the files, commits them and returns the commit. */
  const commit = (...files: string[]) => {
    for (const file of files) {
      mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(dir, file), "x");
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

/**
 * Runs a step's script in the repository `cwd` and returns what it wrote to GITHUB_OUTPUT.
 * The runner's `/tmp` becomes the repository's own, because suites run side by side.
 */
export function runStep(
  id: string,
  cwd: string,
  env: Record<string, string>,
  file?: string,
): string {
  const output = path.join(cwd, ".git", `output-${id}`);
  writeFileSync(output, "");
  const script = stepScript(id, file).replaceAll("/tmp/", `${cwd}/.git/`);
  execFileSync("bash", ["-e", "-c", script], {
    cwd,
    env: { ...process.env, ...env, GITHUB_OUTPUT: output },
  });
  return readFileSync(output, "utf8").trim().replace(/\n/g, " ");
}

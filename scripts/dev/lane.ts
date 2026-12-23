// Claims a lane of a clean-up programme, so that machines working at the same time never share one.
// A lane is one pull request of work, listed in the programme's lanes.json. The lock is its branch,
// claude/<programme>-<lane>-try<n>: git refuses to create a branch that exists, so one machine wins.
// Usage: node_modules/.bin/tsx scripts/dev/lane.ts next   <programme> [lane]   claim a lane and switch to it
//                                                  status <programme>
//                                                  files  <programme> <lane>   its files that are free to change
//                                                  check                       is the current branch still ours
//                                                  board  <programme>          rewrite the table in the issue
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { z } from "zod";

import { ghBin, gitBin } from "../ci/git-bin";

const LANES_FILE: Record<string, string> = {
  vitest: ".claude/skills/vitest-migration/lanes.json",
  playwright: ".claude/skills/playwright/lanes.json",
  docs: ".claude/skills/docs-revamp/lanes.json",
};
const STALE_HOURS = 6;
const BOARD_START = "<!-- lanes:start -->";
const BOARD_END = "<!-- lanes:end -->";

const LaneSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
    title: z.string(),
    priority: z.enum(["P0", "P1", "P2", "P3"]),
    worker: z.enum(["sonnet-medium", "sonnet-high"]),
    /** Lanes that must be merged first; "*" means every other lane. */
    needs: z.array(z.string()).default([]),
    docker: z.boolean().default(false),
    notes: z.string().optional(),
    /** Paths; one that ends in "/" is a whole folder. */
    files: z.array(z.string()).default([]),
    /** Decision records this lane folds into its pages and deletes. */
    decisions: z.array(z.string()).default([]),
  })
  .strict();
export const ProgrammeSchema = z
  .object({
    issue: z.number().int().positive(),
    /** Pull requests older than this day are not searched. */
    since: z.string().date(),
    lanes: z.array(LaneSchema),
  })
  .strict();
export type Lane = z.infer<typeof LaneSchema>;

type Attempt = {
  lane: string;
  attempt: number;
  branch: string;
  /** Age of the branch's last commit; null when the branch is gone. */
  ageHours: number | null;
  pr: { number: number; state: "open" | "merged" | "closed" } | null;
};
export type LaneState = {
  lane: Lane;
  state: "free" | "claimed" | "stale" | "in review" | "merged" | "closed";
  last: Attempt | null;
};

export function parseBranch(branch: string) {
  const match = /^claude\/(vitest|playwright|docs)-(.+)-try(\d+)$/.exec(branch);
  if (!match) return null;
  return { programme: match[1], lane: match[2], attempt: Number(match[3]) };
}

const branchName = (programme: string, lane: string, attempt: number) =>
  `claude/${programme}-${lane}-try${attempt}`;

export function laneStates(lanes: Lane[], attempts: Attempt[]): LaneState[] {
  return lanes.map((lane) => {
    const own = attempts
      .filter((a) => a.lane === lane.id)
      .sort((a, b) => b.attempt - a.attempt);
    const merged = own.find((a) => a.pr?.state === "merged");
    if (merged) return { lane, state: "merged", last: merged };
    const last = own[0];
    if (!last) return { lane, state: "free", last: null };
    if (last.pr?.state === "open") return { lane, state: "in review", last };
    if (last.pr?.state === "closed") return { lane, state: "closed", last };
    const stale = last.ageHours === null || last.ageHours >= STALE_HOURS;
    return { lane, state: stale ? "stale" : "claimed", last };
  });
}

/** Lanes a machine may claim now, best first: by priority, then in file order. */
export function claimable(states: LaneState[], hasDocker: boolean) {
  const merged = new Set(
    states.filter((s) => s.state === "merged").map((s) => s.lane.id),
  );
  const ready = ({ lane }: LaneState) =>
    lane.needs.every((need) =>
      need === "*"
        ? states.every((s) => s.lane.id === lane.id || merged.has(s.lane.id))
        : merged.has(need),
    );
  return states
    .filter((s) => ["free", "stale", "closed"].includes(s.state))
    .filter((s) => ready(s) && (hasDocker || !s.lane.docker))
    .sort((a, b) => a.lane.priority.localeCompare(b.lane.priority));
}

const git = (...args: string[]) =>
  execFileSync(gitBin(), args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const gh = (...args: string[]) =>
  execFileSync(ghBin(), ["api", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

const remoteSha = (branch: string) =>
  git("ls-remote", "origin", `refs/heads/${branch}`).split(/\s/)[0] || null;

/**
 * Creates the branch on GitHub, or returns false when another machine has it. The commit is unique,
 * because git accepts a second push of the same commit as a success.
 */
export function claim(branch: string, parent: string): boolean {
  const sha = git(
    "commit-tree",
    `${parent}^{tree}`,
    "-p",
    parent,
    "-m",
    `chore: claim ${branch}`,
    "-m",
    `Claim-Id: ${randomUUID()}`,
  );
  const push = spawnSync(
    gitBin(),
    [
      "push",
      `--force-with-lease=refs/heads/${branch}:`,
      "origin",
      `${sha}:refs/heads/${branch}`,
    ],
    { encoding: "utf8" },
  );
  // The branch decides, not the exit code: an answer can be lost after the push went through.
  const holder = remoteSha(branch);
  if (holder === null)
    throw new Error(`Could not create ${branch}:\n${push.stderr}`);
  return holder === sha;
}

function readProgramme(programme: string) {
  const file = LANES_FILE[programme];
  if (!file)
    throw new Error(`Programmes: ${Object.keys(LANES_FILE).join(", ")}`);
  git("fetch", "-q", "origin", "dev");
  // dev's list wins, so that every machine works from the same one.
  const onDev = spawnSync(gitBin(), ["show", `origin/dev:${file}`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (onDev.status !== 0 && !existsSync(file))
    throw new Error(`${file} is gone: the programme is finished.`);
  return ProgrammeSchema.parse(
    JSON.parse(onDev.status === 0 ? onDev.stdout : readFileSync(file, "utf8")),
  );
}

const PullSchema = z.object({
  number: z.number(),
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  created_at: z.string(),
  base: z.object({ ref: z.string() }),
  // The repository is null when a fork was deleted.
  head: z.object({
    ref: z.string(),
    repo: z.object({ fork: z.boolean() }).nullable(),
  }),
});

function pullsSince(state: "open" | "all", since: string) {
  const pulls: z.infer<typeof PullSchema>[] = [];
  for (let page = 1; ; page++) {
    const batch = z
      .array(PullSchema)
      .parse(
        JSON.parse(
          gh(
            `repos/{owner}/{repo}/pulls?state=${state}&sort=created&direction=desc&per_page=100&page=${page}`,
          ),
        ),
      );
    pulls.push(...batch.filter((p) => p.created_at >= since));
    if (batch.length < 100 || batch.some((p) => p.created_at < since))
      return pulls;
  }
}

/** Fetches a branch into FETCH_HEAD and says how old its last commit is. */
function fetchAgeHours(branch: string) {
  git("fetch", "-q", "origin", branch);
  const seconds = Number(git("log", "-1", "--format=%ct", "FETCH_HEAD"));
  return (Date.now() / 1000 - seconds) / 3600;
}

function readStates(programme: string) {
  const { lanes, since } = readProgramme(programme);
  const attempts = new Map<string, Attempt>();
  const heads = git("ls-remote", "origin", `refs/heads/claude/${programme}-*`);
  for (const line of heads.split("\n").filter(Boolean)) {
    const branch = line.split("\t")[1].replace("refs/heads/", "");
    const parsed = parseBranch(branch);
    if (parsed)
      attempts.set(branch, { ...parsed, branch, ageHours: 0, pr: null });
  }
  // Only this repository's own pull request into dev says anything about a lane.
  const pulls = pullsSince("all", since).filter(
    ({ base, head }) => base.ref === "dev" && head.repo?.fork === false,
  );
  for (const pull of pulls) {
    const parsed = parseBranch(pull.head.ref);
    if (parsed?.programme !== programme) continue;
    const known = attempts.get(pull.head.ref);
    // Newest first, so an earlier pull request of the same branch does not replace it.
    if (known?.pr) continue;
    attempts.set(pull.head.ref, {
      ...parsed,
      branch: pull.head.ref,
      ageHours: known ? known.ageHours : null,
      pr: {
        number: pull.number,
        state: pull.merged_at ? "merged" : pull.state,
      },
    });
  }
  for (const attempt of attempts.values()) {
    if (attempt.pr || attempt.ageHours === null) continue;
    attempt.ageHours = fetchAgeHours(attempt.branch);
  }
  return laneStates(lanes, [...attempts.values()]);
}

const describe = ({ lane, state, last }: LaneState) =>
  [
    lane.priority,
    lane.id,
    state,
    last?.pr ? `#${last.pr.number}` : (last?.branch ?? ""),
    lane.title,
  ].join("\t");

const DOCKER = [
  "/usr/bin/docker",
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
].find((p) => existsSync(p));
const dockerRuns = () =>
  DOCKER !== undefined &&
  spawnSync(DOCKER, ["info"], { stdio: "ignore", timeout: 10_000 }).status ===
    0;

/** Claims one lane and switches to its branch; false when another machine holds it. */
function take(programme: string, { lane, state, last }: LaneState) {
  const branch = branchName(programme, lane.id, (last?.attempt ?? 0) + 1);
  const resumed =
    state === "stale" && typeof last?.ageHours === "number" ? last : null;
  // Read again just before the claim: its worker may have come back.
  if (resumed && fetchAgeHours(resumed.branch) < STALE_HOURS) return false;
  const parent = resumed ? git("rev-parse", "FETCH_HEAD") : "origin/dev";
  if (!claim(branch, parent)) return false;
  git("fetch", "-q", "origin", `${branch}:refs/remotes/origin/${branch}`);
  git("switch", "-q", "-c", branch, "--track", `origin/${branch}`);
  console.log(
    resumed ? `CLAIMED, and it continues ${resumed.branch}` : "CLAIMED",
  );
  console.log(describe({ lane, state: "claimed", last: null }));
  console.log(`branch\t${branch}\nworker\t${lane.worker}`);
  if (lane.notes) console.log(`notes\t${lane.notes}`);
  return true;
}

function next(programme: string, only?: string) {
  const states = readStates(programme);
  const here = parseBranch(git("branch", "--show-current"));
  const held = states.find(
    (s) =>
      here?.programme === programme &&
      s.lane.id === here.lane &&
      s.last?.attempt === here.attempt &&
      ["claimed", "stale", "in review"].includes(s.state),
  );
  if (held) {
    console.log(`CONTINUE\n${describe(held)}`);
    return;
  }
  if (git("status", "--porcelain"))
    throw new Error("Commit or remove your changes first.");

  const hasDocker = dockerRuns();
  const options = claimable(states, hasDocker).filter(
    (s) => !only || s.lane.id === only,
  );
  const taken = options.find((option) => take(programme, option));
  if (taken) return;
  const skipped = hasDocker
    ? ""
    : " Docker is not running here, so lanes that need it were left out.";
  console.log(`NOTHING TO CLAIM.${skipped}`);
}

function check() {
  const branch = git("branch", "--show-current");
  const here = parseBranch(branch);
  if (!here) throw new Error(`${branch} is not a lane branch.`);
  const prefix = `refs/heads/claude/${here.programme}-${here.lane}-try`;
  const newer = git("ls-remote", "origin", `${prefix}*`)
    .split("\n")
    .filter(Boolean)
    .map((line) => parseBranch(line.split("\t")[1].replace("refs/heads/", "")))
    .some((other) => other && other.attempt > here.attempt);
  if (newer) {
    console.error(
      `LOST: a newer attempt holds ${here.lane}. Stop; do not push.`,
    );
    process.exit(1);
  }
  console.log(`OK: ${branch} holds ${here.lane}.`);
}

function filesOfPull(number: number) {
  const names: string[] = [];
  for (let page = 1; ; page++) {
    const batch = z
      .array(
        z.object({
          filename: z.string(),
          previous_filename: z.string().optional(),
        }),
      )
      .parse(
        JSON.parse(
          gh(
            `repos/{owner}/{repo}/pulls/${number}/files?per_page=100&page=${page}`,
          ),
        ),
      );
    for (const file of batch)
      names.push(file.filename, file.previous_filename ?? file.filename);
    if (batch.length < 100) return names;
  }
}

/** The lane's files on dev, without those another open pull request changes. */
function files(programme: string, id: string) {
  const lane = readProgramme(programme).lanes.find((l) => l.id === id);
  if (!lane) throw new Error(`No lane ${id}.`);
  // A release into prod names every file, and the lane's own pull request names its own.
  const others = pullsSince("open", "").filter(
    ({ base, head }) =>
      base.ref !== "prod" &&
      !head.ref.startsWith(`claude/${programme}-${id}-try`),
  );
  const busy = new Set(others.flatMap((pull) => filesOfPull(pull.number)));
  // Read from dev, so that a lane that is half done still lists the files it started with.
  const onDev = git("ls-tree", "-r", "--name-only", "origin/dev").split("\n");
  const present = [...lane.files, ...lane.decisions].flatMap((f) =>
    onDev.filter(
      (file) => file === f || (f.endsWith("/") && file.startsWith(f)),
    ),
  );
  for (const file of present) {
    if (busy.has(file)) console.error(`left out, an open PR has it: ${file}`);
    else console.log(file);
  }
}

export function boardTable(states: LaneState[]) {
  const done = states.filter((s) => s.state === "merged").length;
  return [
    BOARD_START,
    `${done} of ${states.length} lanes merged. Written by \`lane.ts board\` at ${new Date().toISOString().slice(0, 16)}Z; an edit by hand is overwritten.`,
    "",
    "| Priority | Lane | Work | State | Pull request |",
    "| --- | --- | --- | --- | --- |",
    ...states.map(({ lane, state, last }) => {
      const pull = last?.pr ? `#${last.pr.number}` : "";
      return `| ${lane.priority} | \`${lane.id}\` | ${lane.title} | ${state} | ${pull} |`;
    }),
    BOARD_END,
  ].join("\n");
}

function board(programme: string) {
  const { issue } = readProgramme(programme);
  const table = boardTable(readStates(programme));
  const { body } = z
    .object({ body: z.string().nullable() })
    .parse(JSON.parse(gh(`repos/{owner}/{repo}/issues/${issue}`)));
  const text = body ?? "";
  const start = text.indexOf(BOARD_START);
  const end = text.indexOf(BOARD_END);
  const updated =
    start >= 0 && end > start
      ? text.slice(0, start) + table + text.slice(end + BOARD_END.length)
      : `${text.trimEnd()}\n\n## Board\n\n${table}\n`;
  execFileSync(
    ghBin(),
    [
      "api",
      "-X",
      "PATCH",
      `repos/{owner}/{repo}/issues/${issue}`,
      "--input",
      "-",
    ],
    {
      input: JSON.stringify({ body: updated }),
      stdio: ["pipe", "ignore", "inherit"],
    },
  );
  console.log(`Board written to #${issue}.`);
}

function main([command, programme, lane]: string[]) {
  if (command === "check") return check();
  if (command === "next" && programme) return next(programme, lane);
  if (command === "status" && programme)
    return console.log(readStates(programme).map(describe).join("\n"));
  if (command === "files" && programme && lane) return files(programme, lane);
  if (command === "board" && programme) return board(programme);
  throw new Error(
    "usage: lane.ts next <programme> [lane] | status <programme> | files <programme> <lane> | check | board <programme>",
  );
}

if (process.argv[1]?.endsWith("lane.ts")) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
}

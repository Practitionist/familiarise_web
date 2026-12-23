/**
 * Write lib/novu/templates to one Novu environment: Development by default
 * (NOVU_DEVELOPMENT_KEY), Production with `--env production`
 * (NOVU_PRODUCTION_KEY).
 *
 *   npm run novu:sync -- --dry-run      print the plan, write nothing
 *   npm run novu:check                  exit 1 if anything would change
 *   npm run novu:sync -- --only <id>    one family
 *   npm run novu:sync                   apply
 *   npm run novu:sync -- --env production   apply to Production
 *   … --retire <id,id>                  the ids this run may delete
 *
 * One workflow per FAMILY (lib/novu/templates/families.ts). A live workflow
 * whose id is an event id or a retired family id is retired; nothing is deleted
 * unless `--retire` names it, a named family is deleted and created again, and a
 * run that creates deletes only after Novu has accepted a create. CI runs it
 * (`.github/workflows/novu-sync.yml`): a push to `dev` writes Development, a
 * push to `prod` writes Production once a reviewer approves. Run by hand,
 * `--env production` is a production operation, so read `--dry-run` first.
 *
 * Every family is written always-on with read-only subscriber preferences:
 * Postgres owns preferences and the server gates each bell before triggering.
 */

import { Novu } from "@novu/api";
import {
  resolveNovuSecretKey,
  type NovuEnvironment,
} from "../../lib/novu/secret-key";
import { z } from "zod";
import type {
  CreateWorkflowDto,
  InAppStepUpsertDto,
  UpdateWorkflowDto,
  WorkflowResponseDto,
} from "@novu/api/models/components";
import { NovuError } from "@novu/api/models/errors";
import {
  EVENT_FAMILY,
  FAMILIES,
  FAMILY_PREFERENCES,
  IN_APP_STEP_NAME,
  RETIRED_FAMILY_IDS,
  toFamilyDto,
} from "../../lib/novu/templates";

export type Plan =
  | { action: "create"; id: string }
  | { action: "update"; id: string; changed: string[] }
  | { action: "unchanged"; id: string }
  | { action: "retire"; id: string; reason: string }
  | { action: "foreign"; id: string };

/** A throwaway workflow: the API cannot read the plan's limit, so a create is the proof. */
const PROBE_ID = "sync-plan-probe";

/** What Novu's 402 carries when the plan refuses another workflow. */
const planLimitSchema = z.object({
  currentCount: z.number(),
  limit: z.number(),
});

/** A stop whose message is all the reader needs. */
class RunStop extends Error {}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const CHECK = args.includes("--check");
const ONLY =
  args.indexOf("--only") >= 0 ? args[args.indexOf("--only") + 1] : undefined;
if (args.includes("--only") && (!ONLY || ONLY.startsWith("--"))) {
  // A bare `--only` would otherwise widen to a full sync, retirements included.
  console.error("--only needs a family id");
  process.exit(2);
}

function isNotFound(err: unknown): boolean {
  return err instanceof NovuError && err.statusCode === 404;
}

function inAppControls(live: WorkflowResponseDto): Record<string, unknown> {
  const step = live.steps.find((s) => s.type === "in_app");
  return (step?.controlValues ?? {}) as Record<string, unknown>;
}

/** Live subscriber preferences must be the manifest's always-on, read-only document. */
function preferencesMatch(live: WorkflowResponseDto): boolean {
  const effective = live.preferences.user ?? live.preferences.default;
  return (
    effective.all.enabled === FAMILY_PREFERENCES.all.enabled &&
    effective.all.readOnly === FAMILY_PREFERENCES.all.readOnly &&
    effective.channels.in_app?.enabled !== false
  );
}

/** Fields whose live value must equal the manifest's. */
export function diff(
  live: WorkflowResponseDto,
  want: CreateWorkflowDto,
): string[] {
  const changed: string[] = [];
  if (live.name !== want.name) changed.push("name");
  if (live.active !== (want.active ?? true)) changed.push("active");
  if ((live.description ?? "") !== (want.description ?? "")) {
    changed.push("description");
  }
  const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const liveTags = [...(live.tags ?? [])].sort(byCodePoint).join(",");
  if (liveTags !== [...(want.tags ?? [])].sort(byCodePoint).join(",")) {
    changed.push("tags");
  }
  if (!preferencesMatch(live)) changed.push("preferences");
  if (live.steps.length !== 1 || live.steps[0]?.type !== "in_app") {
    changed.push("steps");
    return changed;
  }
  const liveControls = inAppControls(live);
  const wantControls = want.steps[0]!.controlValues as Record<string, unknown>;
  // `skip` is compared so a leftover live step condition counts as drift.
  for (const key of ["subject", "body", "redirect", "skip"]) {
    if (
      JSON.stringify(liveControls[key] ?? null) !==
      JSON.stringify(wantControls[key] ?? null)
    ) {
      changed.push(`in_app.${key}`);
    }
  }
  return changed;
}

async function planFamily(novu: Novu, want: CreateWorkflowDto): Promise<Plan> {
  const id = want.workflowId;
  let live: WorkflowResponseDto;
  try {
    live = (await novu.workflows.get(id)).result;
  } catch (err) {
    if (isNotFound(err)) return { action: "create", id };
    throw err;
  }
  const changed = diff(live, want);
  return changed.length === 0
    ? { action: "unchanged", id }
    : { action: "update", id, changed };
}

/** Everything live that is not a family: ours to retire, named to delete, or someone else's. */
async function planOthers(novu: Novu, named: Set<string>): Promise<Plan[]> {
  const familyIds = new Set<string>(FAMILIES.map((f) => f.id));
  const eventIds = new Set<string>(Object.keys(EVENT_FAMILY));
  const { result } = await novu.workflows.list({ limit: 100 });
  return result.workflows
    .filter((w) => !familyIds.has(w.workflowId))
    .map((w) => {
      const id = w.workflowId;
      let reason: string | null = named.has(id)
        ? "named, not in the code"
        : null;
      if (RETIRED_FAMILY_IDS.includes(id)) {
        reason = "a family the code no longer has";
      }
      if (eventIds.has(id)) {
        reason = `${w.origin} workflow for an event now in "${EVENT_FAMILY[id as keyof typeof EVENT_FAMILY]}"`;
      }
      return reason === null
        ? { action: "foreign" as const, id }
        : { action: "retire" as const, id, reason };
    });
}

export type PlanItem = { p: Plan; want?: CreateWorkflowDto };

/** The ids in a `--retire` value. */
function idSet(named: string): Set<string> {
  return new Set(
    named
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

/** The whole plan; a live family named in `--retire` is retired and created again. */
export async function planSync(
  novu: Novu,
  { named, only }: { named: string; only?: string },
): Promise<PlanItem[]> {
  const families = FAMILIES.filter((f) => !only || f.id === only);
  if (families.length === 0) throw new Error(`no family matches ${only}`);
  const ids = idSet(named);

  const plans: PlanItem[] = only
    ? []
    : (await planOthers(novu, ids)).map((p) => ({ p }));
  for (const f of families) {
    const want = toFamilyDto(f);
    const p = await planFamily(novu, want);
    if (p.action !== "create" && ids.has(f.id)) {
      const reason = "named: deleted here and created again";
      plans.push(
        { p: { action: "retire", id: f.id, reason } },
        { p: { action: "create", id: f.id }, want },
      );
    } else {
      plans.push({ p, want });
    }
  }
  return plans;
}

/** `gone` means a delete found nothing, so this run deleted nothing. */
export async function apply(
  novu: Pick<Novu, "workflows">,
  p: Plan,
  want?: CreateWorkflowDto,
): Promise<"gone" | void> {
  switch (p.action) {
    case "unchanged":
    case "foreign":
      return;
    case "retire":
      try {
        await novu.workflows.delete(p.id);
      } catch (err) {
        // Already gone: an earlier run deleted it and a stale read still showed it.
        if (!isNotFound(err)) throw err;
        return "gone";
      }
      return;
    case "create":
      await novu.workflows.create(want!);
      return;
    case "update": {
      // In place, keeping the live step's id so its history survives. The
      // manifest's preferences replace any subscriber-editable live ones.
      const live = (await novu.workflows.get(p.id)).result;
      const liveStep = live.steps.find((s) => s.type === "in_app");
      const step = want!.steps[0] as InAppStepUpsertDto;
      const update: UpdateWorkflowDto = {
        ...want!,
        origin: "novu-cloud",
        preferences: { user: FAMILY_PREFERENCES, workflow: FAMILY_PREFERENCES },
        steps: [
          {
            ...step,
            name: IN_APP_STEP_NAME,
            ...(liveStep ? { id: liveStep.id, stepId: liveStep.stepId } : {}),
          },
        ],
      };
      await novu.workflows.update(update, p.id);
    }
  }
}

/** The planned retirements that `--retire` does not name. */
export function unnamedRetirements(plans: Plan[], named: string): string[] {
  const allowed = idSet(named);
  return plans
    .filter((p) => p.action === "retire" && !allowed.has(p.id))
    .map((p) => p.id);
}

/**
 * The plan lines a reader must not miss. `codeChanged` holds, per family, the
 * fields the code changed since the last synced commit; without it an edit made
 * in Novu cannot be told apart from a change in the code.
 */
export function planNotes(
  plans: Plan[],
  codeChanged?: Record<string, string[]>,
): string[] {
  return plans.flatMap((p) => {
    if (p.action === "retire") {
      const again = plans.some((q) => q.action === "create" && q.id === p.id)
        ? ", then created again"
        : "";
      return [`retire: ${p.id} is deleted from Novu with its history${again}.`];
    }
    if (p.action === "foreign") {
      return [`foreign: ${p.id} is live in Novu, not in the code; left alone.`];
    }
    if (p.action !== "update" || !codeChanged) return [];
    const fields = p.changed.filter((f) => !codeChanged[p.id]?.includes(f));
    return fields.length === 0
      ? []
      : [
          `overwrite: ${p.id} (${fields.join(", ")}) differs in Novu although the code did not change it: an edit in the Novu dashboard, or an earlier run that stopped part way. The sync overwrites it.`,
        ];
  });
}

function planCounts(body: string): string {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    json = undefined;
  }
  const counts = planLimitSchema.safeParse(json);
  return counts.success
    ? `the plan allows ${counts.data.limit} workflows, ${counts.data.currentCount} are live`
    : "the plan allows no more workflows";
}

/** A failed create as the stop to report; `missing` is the id deleted just before it. */
function createFailure(
  err: unknown,
  deleted: string[],
  missing?: string,
): unknown {
  if (err instanceof NovuError && err.statusCode === 402) {
    let outcome = deleted.length
      ? `deleted in this run: ${deleted.join(", ")}`
      : "nothing was deleted";
    if (missing) outcome = `${missing} is deleted and not created again`;
    return new RunStop(
      `Stopped: ${planCounts(err.body)}, ${outcome}. Check Billing in Novu (Settings, Billing).`,
    );
  }
  if (!missing) return err;
  const reason = err instanceof Error ? err.message : String(err);
  return new Error(
    `${missing} was deleted and its create failed, so it is missing from Novu: ${reason}`,
    { cause: err },
  );
}

/** Create and delete the throwaway, so that a plan with no room refuses before any delete. */
async function proveCreate(novu: Novu): Promise<void> {
  const probe: Plan = { action: "retire", id: PROBE_ID, reason: "throwaway" };
  // One left by a run that died would answer "already exists".
  await apply(novu, probe);
  process.stdout.write(`proving a create with ${PROBE_ID} … `);
  try {
    await novu.workflows.create({
      ...toFamilyDto(FAMILIES[0]!),
      workflowId: PROBE_ID,
      name: PROBE_ID,
      active: false,
    });
  } catch (err) {
    throw createFailure(err, []);
  }
  await apply(novu, probe);
  console.log("done");
}

/**
 * Apply a plan: a new id (or the probe) is created before anything is deleted,
 * and a workflow that is created again is deleted only straight before its create.
 */
export async function writePlan(novu: Novu, items: PlanItem[]): Promise<void> {
  const of = (action: Plan["action"]) =>
    items.filter(({ p }) => p.action === action);
  const creates = of("create");
  const retirements = of("retire");
  const createdIds = new Set(creates.map(({ p }) => p.id));
  const replaced = new Map(
    retirements.filter(({ p }) => createdIds.has(p.id)).map((r) => [r.p.id, r]),
  );
  const [first, ...rest] = creates.filter(({ p }) => !replaced.has(p.id));
  const deleted: string[] = [];

  const run = async (item: PlanItem) => {
    process.stdout.write(`applying ${item.p.action} ${item.p.id} … `);
    const outcome = await apply(novu, item.p, item.want);
    console.log("done");
    if (item.p.action === "retire" && outcome !== "gone") {
      deleted.push(item.p.id);
    }
  };
  const create = async (item: PlanItem, missing?: string) => {
    try {
      await run(item);
    } catch (err) {
      throw createFailure(err, deleted, missing);
    }
  };

  if (first) await create(first);
  else if (replaced.size > 0) await proveCreate(novu);
  for (const r of retirements) {
    if (!replaced.has(r.p.id)) await run(r);
  }
  for (const c of rest) await create(c);
  for (const u of of("update")) await run(u);
  for (const c of creates) {
    const before = replaced.get(c.p.id);
    if (!before) continue;
    await run(before);
    await create(c, c.p.id);
  }
}

/** The value after `name`, or undefined when the option is absent. */
function option(name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : (args[i + 1] ?? "");
}

/** `--env production` targets Production; anything else is Development. */
function targetEnvironment(): NovuEnvironment {
  const i = process.argv.indexOf("--env");
  return i !== -1 && process.argv[i + 1] === "production"
    ? "production"
    : "development";
}

async function main() {
  const { name, key: secretKey } = resolveNovuSecretKey(targetEnvironment());
  if (!secretKey) throw new Error(`${name} is not set`);
  const novu = new Novu({ secretKey });

  const named = option("--retire") ?? "";
  const plans = await planSync(novu, { named, only: ONLY });

  const pending = plans.filter(
    ({ p }) => p.action !== "unchanged" && p.action !== "foreign",
  );
  for (const { p } of plans) {
    const detail =
      p.action === "update"
        ? ` (${p.changed.join(", ")})`
        : p.action === "retire"
          ? ` (${p.reason})`
          : p.action === "foreign"
            ? " (not in the manifest — left alone)"
            : "";
    console.log(`${p.action.padEnd(10)} ${p.id}${detail}`);
  }
  console.log(
    `\n${plans.length} live+wanted: ${pending.length} to change, ${plans.length - pending.length} unchanged`,
  );

  const planned = plans.map(({ p }) => p);
  const codeChanged = option("--code-changed");
  for (const note of planNotes(
    planned,
    codeChanged ? JSON.parse(codeChanged) : undefined,
  )) {
    console.log(`NOTE ${note}`);
  }
  const unnamed = unnamedRetirements(planned, named);
  if (unnamed.length > 0) {
    const branch = targetEnvironment() === "production" ? "prod" : "dev";
    console.log(
      `NOTE stop: nothing is written, because the plan retires workflows that were not named. To retire them, run: gh workflow run novu-sync.yml --ref ${branch} -f retire=${planned
        .filter((p) => p.action === "retire")
        .map((p) => p.id)
        .join(",")}`,
    );
  }

  if (CHECK) {
    if (pending.length > 0) {
      console.error("novu:check — the environment does not match the manifest");
      process.exit(1);
    }
    return;
  }
  if (DRY_RUN || pending.length === 0) return;
  if (unnamed.length > 0) process.exit(1);

  await writePlan(novu, plans);
}

if (require.main === module) {
  main().catch((err) => {
    // A new line, because a write may have left its progress line open.
    console.error(err instanceof RunStop ? `\n${err.message}` : err);
    process.exit(1);
  });
}

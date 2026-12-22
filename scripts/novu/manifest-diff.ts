/**
 * What the sync would write, compared between two commits without a Novu key.
 *
 *   tsx scripts/novu/manifest-diff.ts render <out.json>
 *   tsx scripts/novu/manifest-diff.ts compare <base.json> <head.json>
 *   tsx scripts/novu/manifest-diff.ts fields <base.json> <head.json>
 *
 * It reads no live state, so it cannot name the live workflows a sync retires;
 * only the keyed `--dry-run` can.
 */

import fs from "node:fs";
import { EVENT_FAMILY, FAMILIES, toFamilyDto } from "../../lib/novu/templates";

type Step = { controlValues?: Record<string, unknown> };
export type Manifest = {
  families: Record<string, Record<string, unknown> & { steps?: Step[] }>;
  events: string[];
};

export function renderManifest(): Manifest {
  return {
    families: Object.fromEntries(
      FAMILIES.map((f) => [f.id, { ...toFamilyDto(f) }]),
    ) as Manifest["families"],
    events: Object.keys(EVENT_FAMILY).sort(),
  };
}

/** The per-event branches of a family's `{% case payload.event %}` text. */
function branches(text: unknown): Map<string, string> {
  const parts = String(text ?? "")
    .replace(/\{% endcase %\}$/, "")
    .split(/\{% when '([^']+)' %\}/);
  const out = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 2) out.set(parts[i]!, parts[i + 1]!);
  return out;
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

function familyChanges(
  id: string,
  base: Manifest["families"][string],
  head: Manifest["families"][string],
): string[] {
  const lines: string[] = [];
  const fields = Object.keys({ ...base, ...head }).filter(
    (k) => k !== "steps" && !same(base[k], head[k]),
  );
  if (fields.length > 0) lines.push(`update ${id}: ${fields.join(", ")}`);
  const before = base.steps?.[0]?.controlValues ?? {};
  const after = head.steps?.[0]?.controlValues ?? {};
  for (const key of Object.keys({ ...before, ...after })) {
    if (same(before[key], after[key])) continue;
    const was = branches(before[key]);
    const is = branches(after[key]);
    if (was.size === 0 && is.size === 0) {
      lines.push(`update ${id}: in_app.${key}`);
      continue;
    }
    for (const event of Array.from(new Set([...was.keys(), ...is.keys()]))) {
      if (was.get(event) === is.get(event)) continue;
      lines.push(
        `update ${id}: in_app.${key} for ${event}`,
        `  before: ${was.get(event) ?? "(none)"}`,
        `  after:  ${is.get(event) ?? "(none)"}`,
      );
    }
  }
  if (lines.length === 0 && !same(base, head)) lines.push(`update ${id}`);
  return lines;
}

/** Per live family, the fields the code changed, named as the sync's plan names them. */
export function changedFields(
  base: Manifest,
  head: Manifest,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [id, want] of Object.entries(head.families)) {
    const had = base.families[id];
    if (!had) continue;
    const before = had.steps?.[0]?.controlValues ?? {};
    const after = want.steps?.[0]?.controlValues ?? {};
    out[id] = [
      ...Object.keys({ ...had, ...want }).filter(
        (k) => k !== "steps" && !same(had[k], want[k]),
      ),
      ...Object.keys({ ...before, ...after })
        .filter((k) => !same(before[k], after[k]))
        .map((k) => `in_app.${k}`),
    ];
  }
  return out;
}

export function describeChanges(base: Manifest, head: Manifest): string[] {
  const lines: string[] = [];
  for (const [id, want] of Object.entries(head.families)) {
    const had = base.families[id];
    if (had) lines.push(...familyChanges(id, had, want));
    else lines.push(`create ${id}`);
  }
  for (const id of Object.keys(base.families)) {
    if (!head.families[id]) {
      lines.push(`removed from the code, left live by the sync: ${id}`);
    }
  }
  const known = new Set(base.events);
  for (const event of head.events) {
    if (!known.has(event)) {
      lines.push(`new event, a live workflow of this id is retired: ${event}`);
    }
  }
  return lines;
}

function main() {
  const [mode, first, second] = process.argv.slice(2);
  if (mode === "render" && first) {
    fs.writeFileSync(first, JSON.stringify(renderManifest()));
    return;
  }
  const read = (file: string) =>
    JSON.parse(fs.readFileSync(file, "utf8")) as Manifest;
  if (mode === "fields" && first && second) {
    console.log(JSON.stringify(changedFields(read(first), read(second))));
    return;
  }
  if (mode === "compare" && first && second) {
    const lines = describeChanges(read(first), read(second));
    console.log(
      [
        "## Changes since the last synced commit (no key used)",
        "This compares the code only. What is retired and what was edited in Novu appear in the keyed plan.",
        "````",
        ...(lines.length > 0 ? lines : ["No workflow document differs."]),
        "````",
      ].join("\n"),
    );
    return;
  }
  console.error(
    "usage: manifest-diff.ts render <out> | compare|fields <base> <head>",
  );
  process.exit(2);
}

if (require.main === module) main();

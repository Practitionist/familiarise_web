/** @vitest-environment node */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import {
  changedFields,
  describeChanges,
  renderManifest,
  type Manifest,
} from "@/scripts/novu/manifest-diff";
import {
  planNotes,
  unnamedRetirements,
  type Plan,
} from "@/scripts/novu/sync-workflows";

const ROOT = path.join(__dirname, "..", "..");

/** The repo files a script loads at run time, type-only imports left out. */
function runtimeImports(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const source = ts.createSourceFile(
    entry,
    fs.readFileSync(path.join(ROOT, entry), "utf8"),
    ts.ScriptTarget.Latest,
  );
  for (const node of source.statements) {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    }
    if (!specifier || !ts.isStringLiteral(specifier)) continue;
    const name = specifier.text;
    if (!name.startsWith(".") && !name.startsWith("@/")) continue;
    const target = name.startsWith("@/")
      ? name.slice(2)
      : path.join(path.dirname(entry), name);
    const file = [`${target}.ts`, path.join(target, "index.ts")].find((f) =>
      fs.existsSync(path.join(ROOT, f)),
    );
    if (!file) throw new Error(`${entry} imports unresolved ${name}`);
    runtimeImports(file, seen);
  }
  return seen;
}

describe("novu-sync.yml", () => {
  it("watches every file the sync loads", () => {
    const yaml = fs.readFileSync(
      path.join(ROOT, ".github/workflows/novu-sync.yml"),
      "utf8",
    );
    const block = /SYNC_PATHS: >-\n((?: {8}\S+\n)+)/.exec(yaml)?.[1];
    const watched = (block ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const loaded = Array.from(runtimeImports("scripts/novu/sync-workflows.ts"));

    expect(loaded).toContain("lib/novu/templates/b2c.ts");
    expect(
      loaded.filter(
        (file) => !watched.some((w) => file === w || file.startsWith(`${w}/`)),
      ),
    ).toEqual([]);
  });
});

describe("what a CI run stops on and reports", () => {
  const plans: Plan[] = [
    { action: "retire", id: "old-a", reason: "" },
    { action: "retire", id: "old-b", reason: "" },
    { action: "foreign", id: "by-hand" },
    { action: "update", id: "payment", changed: ["name", "in_app.body"] },
    { action: "create", id: "refund" },
  ];

  it("stops on a retirement the run does not name", () => {
    expect(unnamedRetirements(plans, "")).toEqual(["old-a", "old-b"]);
    expect(unnamedRetirements(plans, "old-a")).toEqual(["old-b"]);
    expect(unnamedRetirements(plans, "old-a, old-b")).toEqual([]);
  });

  it("names an overwrite only for a field the code left alone", () => {
    const notes = planNotes(plans, { payment: ["in_app.body"] });

    expect(notes.map((n) => n.split(" ").slice(0, 2).join(" "))).toEqual([
      "retire: old-a",
      "retire: old-b",
      "foreign: by-hand",
      "overwrite: payment",
    ]);
    expect(notes[3]).toContain("(name)");
    expect(planNotes(plans).some((n) => n.startsWith("overwrite"))).toBe(false);
  });
});

describe("manifest-diff", () => {
  it("is empty for the same documents", () => {
    expect(describeChanges(renderManifest(), renderManifest())).toEqual([]);
  });

  it("names the changed event, a new family, a removed one and a new event", () => {
    const doc = (body: string) => ({
      name: "Payments",
      steps: [{ controlValues: { body } }],
    });
    const when = (text: string) =>
      `{% case payload.event %}{% when 'payment-failed' %}${text}{% endcase %}`;
    const base: Manifest = {
      families: { payment: doc(when("Old")), trial: doc("x") },
      events: ["payment-failed"],
    };
    const head: Manifest = {
      families: { payment: doc(when("New")), refund: doc("y") },
      events: ["payment-failed", "refund-failed"],
    };

    expect(changedFields(base, head)).toEqual({ payment: ["in_app.body"] });
    expect(describeChanges(base, head)).toEqual([
      "update payment: in_app.body for payment-failed",
      "  before: Old",
      "  after:  New",
      "create refund",
      "removed from the code (the keyed plan says its fate): trial",
      "new event, a live workflow of this id is retired: refund-failed",
    ]);
  });
});

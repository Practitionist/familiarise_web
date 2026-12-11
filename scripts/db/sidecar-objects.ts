/**
 * #705 / #1319 — the one parser for "which objects do the sidecars promise?".
 *
 * `scripts/db/assert-sidecar-applied.ts` (the post-push assertion) and
 * `scripts/ci/check-db-sidecars.ts` (the CI guard) both read this, so a
 * regression test guards the script instead of a copy of it. Two parsers used
 * to exist: the CI one was quote-aware and saw triggers and non-unique
 * indexes across all three .sql files, the local one saw only unique indexes
 * in check-constraints.sql and stripped comments by line prefix. They could
 * disagree about what "applied" meant; now they cannot.
 *
 * Staged-for-the-reset objects are commented out, so stripping comments is
 * what excludes them. Splitting on the STAGED banner did NOT — active SQL sat
 * below it, which is how `appointment_doc_thread_version_unique` and
 * `onboarding_draft_payload_size` went unasserted.
 */

import fs from "node:fs";
import path from "node:path";

export type SidecarObjectKind =
  "constraint" | "index" | "trigger" | "view" | "function";

export interface SidecarObject {
  kind: SidecarObjectKind;
  name: string;
  table?: string;
  /** A function's argument types in declaration order, and its return type. */
  args?: string[];
  returns?: string;
  /** File name inside prisma/sql, e.g. check-constraints.sql. */
  source: string;
}

/** Index just past the closing quote of a single-quoted literal opened at `i`. */
function scanSingleQuoted(sql: string, i: number): number {
  let j = i + 1;
  while (j < sql.length && sql[j] !== "'") j++;
  return Math.min(j + 1, sql.length);
}

/** Index just past the closing tag of a dollar-quoted body opened at `i`. */
function scanDollarQuoted(sql: string, i: number, tag: string): number {
  const close = sql.indexOf(tag, i + tag.length);
  return close === -1 ? sql.length : close + tag.length;
}

/**
 * Index just past the end of a block comment opened at `i`. Block comments
 * NEST in Postgres, unlike C, so scanning to the first close is wrong.
 */
function scanBlockComment(sql: string, i: number): number {
  let depth = 1;
  let j = i + 2;
  while (j < sql.length && depth > 0) {
    if (sql.startsWith("/*", j)) {
      depth++;
      j += 2;
    } else if (sql.startsWith("*/", j)) {
      depth--;
      j += 2;
    } else {
      j++;
    }
  }
  return j;
}

/**
 * Strip SQL comments before matching. Quote-aware: a `--` inside a string
 * literal is data, and trigger bodies live in dollar-quoted blocks that
 * routinely contain `--`. A comment becomes a SPACE, never nothing: Postgres
 * treats comments as whitespace, so one can legally separate two tokens.
 */
export function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;

  while (i < sql.length) {
    const dollar = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64));
    if (dollar) {
      const end = scanDollarQuoted(sql, i, dollar[0]);
      out += sql.slice(i, end);
      i = end;
    } else if (sql[i] === "'") {
      const end = scanSingleQuoted(sql, i);
      out += sql.slice(i, end);
      i = end;
    } else if (sql.startsWith("--", i)) {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
    } else if (sql.startsWith("/*", i)) {
      i = scanBlockComment(sql, i);
      out += " ";
    } else {
      out += sql[i++];
    }
  }
  return out;
}

const CONSTRAINT_RE =
  /ALTER\s+TABLE\s+"?(\w+)"?\s+ADD\s+CONSTRAINT\s+"?([A-Za-z0-9_]+)"?/gi;
const INDEX_RE =
  /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/gi;
const UNIQUE_INDEX_RE =
  /CREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/gi;
const TRIGGER_RE = /CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+(\w+)/gi;
const VIEW_RE = /CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+"?([A-Za-z0-9_]+)"?/gi;
const FUNCTION_RE =
  /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?"?([A-Za-z0-9_]+)"?\s*\(([^)]*)\)\s*RETURNS\s+([A-Za-z_][\w.]*)/gi;

/** An argument's type: the declaration without its mode, name and default. */
function argumentType(declaration: string): string {
  const words = declaration
    .replace(/\s+(?:DEFAULT\b|=).*$/i, "")
    .trim()
    .split(/\s+/);
  if (/^(?:IN|OUT|INOUT|VARIADIC)$/i.test(words[0])) words.shift();
  return (words.length > 1 ? words.slice(1) : words).join(" ").toLowerCase();
}

/** Every declared object in one sidecar file's text. */
export function parseSidecarSql(sql: string, source: string): SidecarObject[] {
  const active = stripSqlComments(sql);
  const out: SidecarObject[] = [];
  for (const m of active.matchAll(CONSTRAINT_RE)) {
    out.push({ kind: "constraint", table: m[1], name: m[2], source });
  }
  for (const m of active.matchAll(INDEX_RE)) {
    out.push({ kind: "index", name: m[1], source });
  }
  for (const m of active.matchAll(TRIGGER_RE)) {
    out.push({ kind: "trigger", name: m[1], source });
  }
  for (const m of active.matchAll(VIEW_RE)) {
    out.push({ kind: "view", name: m[1], source });
  }
  for (const m of active.matchAll(FUNCTION_RE)) {
    const args = m[2].trim() === "" ? [] : m[2].split(",").map(argumentType);
    out.push({
      kind: "function",
      name: m[1],
      args,
      returns: m[3].toLowerCase(),
      source,
    });
  }
  return out;
}

/** The files `db:sidecars` replays; other prisma/sql files are one-off rollouts of schema-declared objects. */
export const SIDECAR_FILES = [
  "check-constraints.sql",
  "ledger-triggers.sql",
  "payment-legs-triggers.sql",
  "analytics-views.sql",
  "database-settings.sql",
  "uuidv7.sql",
] as const;

/** Every declared object across the sidecar files in `dir`. */
export function parseSidecarDirectory(dir: string): SidecarObject[] {
  return SIDECAR_FILES.filter((f) => fs.existsSync(path.join(dir, f))).flatMap(
    (file) =>
      parseSidecarSql(fs.readFileSync(path.join(dir, file), "utf8"), file),
  );
}

export interface SidecarObjects {
  constraints: string[];
  indexes: string[];
}

/**
 * Back-compat shape used by the idempotency test: constraint names plus
 * UNIQUE index names from one file's text. Thin wrapper over parseSidecarSql.
 */
export function parseSidecarObjects(sql: string): SidecarObjects {
  const active = stripSqlComments(sql);
  return {
    constraints: parseSidecarSql(sql, "inline")
      .filter((o) => o.kind === "constraint")
      .map((o) => o.name),
    indexes: [...active.matchAll(UNIQUE_INDEX_RE)].map((m) => m[1]),
  };
}

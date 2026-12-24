/**
 * The migration-history gate, run in CI. Inert while prisma/migrations does not exist.
 *
 * - Shape: every migration.sql is `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`,
 *   because Prisma 7.10 `migrate deploy` otherwise commits each statement on its own.
 *   A file holding a CONCURRENTLY statement holds only that statement, unwrapped.
 * - History against a base ref, required in CI: a new folder sorts after the base's
 *   newest, and no folder the base already has is edited or deleted (`migrate status`
 *   misses both).
 * - `migrate diff --from-migrations … --to-schema prisma/schema.prisma` is empty apart
 *   from dropping the NULLS NOT DISTINCT unique indexes schema.prisma cannot declare.
 *
 * `--files-only` skips that diff, which needs a local shadow database.
 *
 * Usage: SHADOW_DATABASE_URL=<localhost migrations_shadow url> tsx scripts/ci/check-migrations.ts [<base-ref>] [--files-only]
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import { stripSqlComments } from "../db/sidecar-objects";
import { shadowRefusal } from "./database-target";
import { gitBin } from "./git-bin";

const ROOT = path.join(__dirname, "..", "..");
export const MIGRATIONS_DIR = path.join(ROOT, "prisma", "migrations");
export const LOCK_FILE = path.join(MIGRATIONS_DIR, "migration_lock.toml");
// A git ref name, never an option: no leading `-`, no whitespace or `..`.
const REF = /^(?!-)(?!.*\.\.)[\w./@^~-]+$/;

/** Collapse whitespace and drop a trailing `;`, so two renderings of one statement compare equal. */
export const normalise = (s: string) =>
  s.replace(/\s+/g, " ").trim().replace(/;$/, "").trim();

/** Index just past the quoted run opened at `i` (`''` and `""` escapes read as close-then-open). */
function skipQuoted(sql: string, i: number): number {
  const close = sql.indexOf(sql[i], i + 1);
  return close === -1 ? sql.length : close + 1;
}

/** A dollar-quote tag: `$$`, or `$name$` where the name may hold digits after its first character. */
const DOLLAR_TAG = /^\$(?:[A-Za-z_]\w*)?\$/;

/** Index just past the dollar-quoted body opened at `i`, or -1 when `i` opens none. */
function skipDollar(sql: string, i: number): number {
  const tag = DOLLAR_TAG.exec(sql.slice(i, i + 64))?.[0];
  if (!tag) return -1;
  const close = sql.indexOf(tag, i + tag.length);
  return close === -1 ? sql.length : close + tag.length;
}

/**
 * The executable statements of a migration file or a diff plan, comments removed and
 * whitespace collapsed. Splits on a `;` outside quotes and dollar-quoted bodies only.
 */
export function splitStatements(sql: string): string[] {
  return rawStatements(sql)
    .map(normalise)
    .filter((s) => s.length > 0);
}

/** The statements as written, comments outside bodies removed, without their `;`. */
export function rawStatements(sql: string): string[] {
  const text = stripSqlComments(sql);
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const dollarEnd = ch === "$" ? skipDollar(text, i) : -1;
    if (dollarEnd !== -1) {
      i = dollarEnd;
    } else if (ch === "'") {
      i = skipLiteral(text, i);
    } else if (ch === '"') {
      i = skipQuoted(text, i);
    } else {
      if (ch === ";") {
        out.push(text.slice(start, i));
        start = i + 1;
      }
      i++;
    }
  }
  out.push(text.slice(start));
  return out.filter((s) => s.trim().length > 0);
}

/** Index just past the string literal opened at `i`; `''` is a quote, and so is `\'` in an E'' string. */
function skipLiteral(sql: string, i: number): number {
  const escapes = /[Ee]/.test(sql[i - 1] ?? "") && !/\w/.test(sql[i - 2] ?? "");
  let j = i + 1;
  while (j < sql.length) {
    if ((escapes && sql[j] === "\\") || sql.startsWith("''", j)) j += 2;
    else if (sql[j] === "'") return j + 1;
    else j++;
  }
  return sql.length;
}

/** Index just past the comment opened at `i`, or -1 when `i` opens none. */
function commentEnd(sql: string, i: number): number {
  if (sql.startsWith("--", i)) {
    const nl = sql.indexOf("\n", i);
    return nl === -1 ? sql.length : nl;
  }
  if (sql.startsWith("/*", i)) {
    const close = sql.indexOf("*/", i + 2);
    return close === -1 ? sql.length : close + 2;
  }
  return -1;
}

/**
 * The SQL with comments, string literals and dollar-quoted strings blanked, so only
 * executable words are matched. Quoted identifiers are kept: they name real objects.
 */
export function codeOnly(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    let end = commentEnd(sql, i);
    if (end === -1 && ch === "$") end = skipDollar(sql, i);
    if (end === -1 && ch === "'") end = skipLiteral(sql, i);
    if (end === -1 && ch === '"') {
      end = skipQuoted(sql, i);
      out += sql.slice(i, end);
    } else if (end === -1) {
      out += ch;
      end = i + 1;
    } else {
      out += " ".repeat(end - i);
    }
    i = end;
  }
  return out;
}

/** The code a DO block runs, with its own comments and literals blanked; null when it is no DO block. */
export function doBlockCode(statement: string): string | null {
  if (!/^DO\b/i.test(statement)) return null;
  // The body is the first string after DO [LANGUAGE name].
  for (let i = 2; i < statement.length; i++) {
    const tag = DOLLAR_TAG.exec(statement.slice(i, i + 64))?.[0];
    if (tag) {
      const close = statement.indexOf(tag, i + tag.length);
      return codeOnly(
        statement.slice(i + tag.length, close === -1 ? undefined : close),
      );
    }
    if (statement[i] === "'")
      return codeOnly(
        statement
          .slice(i + 1, skipLiteral(statement, i) - 1)
          .replace(/''/g, "'"),
      );
  }
  return "";
}

const LOCK_TIMEOUT = /^SET LOCAL lock_timeout\s*(?:=|TO)\s*'3s'$/i;
const TRANSACTION_CONTROL =
  /^(?:BEGIN|COMMIT|ROLLBACK|START TRANSACTION|END|ABORT)\b/i;

/** Transaction-shape problems in one migration file; empty when it is well formed. */
export function lintTransactionShape(statements: string[]): string[] {
  if (statements.length === 0) return ["is empty"];
  if (statements.some((s) => /\bCONCURRENTLY\b/i.test(codeOnly(s)))) {
    return statements.length === 1
      ? []
      : [
          "holds a CONCURRENTLY statement alongside others; it must be the file's only statement, with no BEGIN",
        ];
  }
  const problems: string[] = [];
  if (!/^BEGIN$/i.test(statements[0]))
    problems.push("does not start with BEGIN;");
  if (!LOCK_TIMEOUT.test(statements[1] ?? ""))
    problems.push(
      "does not run SET LOCAL lock_timeout = '3s'; straight after BEGIN;",
    );
  if (!/^COMMIT$/i.test(statements.at(-1) ?? ""))
    problems.push("does not end with COMMIT;");
  const inner = statements.slice(1, -1);
  if (inner.some((s) => TRANSACTION_CONTROL.test(s)))
    problems.push("opens or closes a second transaction");
  if (
    inner.some(
      (s) =>
        (/^(?:SET|RESET)\b/i.test(s) && !/^SET LOCAL\b/i.test(s)) ||
        /\bset_config\s*\([^)]*,\s*false\s*\)/i.test(s),
    )
  )
    problems.push(
      "sets a session-level value (SET, RESET or set_config(…, false)), which leaks into later migrations; use SET LOCAL",
    );
  return problems;
}

/**
 * Split an ALTER TABLE action list on its top-level commas: one inside parentheses
 * (numeric(10,2)) or a quoted identifier ("a,b") belongs to the clause.
 */
function topLevelClauses(actions: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < actions.length) {
    const ch = actions[i];
    if (ch === '"' || ch === "'") {
      i = ch === "'" ? skipLiteral(actions, i) : skipQuoted(actions, i);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(actions.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  out.push(actions.slice(start).trim());
  return out;
}

const NAME = String.raw`(?:"?\w+"?\.)?"?(\w+)"?`;
/** A possibly schema-qualified, possibly quoted reference to the name `n`. */
const qualified = (n: string) =>
  String.raw`(?:"?\w+"?\.)?"?` + n + String.raw`"?(?!\w)`;
/** The table an ALTER TABLE statement changes. */
const ALTERED_TABLE = new RegExp(
  String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${NAME}`,
  "i",
);
/** The `ON <table>` straight after a dropped trigger's or policy's name. */
const DROPPED_ON = new RegExp(String.raw`^\s+ON\s+(?:ONLY\s+)?${NAME}`, "i");
/**
 * A DROP of these kinds is a replacement when the same file creates the same name again;
 * a constraint, trigger or policy only on the same table (`rel`), since names repeat across tables.
 */
const REPLACEABLE: Record<string, (name: string, rel?: string) => RegExp> = {
  CONSTRAINT: (n, rel) =>
    new RegExp(
      (rel
        ? String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?` +
          qualified(rel) +
          "[^;]*"
        : "") + String.raw`\bADD\s+CONSTRAINT\s+"?${n}"?(?=[\s(])`,
      "i",
    ),
  INDEX: (n) =>
    new RegExp(
      String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?"?${n}"?\s`,
      "i",
    ),
  TRIGGER: (n, rel) =>
    new RegExp(
      String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+"?${n}"?\s` +
        (rel ? String.raw`[^;]*?\bON\s+(?:ONLY\s+)?` + qualified(rel) : ""),
      "i",
    ),
  VIEW: (n) =>
    new RegExp(
      String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+` +
        qualified(n) +
        String.raw`\s`,
      "i",
    ),
  FUNCTION: (n) =>
    new RegExp(
      String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+` +
        qualified(n) +
        String.raw`\s*\(`,
      "i",
    ),
  POLICY: (n, rel) =>
    new RegExp(
      String.raw`\bCREATE\s+POLICY\s+"?${n}"?\s` +
        (rel ? String.raw`[^;]*?\bON\s+` + qualified(rel) : ""),
      "i",
    ),
};
const DROP_CLAUSE = new RegExp(
  String.raw`\bDROP\s+(NOT\s+NULL\b|(CONSTRAINT|INDEX|TRIGGER|VIEW|FUNCTION|POLICY)\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${NAME}|(?:MATERIALIZED\s+)?\w+)`,
  "gi",
);

/** Upper-cased words and punctuation; a quoted identifier stays one quoted token, never a keyword. */
function tokens(code: string): string[] {
  return (code.match(/"(?:[^"]|"")*"|[A-Za-z_][\w$]*|\S/g) ?? []).map((t) =>
    t.startsWith('"') ? t : t.toUpperCase(),
  );
}

const CLAUSE_END = ["RETURNING", "LOOP"];

/** The words of the statement or CTE that starts at `i`, up to one of `ends`, without its nested parentheses. */
function clauseWords(t: string[], i: number, ends = CLAUSE_END): string[] {
  const words: string[] = [];
  let depth = 0;
  for (let j = i + 1; j < t.length && t[j] !== ";"; j++) {
    if (t[j] === "(") depth++;
    else if (t[j] === ")") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0) {
      if (ends.includes(t[j])) break;
      words.push(t[j]);
    }
  }
  return words;
}

// FOR UPDATE, FOR NO KEY UPDATE, ON UPDATE and trigger events are not row changes.
const NOT_A_ROW_UPDATE = new Set(["FOR", "KEY", "ON", "BEFORE", "AFTER", "OR"]);

/** The DELETE FROM or UPDATE … SET at `i` that names no WHERE of its own, or null. */
function unboundedRowChange(t: string[], i: number): string | null {
  const isDelete = t[i] === "DELETE" && t[i + 1] === "FROM";
  // `UPDATE SET` is an upsert's action on rows already chosen, or a MERGE's (mergeActions).
  const mayUpdate =
    t[i] === "UPDATE" &&
    t[i + 1] !== "SET" &&
    !NOT_A_ROW_UPDATE.has(t[i - 1] ?? "");
  if (!isDelete && !mayUpdate) return null;
  const words = clauseWords(t, i);
  if (words.includes("WHERE") || (mayUpdate && !words.includes("SET")))
    return null;
  return `${t[i]} without WHERE`;
}

/** The DELETE and UPDATE actions of the MERGE at `i`; its ON clause may match every row. */
function mergeActions(t: string[], i: number): string[] {
  if (t[i] !== "MERGE") return [];
  const words = clauseWords(t, i, []);
  if (!words.includes("USING")) return [];
  return ["DELETE", "UPDATE"]
    .filter((action) => words.includes(action))
    .map((action) => `MERGE with ${action}`);
}

const DATA_API_ROLES = new Set([
  "ANON",
  "AUTHENTICATED",
  "PUBLIC",
  '"anon"',
  '"authenticated"',
]);

/** Whether the GRANT at `i` names a Data API role, or PUBLIC, after its TO. */
function grantsToDataApi(t: string[], i: number): boolean {
  if (t[i] !== "GRANT" || t[i + 1] === "OPTION") return false;
  const words = t.slice(i);
  const statementEnd = words.indexOf(";");
  const grant = statementEnd === -1 ? words : words.slice(0, statementEnd);
  const to = grant.indexOf("TO");
  return (
    to !== -1 && grant.slice(to + 1).some((word) => DATA_API_ROLES.has(word))
  );
}

/** The guard-disabling clause at `i`, or null; in the replica role ordinary triggers do not fire. */
function disabledGuard(t: string[], i: number): string | null {
  const next = t[i + 1];
  if (t[i] === "DISABLE" && next === "TRIGGER") return "DISABLE TRIGGER";
  if (t[i] === "DISABLE" && next === "ROW") return "DISABLE ROW LEVEL SECURITY";
  if (t[i] === "ENABLE" && next === "REPLICA")
    return `ENABLE REPLICA ${t[i + 2] ?? ""}`;
  if (t[i] !== "SET") return null;
  const name = next === "LOCAL" || next === "SESSION" ? t[i + 2] : next;
  return name === "SESSION_REPLICATION_ROLE" ||
    name === '"session_replication_role"'
    ? "SET session_replication_role"
    : null;
}

/** Unbounded row changes, Data API grants and disabled guards in code that runs at once. */
function rowAndAccessActions(code: string): string[] {
  const t = tokens(code);
  const found = new Set<string>();
  t.forEach((_word, i) => {
    const change = unboundedRowChange(t, i);
    if (change) found.add(change);
    if (grantsToDataApi(t, i))
      found.add("GRANT to anon, authenticated or PUBLIC");
    for (const merge of mergeActions(t, i)) found.add(merge);
    const disabled = disabledGuard(t, i);
    if (disabled) found.add(disabled);
  });
  return [...found];
}

/**
 * Why one statement may run only in a `_contract` folder, one label per destructive action.
 * `fileDdl` is the whole file's DDL with comments and literals removed, for the replacement test.
 */
export function destructiveActions(
  statement: string,
  fileDdl: string,
): string[] {
  // A DO block runs its body now, so its body is read; a function body only runs when called.
  const body = doBlockCode(statement);
  if (body !== null) return doBlockActions(body, fileDdl);
  const text = codeOnly(statement);
  const found: string[] = [];
  if (/^TRUNCATE\b/i.test(text)) found.push("TRUNCATE");
  if (/\bRENAME\b/i.test(text)) found.push("RENAME");
  found.push(...dropActions(text, fileDdl));
  if (/\bSET\s+NOT\s+NULL\b/i.test(text)) found.push("SET NOT NULL");
  if (/^ALTER\s+TABLE\b/i.test(text)) found.push(...alterTableActions(text));
  found.push(...rowAndAccessActions(text));
  return found;
}

/** Each DROP the same file does not re-create; DROP NOT NULL relaxes a rule and is allowed. */
function dropActions(text: string, fileDdl: string): string[] {
  const found: string[] = [];
  const altered = ALTERED_TABLE.exec(text)?.[1];
  for (const m of text.matchAll(DROP_CLAUSE)) {
    if (m[1].toUpperCase().startsWith("NOT")) continue;
    const kind = m[2]?.toUpperCase();
    if (!kind) {
      found.push(`DROP ${m[1].toUpperCase()}`);
      continue;
    }
    const rel =
      kind === "CONSTRAINT"
        ? altered
        : DROPPED_ON.exec(text.slice((m.index ?? 0) + m[0].length))?.[1];
    if (!REPLACEABLE[kind](m[3], rel).test(fileDdl))
      found.push(`DROP ${kind} ${m[3]}`);
  }
  return found;
}

/** A column type change, and an added column that is required with no default. */
function alterTableActions(text: string): string[] {
  const found: string[] = [];
  if (/\bALTER\s+(?:COLUMN\s+)?"?\w+"?\s+(?:SET\s+DATA\s+)?TYPE\b/i.test(text))
    found.push("type change (it can narrow or rewrite the column)");
  const actions = text.replace(
    /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?\S+\s+/i,
    "",
  );
  const requiredWithoutDefault = topLevelClauses(actions).some(
    (clause) =>
      /^ADD\s+/i.test(clause) &&
      !/^ADD\s+(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b/i.test(
        clause,
      ) &&
      /\bNOT\s+NULL\b/i.test(clause) &&
      !/\b(?:DEFAULT|GENERATED)\b/i.test(clause),
  );
  if (requiredWithoutDefault)
    found.push(
      "required column without a default (old code inserts without it)",
    );
  return found;
}

/** A DO block runs its body at once, so its code is classified like the file's own statements. */
function doBlockActions(code: string, fileDdl: string): string[] {
  if (/\bEXECUTE\b/i.test(code))
    return ["dynamic SQL in a DO block (the gate cannot read it)"];
  const found = new Set<string>(rowAndAccessActions(code));
  if (/\bTRUNCATE\b/i.test(code)) found.add("TRUNCATE");
  if (/\bRENAME\b/i.test(code)) found.add("RENAME");
  if (/\bSET\s+NOT\s+NULL\b/i.test(code)) found.add("SET NOT NULL");
  for (const m of code.matchAll(/\b(?:ALTER\s+TABLE|DROP)\b[^;]*/gi))
    for (const label of destructiveActions(m[0], fileDdl)) found.add(label);
  return [...found];
}

const TRIGGER_FUNCTION = new RegExp(
  String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+${NAME}[^$]*\bRETURNS\s+(?:EVENT_)?TRIGGER\b`,
  "i",
);

/** Trigger functions declared without a pinned search_path. */
export function unpinnedTriggerFunctions(statements: string[]): string[] {
  return statements.flatMap((s) => {
    const header = codeOnly(s);
    const name = TRIGGER_FUNCTION.exec(header)?.[1];
    return name && !/\bSET\s+search_path\b/i.test(header) ? [name] : [];
  });
}

/** Every problem in one migration folder's SQL, with the destructive statements it holds. */
export function lintMigration(
  folder: string,
  sql: string,
): { problems: string[]; destructive: { statement: string; label: string }[] } {
  const statements = splitStatements(sql);
  // As written: collapsing the lines of a DO body would let its first `--` comment hide the rest.
  const written = rawStatements(sql).map((s) => s.trim());
  // A DO body runs at once, so DDL inside it can re-create what the file drops.
  const fileDdl = written.map((s) => doBlockCode(s) ?? codeOnly(s)).join(";\n");
  const at = `${folder}/migration.sql`;
  const problems = lintTransactionShape(statements).map((p) => `${at} ${p}`);
  for (const name of unpinnedTriggerFunctions(statements))
    problems.push(
      `${at}: trigger function ${name} does not pin search_path (add SET search_path = public, pg_temp)`,
    );
  const destructive = folder.endsWith("_contract")
    ? []
    : written.flatMap((statement) =>
        destructiveActions(statement, fileDdl).map((label) => ({
          statement: normalise(statement),
          label,
        })),
      );
  return { problems, destructive };
}

export const DDL_EXCEPTIONS_FILE = path.join(
  __dirname,
  "migration-ddl-exceptions.json",
);

export const ddlExceptionsSchema = z.array(
  z
    .object({
      migration: z.string().regex(/^\w+$/),
      statement: z.string().min(1),
      reason: z.string().min(20),
    })
    .strict(),
);
export type DdlException = z.infer<typeof ddlExceptionsSchema>[number];

/** Every problem across the history's files, in apply order, after the reviewed exceptions. */
export function lintHistory(
  files: { folder: string; sql: string }[],
  exceptions: DdlException[],
): string[] {
  const used = new Set<DdlException>();
  const problems: string[] = [];
  for (const { folder, sql } of files) {
    const result = lintMigration(folder, sql);
    problems.push(...result.problems);
    for (const { statement, label } of result.destructive) {
      const excepted = exceptions.find(
        (e) => e.migration === folder && normalise(e.statement) === statement,
      );
      if (excepted) used.add(excepted);
      else
        problems.push(
          `${folder}/migration.sql: ${label} runs only in a _contract folder (or add a reviewed exception to scripts/ci/migration-ddl-exceptions.json): ${statement}`,
        );
    }
  }
  for (const e of exceptions.filter((x) => !used.has(x)))
    problems.push(
      `stale exception for ${e.migration}: no destructive statement there matches "${normalise(e.statement)}"`,
    );
  return problems;
}

/** Byte order, the order `migrate deploy` applies folders in; never locale order. */
function byCodePoint(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Migration folders in the order `prisma migrate deploy` applies them. */
export function migrationFolders(dir: string = MIGRATIONS_DIR): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        fs.existsSync(path.join(dir, d.name, "migration.sql")),
    )
    .map((d) => d.name)
    .sort(byCodePoint);
}

/** Folders a branch adds that do not sort after the newest folder on its base. */
export function outOfOrder(baseFolders: string[], added: string[]): string[] {
  const newest = [...baseFolders].sort(byCodePoint).at(-1);
  return newest ? added.filter((name) => name <= newest) : [];
}

const IDENT = String.raw`(?:"?\w+"?\.)?"?(\w+)"?`;
const DROPPED_INDEX = new RegExp(
  String.raw`^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${IDENT}`,
  "i",
);
const RENAMED_INDEX = new RegExp(
  String.raw`^ALTER\s+INDEX\s+(?:IF\s+EXISTS\s+)?${IDENT}\s+RENAME\s+TO\s+${IDENT}`,
  "i",
);
const NULLS_NOT_DISTINCT_INDEX = new RegExp(
  String.raw`^CREATE\s+UNIQUE\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?${IDENT}[^;]*\bNULLS\s+NOT\s+DISTINCT\b`,
  "i",
);

/** The NULLS NOT DISTINCT unique indexes the history leaves in place; schema.prisma cannot declare them. */
export function nullsNotDistinctIndexes(files: string[]): Set<string> {
  const live = new Set<string>();
  for (const sql of files) {
    for (const s of splitStatements(sql)) {
      const created = NULLS_NOT_DISTINCT_INDEX.exec(codeOnly(s))?.[1];
      if (created) live.add(created);
      const dropped = DROPPED_INDEX.exec(s)?.[1];
      if (dropped) live.delete(dropped);
      const renamed = RENAMED_INDEX.exec(s);
      if (renamed && live.delete(renamed[1])) live.add(renamed[2]);
    }
  }
  return live;
}

/** Diff statements other than the drop of an index schema.prisma cannot declare. */
export function unexpectedDiff(plan: string, owned: Set<string>): string[] {
  return splitStatements(plan).filter((s) => {
    const dropped = DROPPED_INDEX.exec(s)?.[1];
    return !(dropped && owned.has(dropped));
  });
}

function git(root: string, args: string[]): string {
  return execFileSync(gitBin(), args, {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
  });
}

/**
 * Whether migrations are in use, and every problem with the history already applied on
 * `base`. A run in CI without a base would pass an edited or deleted migration, so it fails.
 */
export function appliedHistory(
  base: string | undefined,
  { ci, root = ROOT }: { ci: boolean; root?: string },
): { inUse: boolean; errors: string[] } {
  const onDisk = fs.existsSync(path.join(root, "prisma", "migrations"));
  const inUse = (errors: string[]) => ({ inUse: onDisk, errors });
  if (!base)
    return inUse(
      ci && onDisk
        ? [
            "no base ref was given, so an applied migration that was edited or deleted would pass; run check-migrations.ts <base-ref>",
          ]
        : [],
    );
  if (!REF.test(base))
    return inUse([`base ${JSON.stringify(base)} is not a ref name`]);
  let baseFolders: string[];
  try {
    baseFolders = foldersAt(root, base);
  } catch {
    return inUse([
      `base ${base} is not a commit in this checkout, so the applied-history check could not run`,
    ]);
  }
  return {
    inUse: onDisk || baseFolders.length > 0,
    errors: historyErrors(root, base, baseFolders),
  };
}

/** The migration folders at `base`; none before the cutover. Throws when `base` is no commit here. */
function foldersAt(root: string, base: string): string[] {
  git(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${base}^{commit}`,
  ]);
  return git(root, [
    "ls-tree",
    "-d",
    "--name-only",
    "--end-of-options",
    base,
    "prisma/migrations/",
  ])
    .split("\n")
    .filter(Boolean)
    .map((folder) => path.posix.basename(folder));
}

function historyErrors(
  root: string,
  base: string,
  baseFolders: string[],
): string[] {
  const errors: string[] = [];
  const changes = git(root, [
    "diff",
    "--name-status",
    "--no-renames",
    "--end-of-options",
    `${base}...HEAD`,
    "--",
    "prisma/migrations",
  ])
    .split("\n")
    .filter(Boolean)
    .map((row) => row.split("\t"));
  const added = new Set<string>();
  for (const [status, file] of changes) {
    const folder = file.split("/")[2];
    if (!folder || file.split("/").length < 4) continue;
    if (baseFolders.includes(folder))
      errors.push(
        `${file} is applied on ${base} and was ${status === "D" ? "deleted" : "edited"}; add a new migration instead`,
      );
    else added.add(folder);
  }
  for (const folder of outOfOrder(baseFolders, [...added]))
    errors.push(
      `${folder} sorts before ${base}'s newest migration; rename it to a later timestamp`,
    );
  return errors;
}

function schemaDiffErrors(folders: string[]): string[] {
  const shadow = process.env.SHADOW_DATABASE_URL;
  if (!shadow)
    return [
      "SHADOW_DATABASE_URL is unset, so the history-versus-schema diff could not run",
    ];
  // migrate diff wipes the shadow database.
  const refusal = shadowRefusal(shadow, [
    process.env.DATABASE_URL,
    process.env.DIRECT_URL,
  ]);
  if (refusal) return [refusal];
  const diff = spawnSync(
    path.join(ROOT, "node_modules", ".bin", "prisma"),
    [
      "migrate",
      "diff",
      "--from-migrations",
      MIGRATIONS_DIR,
      "--to-schema",
      path.join(ROOT, "prisma", "schema.prisma"),
      "--script",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (diff.status !== 0)
    return [`prisma migrate diff failed: ${(diff.stderr ?? "").trim()}`];
  const owned = nullsNotDistinctIndexes(
    folders.map((f) =>
      fs.readFileSync(path.join(MIGRATIONS_DIR, f, "migration.sql"), "utf8"),
    ),
  );
  return unexpectedDiff(diff.stdout, owned).map(
    (s) =>
      `schema.prisma and the migrations disagree; a migration is missing for: ${s}`,
  );
}

function main(base: string | undefined, filesOnly: boolean): void {
  const { inUse, errors } = appliedHistory(base, { ci: !!process.env.CI });
  if (!inUse) {
    console.log(
      "check-migrations: inert (no prisma/migrations in this checkout)",
    );
    return;
  }
  if (!fs.existsSync(LOCK_FILE))
    errors.push("prisma/migrations exists without migration_lock.toml");

  const folders = migrationFolders();
  const files = folders.map((folder) => ({
    folder,
    sql: fs.readFileSync(
      path.join(MIGRATIONS_DIR, folder, "migration.sql"),
      "utf8",
    ),
  }));
  const exceptions = ddlExceptionsSchema.parse(
    JSON.parse(fs.readFileSync(DDL_EXCEPTIONS_FILE, "utf8")),
  );
  errors.push(...lintHistory(files, exceptions));
  if (!filesOnly) errors.push(...schemaDiffErrors(folders));

  if (errors.length > 0) {
    for (const e of errors)
      console.error(`::error title=Migration history::${e}`);
    process.exit(1);
  }
  console.log(
    `check-migrations: ok (${folders.length} migrations${filesOnly ? "" : ", history matches schema.prisma"})`,
  );
}

if (process.argv[1] && /check-migrations/.test(process.argv[1])) {
  const args = process.argv.slice(2);
  main(
    args.find((a) => a !== "--files-only"),
    args.includes("--files-only"),
  );
}

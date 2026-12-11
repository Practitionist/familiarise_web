/**
 * Removes every `@map` and `@@map` from prisma/schema.prisma and rewrites the
 * SQL text that names an old database identifier, so the code matches a
 * database built from the map-free schema. Run it through apply.sh.
 *
 *   apply.sh            apply (idempotent; a second run changes nothing)
 *   apply.sh --check    change nothing; exit 1 if any SQL still names an old identifier
 *   apply.sh --inventory  only rewrite inventory.json from the schema's maps
 *
 * The old-to-new identifier pairs come from zipping the from-empty DDL of the
 * schema with and without its maps, so Prisma's derived constraint and index
 * names (truncated at 63 characters) are paired exactly. Only SQL-bearing text
 * is rewritten: raw-query templates and arguments, SQL-looking literals, the
 * sidecars and the files overrides.json names. Everything else, including
 * stored keys such as audit target kinds, is left alone.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const HERE = join(ROOT, "scripts/dev/baseline-map-removal");
const SCHEMA = join(ROOT, "prisma/schema.prisma");
const INVENTORY = join(HERE, "inventory.json");
const OVERRIDES = join(HERE, "overrides.json");

type MapClass = "rename" | "legacy-table" | "stored-text";
type MapEntry = {
  kind: "table" | "enum" | "column" | "enumValue";
  cls: MapClass;
  line: number;
  block: string;
  prisma: string;
  db: string;
};

type Inventory = {
  generatedFrom: string;
  maps: MapEntry[];
  /** Maps left in the schema because their class is kept. */
  kept: MapEntry[];
  /** `"old"` -> `"new"` for every quoted identifier that changes and has one new spelling. */
  ident: Record<string, string>;
  /** `'old'` -> `'new'` for every single-quoted DDL token that changes and has one new spelling. */
  values: Record<string, string>;
  /** Old tokens with more than one new spelling, by old table or enum type. */
  ambiguous: Record<string, Record<string, string>>;
  /** Old table names (unquoted) and their new names. */
  tables: Record<string, string>;
};

type Edit = { file: string; from: string; to: string; why: string };
type Keep = { file: string; token: string; why: string };
type Overrides = {
  /** Map classes left in the schema. */
  keepMapClasses: MapClass[];
  /** Hand-written edits, applied with `git apply` after the rewrite unless already applied. */
  patches: string[];
  edits: Edit[];
  keep: Keep[];
  /** Files whose every literal is SQL (probe tables, catalog fixtures). */
  sqlFiles: string[];
  /** Files whose literals list relations as bare words (migration plan). */
  relationListFiles: string[];
  /** Directories whose whole-string table names are SQL data (DB-tier fixtures). */
  tableDataDirs: string[];
  /** Files never rewritten: verbatim fixtures of past tool output. */
  skipFiles: string[];
  /** Relation names that name an implicit join table (`_Old`), renamed with the maps. */
  relationRenames: Record<string, string>;
};

type Flag = { file: string; line: number; rule: string; text: string };

const mode = process.argv.includes("--check")
  ? "check"
  : process.argv.includes("--inventory")
    ? "inventory"
    : "apply";

// ---------------------------------------------------------------- inventory

/** A legacy table map only re-spells its model (plural, snake_case or lowerCamel). */
function classify(
  kind: MapEntry["kind"],
  prisma: string,
  db: string,
): MapClass {
  if (kind === "enumValue" && !/^[A-Z][A-Z0-9_]*$/.test(db)) return "stored-text";
  const norm = (s: string) =>
    s.toLowerCase().replace(/_/g, "").replace(/s$/, "");
  return kind === "table" && norm(prisma) === norm(db)
    ? "legacy-table"
    : "rename";
}

function readMaps(schema: string): MapEntry[] {
  const out: MapEntry[] = [];
  let block: { kind: string; name: string } | null = null;
  const push = (e: Omit<MapEntry, "cls">) =>
    out.push({ ...e, cls: classify(e.kind, e.prisma, e.db) });
  for (const [index, line] of schema.split("\n").entries()) {
    const open = line.match(/^(model|enum|view)\s+(\w+)\s*\{/);
    if (open) {
      block = { kind: open[1], name: open[2] };
      continue;
    }
    if (line.startsWith("}")) {
      block = null;
      continue;
    }
    if (!block) continue;
    const blockMap = line.match(/@@map\("([^"]+)"\)/);
    if (blockMap) {
      push({
        kind: block.kind === "enum" ? "enum" : "table",
        line: index + 1,
        block: block.name,
        prisma: block.name,
        db: blockMap[1],
      });
      continue;
    }
    const fieldMap = line.match(/^\s*(\w+)\b.*?(?<!@)@map\("([^"]+)"\)/);
    if (fieldMap) {
      push({
        kind: block.kind === "enum" ? "enumValue" : "column",
        line: index + 1,
        block: block.name,
        prisma: fieldMap[1],
        db: fieldMap[2],
      });
    }
  }
  return out;
}

/** The schema without the given maps, matched by line. */
function stripMaps(schema: string, maps: MapEntry[]): string {
  const lines = new Set(maps.map((m) => m.line));
  return schema
    .split("\n")
    .flatMap((line, index) => {
      if (!lines.has(index + 1)) return [line];
      if (/^\s*@@map\("[^"]*"\)\s*$/.test(line)) return [];
      return [line.replace(/[ \t]*(?<!@)@map\("[^"]*"\)/, "")];
    })
    .join("\n");
}

function renameRelations(
  schema: string,
  renames: Record<string, string>,
): string {
  return Object.entries(renames).reduce(
    (out, [from, to]) =>
      out.split(`@relation("${from}"`).join(`@relation("${to}"`),
    schema,
  );
}

function ddl(schemaPath: string): string {
  return execFileSync(
    join(ROOT, "node_modules/.bin/prisma"),
    ["migrate", "diff", "--from-empty", "--to-schema", schemaPath, "--script"],
    {
      encoding: "utf8",
      // Schema-to-schema diff connects to nothing; the placeholder keeps a stray .env out.
      env: {
        ...process.env,
        DIRECT_URL: "postgresql://none:none@localhost:1/none",
        DATABASE_URL: "postgresql://none:none@localhost:1/none",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

const TOKEN = /"([^"]+)"|'([^']*)'/g;

function buildInventory(
  schema: string,
  maps: MapEntry[],
  kept: MapEntry[],
  renames: Record<string, string>,
): Inventory {
  const dir = mkdtempSync(join(tmpdir(), "bl-maps-"));
  const oldPath = join(dir, "old.prisma");
  const newPath = join(dir, "new.prisma");
  writeFileSync(oldPath, schema);
  writeFileSync(newPath, renameRelations(stripMaps(schema, maps), renames));
  const before = ddl(oldPath);
  const after = ddl(newPath);
  const skeleton = (s: string) => s.replace(TOKEN, "#");
  if (skeleton(before) !== skeleton(after)) {
    throw new Error("the DDL with and without maps differs beyond names");
  }
  const a = [...before.matchAll(TOKEN)].map((m) => m[0]);
  const b = [...after.matchAll(TOKEN)].map((m) => m[0]);
  const spellings = new Map<string, Set<string>>();
  a.forEach((tok, i) => {
    if (!spellings.has(tok)) spellings.set(tok, new Set());
    spellings.get(tok)!.add(b[i]);
  });

  const ident: Record<string, string> = {};
  const values: Record<string, string> = {};
  for (const [old, news] of spellings) {
    if (news.size !== 1) continue;
    const [next] = news;
    if (next === old) continue;
    (old.startsWith('"') ? ident : values)[old] = next;
  }

  // An ambiguous token is resolved by the table (column) or enum type (value) around it.
  const ambiguous: Record<string, Record<string, string>> = {};
  const ambiguousTokens = new Set(
    [...spellings].filter(([, n]) => n.size > 1).map(([o]) => o),
  );
  const blocks =
    /CREATE TABLE "([^"]+)" \(([\s\S]*?)\n\);|CREATE TYPE "([^"]+)" AS ENUM \(([^)]*)\);/g;
  const blocksAfter = [...after.matchAll(blocks)];
  [...before.matchAll(blocks)].forEach((m, i) => {
    const owner = `"${m[1] ?? m[3]}"`;
    const body = m[2] ?? m[4];
    const bodyAfter = blocksAfter[i][2] ?? blocksAfter[i][4];
    const ta = [...body.matchAll(TOKEN)].map((x) => x[0]);
    const tb = [...bodyAfter.matchAll(TOKEN)].map((x) => x[0]);
    ta.forEach((tok, j) => {
      if (ambiguousTokens.has(tok)) (ambiguous[owner] ??= {})[tok] = tb[j];
    });
  });

  const tables: Record<string, string> = {};
  for (const m of maps.filter((x) => x.kind === "table")) {
    tables[m.db] = m.prisma;
  }

  return {
    // The last commit that changed the schema, so a rerun on the same tip writes the same file.
    generatedFrom: execFileSync(
      "git",
      ["log", "-1", "--format=%h", "--", "prisma/schema.prisma"],
      { encoding: "utf8" },
    ).trim(),
    maps,
    kept,
    ident,
    values,
    ambiguous,
    tables,
  };
}

// ---------------------------------------------------------------- SQL text

const TAG = /(\$queryRaw|\$executeRaw|\bsql|Prisma\.sql|queryRawTyped)$/;
const CALL =
  /(\$queryRawUnsafe|\$executeRawUnsafe|Prisma\.raw|\.query|\.unsafe)$/;
// Upper-case keywords only (UI copy says "Select"), or an alias-qualified quoted column (`a."col"`).
const SQLISH =
  /\b(SELECT\s|INSERT\s+INTO|UPDATE\s+("|[a-z_]+\s+SET\s)|DELETE\s+FROM|ALTER\s+TABLE|CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|FUNCTION|UNIQUE\s+INDEX|INDEX|TABLE|VIEW)|information_schema|pg_catalog|pg_constraint|pg_trigger|pg_indexes|pg_class|::regclass|FROM\s+"|JOIN\s+"|::"\w+"|\b[a-z]{1,3}\."\w+")/;
const CATALOG =
  /(table_name|column_name|attname|relname|conname|typname|tablename|indexname|tgname|to_regclass|regclass|enum_range|udt_name)\W*$/i;
const BARE_TABLE_LEAD =
  /\b(FROM|JOIN|UPDATE|INTO|TABLE|ON|REFERENCES|EXISTS|public\.)\s*$/i;

class Rewriter {
  readonly flags: Flag[] = [];
  changes = 0;
  constructor(
    private readonly inv: Inventory,
    private readonly keep: Keep[],
  ) {}

  private kept(file: string, token: string): boolean {
    return this.keep.some((k) => k.file === file && k.token === token);
  }

  /** One new spelling when the statement names exactly the owners that agree on it. */
  private resolve(tok: string, named: Set<string>): string | null {
    // An owner counts under its old or its new name, so a second run resolves the same way.
    const owners = Object.entries(this.inv.ambiguous).filter(
      ([owner, m]) =>
        tok in m &&
        (named.has(owner) || named.has(this.inv.ident[owner] ?? owner)),
    );
    const spellings = new Set(owners.map(([, m]) => m[tok]));
    return spellings.size === 1 ? [...spellings][0] : null;
  }

  rewrite(text: string, file: string, lineAt: (offset: number) => number) {
    let out = "";
    let offset = 0;
    for (const stmt of splitStatements(text)) {
      out += this.rewriteStatement(stmt, file, lineAt, offset);
      offset += stmt.length;
    }
    return out;
  }

  private rewriteStatement(
    stmt: string,
    file: string,
    lineAt: (offset: number) => number,
    base: number,
  ): string {
    const named = new Set(
      [...stmt.matchAll(/\\?"([^"\\\n]+)\\?"/g)].map((m) => `"${m[1]}"`),
    );
    const rewritten = stmt
      .replace(
        /(\\?)"([^"\\\n]+)(\\?)"|'([^'\n]*)'/g,
        (
          tok,
          open: string | undefined,
          dq: string | undefined,
          close: string | undefined,
          sq: string | undefined,
          offset: number,
        ) => {
          const before = stmt.slice(Math.max(0, offset - 60), offset);
          const line = lineAt(base + offset);
          if (dq !== undefined) {
            const quoted = `"${dq}"`;
            const wrap = (q: string) =>
              `${open ?? ""}"${q.slice(1, -1)}${close ?? ""}"`;
            const next = this.inv.ident[quoted];
            if (next) return this.count(wrap(next));
            if (!Object.values(this.inv.ambiguous).some((m) => quoted in m))
              return tok;
            const resolved = this.resolve(quoted, named);
            if (resolved !== null)
              return resolved === quoted ? tok : this.count(wrap(resolved));
            if (!this.kept(file, quoted)) {
              this.flags.push({
                file,
                line,
                rule: "ambiguous identifier",
                text: quoted,
              });
            }
            return tok;
          }
          const quoted = `'${sq}'`;
          if (sq !== undefined && sq.includes('"')) {
            // A quoted relation inside a string, as in to_regclass('public."x"').
            const inner = sq.replace(
              /(\\?)"([^"\\]+)(\\?)"/g,
              (q: string, a: string, name: string, b: string) => {
                const next = this.inv.ident[`"${name}"`];
                return next ? this.count(`${a}"${next.slice(1, -1)}${b}"`) : q;
              },
            );
            if (inner !== sq) return `'${inner}'`;
          }
          const value = this.inv.values[quoted];
          if (value) return this.count(value);
          if (Object.values(this.inv.ambiguous).some((m) => quoted in m)) {
            const resolved = this.resolve(quoted, named);
            if (resolved !== null)
              return resolved === quoted ? tok : this.count(resolved);
            if (!this.kept(file, quoted)) {
              this.flags.push({
                file,
                line,
                rule: "ambiguous value",
                text: quoted,
              });
            }
            return tok;
          }
          // A relation or column named in a catalog query keeps its catalog spelling.
          const asIdent = this.inv.ident[`"${sq}"`];
          if (!asIdent) return tok;
          if (CATALOG.test(before)) {
            const bare = asIdent.slice(1, -1);
            const after = stmt.slice(
              offset + tok.length,
              offset + tok.length + 12,
            );
            const regclass =
              /^::regclass/.test(after) || /to_regclass\W*$/i.test(before);
            return this.count(
              regclass && bare !== bare.toLowerCase()
                ? `'${asIdent}'`
                : `'${bare}'`,
            );
          }
          if (!this.kept(file, quoted)) {
            this.flags.push({
              file,
              line,
              rule: "quoted name outside a catalog query",
              text: quoted,
            });
          }
          return tok;
        },
      )
      .replace(
        /(?<!["'\w.])([a-z_]+)(?=(\.["A-Za-z_])|(?![\w"'.(]))/g,
        (
          word: string,
          _w: string,
          qualifier: string | undefined,
          offset: number,
        ) => {
          const next = this.inv.tables[word];
          if (!next) return word;
          const before = stmt.slice(Math.max(0, offset - 20), offset);
          // A table after a keyword, or a table qualifying a column (`t."col"`).
          return BARE_TABLE_LEAD.test(before) || qualifier
            ? this.count(`"${next}"`)
            : word;
        },
      );
    return this.qualified(rewritten, stmt, file, lineAt, base);
  }

  /**
   * An unquoted column behind an alias (`p.amount`) takes the new column of the
   * alias's table; an alias the statement does not declare is flagged.
   */
  private qualified(
    stmt: string,
    original: string,
    file: string,
    lineAt: (offset: number) => number,
    base: number,
  ): string {
    const columns = new Set(
      Object.keys(this.inv.ident)
        .concat(
          Object.values(this.inv.ambiguous).flatMap((m) => Object.keys(m)),
        )
        .map((t) => t.slice(1, -1))
        .filter((c) => /^[a-z_]+$/.test(c) && !(c in this.inv.tables)),
    );
    const aliases = new Map<string, string>();
    for (const m of original.matchAll(/"(\w+)"\s+(?:AS\s+)?([a-z_]\w*)\b/gi)) {
      if (
        !/^(ON|WHERE|SET|USING|AND|OR|JOIN|LEFT|INNER|GROUP|ORDER|FOR|AS|IS|IN|WITH|NOT|LIMIT|RETURNING|DO|THEN)$/i.test(
          m[2],
        )
      ) {
        aliases.set(m[2], `"${m[1]}"`);
      }
    }
    return stmt.replace(
      /(?<![\w."])([a-z_]\w*)\.([a-z_]+)(?![\w"(])/g,
      (whole: string, alias: string, column: string, offset: number) => {
        if (!columns.has(column)) return whole;
        const table = aliases.get(alias);
        const quoted = `"${column}"`;
        const owners = table ? [table, this.inv.ident[table] ?? table] : [];
        const ambiguous = Object.entries(this.inv.ambiguous).find(
          ([owner, m]) => owners.includes(owner) && quoted in m,
        );
        const unambiguous = this.inv.ident[quoted];
        const next = ambiguous ? ambiguous[1][quoted] : unambiguous;
        if (table && next)
          return next === quoted ? whole : this.count(`${alias}.${next}`);
        this.flags.push({
          file,
          line: lineAt(base + offset),
          rule: "unquoted column behind an undeclared alias",
          text: whole,
        });
        return whole;
      },
    );
  }

  /** Old names still present in SQL text outside `--` comments, for --check. */
  leftovers(sql: string, file: string, lineAt: (offset: number) => number) {
    const text = sql.replace(/--[^\n]*/g, (c) => " ".repeat(c.length));
    const ambiguous = new Set(
      Object.values(this.inv.ambiguous).flatMap((m) => Object.keys(m)),
    );
    const names = [
      ...Object.keys(this.inv.ident).filter((t) => !ambiguous.has(t)),
      ...Object.keys(this.inv.values).filter((t) => !ambiguous.has(t)),
    ].map((t) => t.slice(1, -1));
    for (const name of names) {
      const re = new RegExp(
        `(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`,
        "g",
      );
      for (const m of text.matchAll(re)) {
        if (this.kept(file, name)) continue;
        this.flags.push({
          file,
          line: lineAt(m.index ?? 0),
          rule: "leftover old name",
          text: name,
        });
      }
    }
  }

  private count(s: string): string {
    this.changes += 1;
    return s;
  }
}

/** Statements end at a top-level `;`; dollar-quoted bodies stay inside their statement. */
function splitStatements(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let dollar: string | null = null;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "$") {
      const tag = text.slice(i).match(/^\$\w*\$/);
      if (tag) {
        if (dollar === null) dollar = tag[0];
        else if (dollar === tag[0]) dollar = null;
        i += tag[0].length - 1;
        continue;
      }
    }
    if (text[i] === ";" && dollar === null) {
      parts.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// ---------------------------------------------------------------- files

type Range = { start: number; end: number };

/** Column keys renamed in DB-tier fixtures, printed for a human to confirm. */
const reviews: string[] = [];

function sqlRanges(
  file: string,
  text: string,
  overrides: Overrides,
  inv: Inventory,
): { sql: Range[]; tableData: Range[] } {
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const allSql = overrides.sqlFiles.includes(file);
  const readsSidecars = /prisma\/sql/.test(text);
  const tableData = overrides.tableDataDirs.some((d) => file.startsWith(d));
  const rowsForRelaxedInsert = /relaxed-insert-harness/.test(text);
  const sql: Range[] = [];
  const data: Range[] = [];
  // A fixture may match a derived index by its leading part (`"invitations_organizationId_"`).
  const derivedPrefix = (value: string) =>
    /^[A-Za-z]\w*_$/.test(value) &&
    Object.keys(inv.ident).some(
      (k) => k.startsWith(`"${value}`) && /_(pkey|key|idx|fkey)"$/.test(k),
    );
  // A type literal is a table only when it carries a renamed word; `"sessions"` there is a key.
  const renamedTables = new Set(
    inv.maps
      .filter((m) => m.kind === "table" && m.cls === "rename")
      .map((m) => m.db),
  );
  const literalRanges = (n: ts.Node): Range[] => {
    if (ts.isTemplateExpression(n)) {
      return [n.head, ...n.templateSpans.map((s) => s.literal)].map((p) => ({
        start: p.getStart(sf),
        end: p.getEnd(),
      }));
    }
    if (ts.isRegularExpressionLiteral(n)) {
      return [{ start: n.getStart(sf), end: n.getEnd() }];
    }
    return [{ start: n.getStart(sf) + 1, end: n.getEnd() - 1 }];
  };
  const visit = (n: ts.Node, inSql: boolean) => {
    let ctx = inSql;
    if (ts.isTaggedTemplateExpression(n) && TAG.test(n.tag.getText(sf))) {
      sql.push(...literalRanges(n.template));
      if (ts.isTemplateExpression(n.template)) {
        n.template.templateSpans.forEach((s) => visit(s.expression, false));
      }
      return;
    }
    if (ts.isCallExpression(n) && CALL.test(n.expression.getText(sf)))
      ctx = true;
    const literal =
      ts.isStringLiteral(n) ||
      ts.isNoSubstitutionTemplateLiteral(n) ||
      ts.isTemplateExpression(n) ||
      ts.isRegularExpressionLiteral(n);
    if (literal) {
      const body = n.getText(sf);
      const value = body.slice(1, -1);
      if (
        ctx ||
        allSql ||
        SQLISH.test(body) ||
        (readsSidecars &&
          /"\w+"/.test(ts.isRegularExpressionLiteral(n) ? body : value))
      ) {
        sql.push(...literalRanges(n));
      } else if (
        (overrides.relationListFiles.includes(file) &&
          /\brelation:/.test(value)) ||
        (tableData &&
          (ts.isLiteralTypeNode(n.parent)
            ? renamedTables.has(value)
            : inv.tables[value] ||
              (/_(pkey|key|idx|fkey)$/.test(value) &&
                inv.ident[`"${value}"`]) ||
              derivedPrefix(value)))
      ) {
        data.push({ start: n.getStart(sf), end: n.getEnd() });
      }
      if (ts.isTemplateExpression(n)) {
        n.templateSpans.forEach((s) => visit(s.expression, false));
      }
      return;
    }
    // A fixture keyed by table (`{ ConsultantPayout: [...] }`) names the table in its key, and a
    // row built for relaxedInsert (`{ totalEarned: -1 }`) names its columns. Elsewhere a key is
    // a route parameter or a payload, which keeps its name.
    if (
      tableData &&
      (ts.isIdentifier(n) || ts.isStringLiteral(n)) &&
      ts.isPropertyAssignment(n.parent) &&
      n.parent.name === n &&
      (renamedTables.has(n.text) ||
        (rowsForRelaxedInsert &&
          /[A-Z]/.test(n.text) &&
          inv.ident[`"${n.text}"`]))
    ) {
      if (!renamedTables.has(n.text)) {
        reviews.push(
          `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${n.text}`,
        );
      }
      data.push({ start: n.getStart(sf), end: n.getEnd() });
      return;
    }
    ts.forEachChild(n, (c) => visit(c, ctx));
  };
  visit(sf, false);
  return { sql, tableData: data };
}

function lineOf(text: string) {
  const starts = [0];
  for (let i = 0; i < text.length; i++)
    if (text[i] === "\n") starts.push(i + 1);
  return (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function trackedFiles(): string[] {
  return execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .filter((f) => !f.startsWith("scripts/dev/baseline-map-removal/"));
}

function rewriteFile(
  file: string,
  inv: Inventory,
  overrides: Overrides,
  rw: Rewriter,
): string | null {
  const text = readFileSync(join(ROOT, file), "utf8");
  const at = lineOf(text);
  if (file.startsWith("prisma/sql/") && file.endsWith(".sql")) {
    const out = rw.rewrite(text, file, at);
    rw.leftovers(out, file, lineOf(out));
    return out === text ? null : out;
  }
  if (!/\.(ts|tsx|js|mjs|cjs)$/.test(file)) return null;
  const names = Object.keys(inv.ident)
    .concat(Object.keys(inv.values))
    .concat(Object.values(inv.ambiguous).flatMap((m) => Object.keys(m)))
    .map((t) => t.slice(1, -1))
    .concat(Object.keys(inv.tables));
  if (!names.some((n) => text.includes(n))) return null;
  const { sql, tableData } = sqlRanges(file, text, overrides, inv);
  const edits: { start: number; end: number; text: string }[] = [];
  for (const r of sql) {
    const seg = text.slice(r.start, r.end);
    const out = rw.rewrite(seg, file, (o) => at(r.start + o));
    rw.leftovers(out, file, (o) => at(r.start + o));
    if (out !== seg) edits.push({ ...r, text: out });
  }
  for (const r of tableData) {
    const seg = text.slice(r.start, r.end);
    const column = (w: string) => inv.ident[`"${w}"`]?.slice(1, -1) ?? w;
    const rename = (part: string) =>
      part.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (w) => {
        if (inv.tables[w] || inv.ident[`"${w}"`])
          return inv.tables[w] ?? column(w);
        // A derived-name prefix renames its table, then each column segment.
        if (!/_$/.test(w)) return w;
        const [table, ...cols] = w.slice(0, -1).split("_");
        return (
          [inv.tables[table] ?? table, ...cols.map(column)].join("_") + "_"
        );
      });
    // A relation list renames only the words after `relation:`, up to the next label.
    const out = /\brelation:/.test(seg)
      ? seg.replace(
          /(\brelation:)([\s\S]*?)(?=\b\w+:|$)/g,
          (_m, label: string, list: string) => label + rename(list),
        )
      : rename(seg);
    if (out !== seg) {
      rw.changes += 1;
      edits.push({ ...r, text: out });
    }
  }
  if (edits.length === 0) return null;
  let out = text;
  for (const e of edits.sort((x, y) => y.start - x.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

// ---------------------------------------------------------------- main

function applyPatch(
  patch: string,
  check: boolean,
): "applied" | "already" | "fails" {
  const path = join(HERE, patch);
  const git = (args: string[]) => {
    try {
      execFileSync("git", ["apply", ...args, path], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  if (git(["--reverse", "--check"])) return "already";
  if (!git(["--check"])) return "fails";
  if (!check) git([]);
  return "applied";
}

function main() {
  const schema = readFileSync(SCHEMA, "utf8");
  const overrides = JSON.parse(readFileSync(OVERRIDES, "utf8")) as Overrides;
  const found = readMaps(schema);
  const keepClasses = new Set(overrides.keepMapClasses);
  const maps = found.filter((m) => !keepClasses.has(m.cls));
  let inv: Inventory;
  if (maps.length > 0) {
    inv = buildInventory(
      schema,
      maps,
      found.filter((m) => keepClasses.has(m.cls)),
      overrides.relationRenames,
    );
    if (mode !== "check") {
      writeFileSync(INVENTORY, JSON.stringify(inv, null, 2) + "\n");
    }
  } else if (existsSync(INVENTORY)) {
    inv = JSON.parse(readFileSync(INVENTORY, "utf8")) as Inventory;
  } else {
    throw new Error(
      "the schema has no maps to remove and there is no inventory.json",
    );
  }
  const byClass = (list: MapEntry[]) =>
    Object.entries(
      list.reduce<Record<string, number>>((acc, m) => {
        const key = `${m.cls}/${m.kind}`;
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, {}),
    )
      .map(([k, n]) => `${k} ${n}`)
      .join(", ");
  console.log(`inventory from ${inv.generatedFrom}`);
  console.log(`  remove ${inv.maps.length}: ${byClass(inv.maps)}`);
  console.log(`  keep   ${inv.kept.length}: ${byClass(inv.kept)}`);
  console.log(
    `  ${Object.keys(inv.ident).length} identifiers, ${Object.keys(inv.values).length} values, ` +
      `${Object.keys(inv.ambiguous).length} owners of ambiguous tokens`,
  );
  if (mode === "inventory") return;

  const rw = new Rewriter(inv, overrides.keep);
  const touched: string[] = [];
  // Edits fix text the rules cannot resolve, so they run before the rewrite reads it.
  const problems: string[] = [];
  for (const e of overrides.edits) {
    if (e.to.includes(e.from))
      throw new Error(`edit not idempotent in ${e.file}`);
    const path = join(ROOT, e.file);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (!text.includes(e.from)) {
      if (!text.includes(e.to))
        problems.push(`edit matches nothing in ${e.file}: ${e.why}`);
      continue;
    }
    touched.push(e.file);
    rw.changes += 1;
    if (mode === "apply") writeFileSync(path, text.split(e.from).join(e.to));
  }
  for (const file of trackedFiles()) {
    if (!existsSync(join(ROOT, file)) || overrides.skipFiles.includes(file))
      continue;
    const out = rewriteFile(file, inv, overrides, rw);
    if (out === null) continue;
    if (!touched.includes(file)) touched.push(file);
    if (mode === "apply") writeFileSync(join(ROOT, file), out);
  }
  if (maps.length > 0) {
    touched.push("prisma/schema.prisma");
    if (mode === "apply") {
      writeFileSync(
        SCHEMA,
        renameRelations(stripMaps(schema, maps), overrides.relationRenames),
      );
    }
  }
  // Patches are written against the rewritten tree, so --check reports them only after an apply.
  for (const patch of mode === "apply" ? overrides.patches : []) {
    const result = applyPatch(patch, false);
    if (result === "fails") problems.push(`patch does not apply: ${patch}`);
    if (result === "applied") console.log(`patched ${patch}`);
  }

  // A renamed identifier changes line lengths, so the touched code is formatted the repo's way.
  const code = touched.filter((f) => /\.(ts|tsx|js|mjs|cjs)$/.test(f));
  if (mode === "apply" && code.length > 0) {
    execFileSync(
      join(ROOT, "node_modules/.bin/prettier"),
      ["--write", ...code],
      {
        stdio: "ignore",
      },
    );
  }

  console.log(
    `${mode === "check" ? "would change" : "changed"} ${touched.length} files, ${rw.changes} rewrites`,
  );
  for (const f of touched.sort()) console.log(`  ${f}`);
  for (const f of rw.flags)
    console.log(`FLAG ${f.file}:${f.line} ${f.rule} ${f.text}`);
  for (const p of problems) console.log(`PROBLEM ${p}`);
  for (const r of reviews) console.log(`REVIEW fixture column key ${r}`);
  if (
    problems.length > 0 ||
    (mode === "check" && (touched.length > 0 || rw.flags.length > 0))
  ) {
    process.exitCode = 1;
  }
}

main();

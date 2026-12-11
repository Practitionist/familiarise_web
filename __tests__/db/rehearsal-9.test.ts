/**
 * @jest-environment node
 */

/** Rehearsal 9: the refusal guard, the hand edits, the verdict and the checks' verdicts over canned catalog rows. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DENIED_PROJECT_REFS,
  loadAllowlist,
  parseSupabaseTarget,
  renderReport,
  verdict,
  type RehearsalReport,
} from "@/scripts/db/rehearsal-9-supabase";
import {
  exclusionCatalogCheck,
  extensionsCheck,
  rolesCheck,
  rowSecurityCheck,
  searchPathCheck,
  timezoneChecks,
  type Queryable,
} from "@/scripts/db/rehearsal-9-checks";
import {
  deployedHistory,
  historyMigrations,
  withHandEdits,
  writeHistory,
} from "@/scripts/db/cutover-history";

const REF = "abcdefghijklmnopqrst";
const SHARED = DENIED_PROJECT_REFS[0];
const env = (over: Record<string, string | undefined> = {}) => ({
  REHEARSAL_SUPABASE_URL: `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`,
  REHEARSAL_SUPABASE_POOLER_URL: `postgresql://postgres.${REF}:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`,
  REHEARSAL_SUPABASE_PROJECT_REF: REF,
  ...over,
});

describe("the refusal guard", () => {
  it("accepts a named throwaway project and reads its ref from both URLs", () => {
    const target = parseSupabaseTarget(env());
    expect(target.ref).toBe(REF);
    expect(target.directKind).toBe("direct");
    expect(target.pooler.port).toBe(6543);
  });

  it("accepts the session pooler where the network has no IPv6", () => {
    const target = parseSupabaseTarget(
      env({
        REHEARSAL_SUPABASE_URL: `postgresql://postgres.${REF}:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`,
      }),
    );
    expect(target.directKind).toBe("session pooler");
  });

  it("refuses the shared project wherever its ref appears", () => {
    expect(SHARED).toBe("pzmbxqdgibfkhjwzeprf");
    const asDirect = `postgresql://postgres:pw@db.${SHARED}.supabase.co:5432/postgres`;
    const asPoolerUser = `postgresql://postgres.${SHARED}:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`;
    expect(() =>
      parseSupabaseTarget(
        env({
          REHEARSAL_SUPABASE_URL: asDirect,
          REHEARSAL_SUPABASE_PROJECT_REF: SHARED,
        }),
      ),
    ).toThrow(/shared project/);
    expect(() =>
      parseSupabaseTarget(env({ REHEARSAL_SUPABASE_POOLER_URL: asPoolerUser })),
    ).toThrow(/shared project/);
    // Hidden in a password, a query string, an encoded form or capitals.
    for (const hidden of [
      `postgresql://postgres:${SHARED}@db.${REF}.supabase.co:5432/postgres`,
      `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres?application_name=${SHARED}`,
      `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres?x=${SHARED.replace("pz", "%70z")}`,
      `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres?x=${SHARED.toUpperCase()}`,
    ])
      expect(() =>
        parseSupabaseTarget(env({ REHEARSAL_SUPABASE_URL: hidden })),
      ).toThrow(/shared project/);
    expect(() =>
      parseSupabaseTarget(env({ REHEARSAL_SUPABASE_PROJECT_REF: SHARED })),
    ).toThrow(/shared project/);
  });

  it("refuses a host that is not Supabase, a local one, and a missing variable", () => {
    for (const url of [
      "postgresql://postgres:pw@localhost:5432/postgres",
      "postgresql://postgres:pw@db.example.com:5432/postgres",
      `postgresql://postgres:pw@db.${REF}.supabase.co.evil.example:5432/postgres`,
    ])
      expect(() =>
        parseSupabaseTarget(env({ REHEARSAL_SUPABASE_URL: url })),
      ).toThrow(/not a Supabase host/);
    expect(() =>
      parseSupabaseTarget(env({ REHEARSAL_SUPABASE_POOLER_URL: undefined })),
    ).toThrow(/REHEARSAL_SUPABASE_POOLER_URL is unset/);
    expect(() =>
      parseSupabaseTarget(env({ REHEARSAL_SUPABASE_PROJECT_REF: undefined })),
    ).toThrow(/REHEARSAL_SUPABASE_PROJECT_REF is unset/);
  });

  it("refuses the wrong port, mixed projects and an unconfirmed ref", () => {
    expect(() =>
      parseSupabaseTarget(
        env({
          REHEARSAL_SUPABASE_POOLER_URL: `postgresql://postgres.${REF}:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`,
        }),
      ),
    ).toThrow(/port 6543/);
    expect(() =>
      parseSupabaseTarget(
        env({
          REHEARSAL_SUPABASE_URL: `postgresql://postgres:pw@db.${REF}.supabase.co:6543/postgres`,
        }),
      ),
    ).toThrow(/port 5432/);
    expect(() =>
      parseSupabaseTarget(
        env({
          REHEARSAL_SUPABASE_POOLER_URL: `postgresql://postgres.zzzzzzzzzzzzzzzzzzzz:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`,
        }),
      ),
    ).toThrow(/different projects/);
    expect(() =>
      parseSupabaseTarget(
        env({ REHEARSAL_SUPABASE_PROJECT_REF: "zzzzzzzzzzzzzzzzzzzz" }),
      ),
    ).toThrow(/does not match/);
  });
});

describe("the hand edits", () => {
  const rendered = [
    {
      folder: "0_baseline_01_data_api_lockdown",
      sql: "BEGIN;\nSELECT 1;\nCOMMIT;\n",
    },
    {
      folder: "0_baseline_02_extensions",
      sql: "BEGIN;\nCREATE EXTENSION IF NOT EXISTS btree_gist;\nCOMMIT;\n",
    },
  ];

  it("moves btree_gist to extensions, leaving the input alone", () => {
    const { migrations, applied } = withHandEdits(rendered);
    expect(migrations[1].sql).toContain(
      "CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;",
    );
    expect(migrations[1].sql).toContain(
      "CREATE SCHEMA IF NOT EXISTS extensions;",
    );
    expect(migrations[0].sql).toBe(rendered[0].sql);
    expect(applied).toHaveLength(1);
    expect(rendered[1].sql).not.toContain("extensions");
  });

  it("fails when an edit matches nothing, so the plan cannot drift past it", () => {
    expect(() =>
      withHandEdits([rendered[0], { ...rendered[1], sql: "BEGIN;COMMIT;" }]),
    ).toThrow(/matched nothing/);
    expect(() => withHandEdits([rendered[0]])).toThrow(/is not rendered/);
  });

  it("applies to the real history, which ends with row-level security on every created table", () => {
    const { migrations, applied } = historyMigrations(
      'CREATE TABLE "T" ();\nCREATE TABLE "_AToB" ();\n',
    );
    expect(migrations[0].folder).toBe("0_baseline");
    expect(migrations).toHaveLength(14);
    expect(applied).toHaveLength(1);
    expect(migrations.at(-1)).toMatchObject({
      folder: "0_baseline_13_row_level_security",
      sql: [
        "-- Row-level security with no policy on every table.",
        "BEGIN;",
        "SET LOCAL lock_timeout = '3s';",
        'ALTER TABLE "T" ENABLE ROW LEVEL SECURITY;',
        'ALTER TABLE "_AToB" ENABLE ROW LEVEL SECURITY;',
        'ALTER TABLE IF EXISTS "_prisma_migrations" ENABLE ROW LEVEL SECURITY;',
        "COMMIT;",
        "",
      ].join("\n"),
    });
  });
});

describe("the history a deploy applies", () => {
  it("is the committed files once a later migration freezes the baseline", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fw-history-"));
    try {
      writeHistory(historyMigrations('CREATE TABLE "T" ();').migrations, dir);
      const grown = 'CREATE TABLE "T" ();\nCREATE TABLE "Later" ();';
      expect(deployedHistory(grown, dir).drift).toContain(
        "0_baseline/migration.sql is missing or out of date",
      );

      const later = path.join(dir, "20270101000000_later");
      fs.mkdirSync(later);
      fs.writeFileSync(path.join(later, "migration.sql"), "SELECT 1;");
      const { migrations, drift } = deployedHistory(grown, dir);
      expect(drift).toEqual([]);
      expect(migrations).toHaveLength(15);
      expect(migrations.at(-1)).toEqual({
        folder: "20270101000000_later",
        sql: "SELECT 1;",
      });
      expect(migrations[0].sql).not.toContain("Later");
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});

describe("the report", () => {
  const base: RehearsalReport = {
    ref: REF,
    directKind: "direct",
    date: "2026-12-09T00:00:00.000Z",
    build: [{ folder: "0_baseline", ms: 1200 }],
    oldWayMs: 900,
    handEdits: ["a: b"],
    checks: [{ name: "roles", status: "pass", detail: "all four" }],
    counts: { relations: 192 },
    diff: { unexpected: [], allowed: [], stale: [] },
  };

  it("passes only when every check and the diff are clean", () => {
    expect(verdict(base)).toBe("PASS");
    expect(
      verdict({
        ...base,
        checks: [{ name: "x", status: "fail", detail: "d" }],
      }),
    ).toBe("FAIL");
    expect(
      verdict({ ...base, diff: { unexpected: ["l"], allowed: [], stale: [] } }),
    ).toBe("FAIL");
    expect(verdict({ ...base, buildError: "boom" })).toBe("FAIL");
    expect(verdict({ ...base, diff: undefined })).toBe("FAIL");
    expect(
      verdict({
        ...base,
        checks: [{ name: "x", status: "info", detail: "d" }],
      }),
    ).toBe("PASS");
  });

  it("names the project and never a password or URL", () => {
    const md = renderReport(base);
    expect(md).toContain(REF);
    expect(md).toContain("# Rehearsal 9: PASS");
    expect(md).not.toMatch(/postgres(ql)?:\/\//);
    expect(md).toContain("| roles | PASS | all four |");
  });
});

describe("the allowlist", () => {
  it("is valid and names the two intended differences", () => {
    const entries = loadAllowlist().map((e) => `${e.category}/${e.side}`);
    expect(entries).toEqual([
      "extensions/history-only",
      "extensions/push-only",
    ]);
  });
});

/** A connection answering each query by the first marker its SQL contains. */
const canned = (answers: [string, Record<string, unknown>[]][]): Queryable => ({
  query: async (sql) => ({
    rows: answers.find(([marker]) => sql.includes(marker))?.[1] ?? [],
  }),
});

describe("the checks' verdicts over catalog rows", () => {
  it("fails a missing Data API role, because the lockdown would skip silently", async () => {
    const db = canned([
      [
        "FROM pg_roles",
        [
          { rolname: "postgres" },
          { rolname: "anon" },
          { rolname: "service_role" },
        ],
      ],
    ]);
    const check = await rolesCheck(db);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("authenticated");
  });

  it("fails btree_gist left in public and passes it in extensions", async () => {
    const inPublic = canned([
      ["FROM pg_extension", [{ extname: "btree_gist", nspname: "public" }]],
    ]);
    expect((await extensionsCheck(inPublic)).status).toBe("fail");
    const moved = canned([
      ["FROM pg_extension", [{ extname: "btree_gist", nspname: "extensions" }]],
    ]);
    expect((await extensionsCheck(moved)).status).toBe("pass");
  });

  it("fails an exclusion whose operator class did not resolve into extensions", async () => {
    const row = (name: string, opclasses: string) => ({
      conname: name,
      def: "EXCLUDE USING gist (a WITH =)",
      indisvalid: true,
      opclasses,
    });
    const good = canned([
      [
        "contype = 'x'",
        [
          row("occurrence_no_confirmed_overlap", "gist_text_ops in extensions"),
          row(
            "program_assignment_no_active_overlap",
            "gist_text_ops in extensions",
          ),
        ],
      ],
    ]);
    expect((await exclusionCatalogCheck(good)).status).toBe("pass");
    const stale = canned([
      [
        "contype = 'x'",
        [
          row("occurrence_no_confirmed_overlap", "gist_text_ops in public"),
          row(
            "program_assignment_no_active_overlap",
            "gist_text_ops in extensions",
          ),
        ],
      ],
    ]);
    expect((await exclusionCatalogCheck(stale)).status).toBe("fail");
    expect((await exclusionCatalogCheck(canned([]))).status).toBe("fail");
  });

  it("fails a function without a pinned search_path", async () => {
    const db = canned([
      [
        "FROM pg_proc p",
        [
          { proname: "a", pinned: "search_path=public, pg_temp" },
          { proname: "b", pinned: null },
        ],
      ],
    ]);
    const check = await searchPathCheck(db);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("1 of 2 unpinned: b");
  });

  it("reads the three UTC readings, and says the owner statement is missing when it is", async () => {
    const reading = (over: Record<string, unknown>) =>
      canned([
        [
          "pg_db_role_setting",
          [
            {
              database_setting: ["timezone=UTC"],
              role_setting: null,
              session_zone: "UTC",
              search_path: '"$user", public, extensions',
              ...over,
            },
          ],
        ],
      ]);
    const ok = await timezoneChecks(reading({}));
    expect(ok.filter((c) => c.status === "fail")).toEqual([]);
    const unset = await timezoneChecks(reading({ database_setting: null }));
    expect(unset[0].status).toBe("fail");
    expect(unset[0].detail).toContain("ALTER DATABASE postgres SET timezone");
    const role = await timezoneChecks(
      reading({ role_setting: ["timezone=Asia/Kolkata"] }),
    );
    expect(role[1].status).toBe("fail");
  });
});

describe("the row-level security check", () => {
  const row = (over: Record<string, unknown>) =>
    canned([
      [
        "relrowsecurity",
        [
          {
            tables: 2,
            open_tables: [],
            forced_tables: [],
            policies: 0,
            ...over,
          },
        ],
      ],
    ]);

  it.each([
    ["off on a table", { open_tables: ["Payment"] }, /off on Payment/],
    ["forced", { forced_tables: ["Payment"] }, /forced on the owner/],
    ["opened by a policy", { policies: 1 }, /1 policies/],
    ["read on no table", { tables: 0 }, /no table/],
  ])("fails when it is %s", async (_name, over, detail) => {
    const check = await rowSecurityCheck(row(over));
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(detail);
  });

  it("passes when every table has it and no policy opens one", async () => {
    expect((await rowSecurityCheck(row({}))).status).toBe("pass");
  });
});

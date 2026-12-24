/**
 * @vitest-environment node
 */

/** The migration-history gate and the migrate-status gate, pinned to Prisma 7.10.1's real output. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  appliedHistory,
  type DdlException,
  lintHistory,
  nullsNotDistinctIndexes,
  outOfOrder,
  unexpectedDiff,
} from "@/scripts/ci/check-migrations";
import { gitBin } from "@/scripts/ci/git-bin";
import {
  buildAction,
  buildRefusal,
  contractRefusal,
  judgeStatus,
  lockFileRefusal,
  unmigratedRefusal,
} from "@/scripts/ci/migrate-gate";

const wrap = (...body: string[]) =>
  ["BEGIN;", "SET LOCAL lock_timeout = '3s';", ...body, "COMMIT;"].join("\n");
const lint = (folder: string, sql: string, exceptions: DdlException[] = []) =>
  lintHistory([{ folder, sql }], exceptions);

const PENDING = `Datasource "db": PostgreSQL database "ci", schema "public" at "localhost:55432"

2 migrations found in prisma/migrations
Following migrations have not yet been applied:
20261210000000_add_x
20261211000000_drop_y_contract

To apply migrations in development run prisma migrate dev.
To apply migrations in production run prisma migrate deploy.`;
const FAILED = `2 migrations found in prisma/migrations
Following migration have failed:
20261210000000_add_x

During development if the failed migration(s) have not been deployed to a production database you can then fix the migration(s) and run prisma migrate dev.`;

describe("migrate status gate", () => {
  it("passes a pending-only history and names what will apply", () => {
    expect(judgeStatus(1, PENDING)).toEqual({
      ok: true,
      pending: ["20261210000000_add_x", "20261211000000_drop_y_contract"],
    });
    expect(
      judgeStatus(
        1,
        "1 migration found in prisma/migrations\nFollowing migration have not yet been applied:\n0_baseline\n",
      ),
    ).toEqual({ ok: true, pending: ["0_baseline"] });
    expect(
      judgeStatus(0, "2 migrations found\n\nDatabase schema is up to date!"),
    ).toEqual({ ok: true, pending: [] });
  });

  it("stops on a failed migration, an engine error or unknown output", () => {
    expect(judgeStatus(1, FAILED).ok).toBe(false);
    expect(
      judgeStatus(1, "Error: P1001: Can't reach database server at `x:5432`"),
    ).toEqual({
      ok: false,
      reason: "P1001: Can't reach database server at `x:5432`",
    });
    expect(judgeStatus(1, "something new").ok).toBe(false);
  });

  it("applies a pending _contract folder only when the dispatch input names it", () => {
    const pending = ["20261210000000_add_x", "20261211000000_drop_y_contract"];
    expect(contractRefusal(pending, "")).toContain(
      'Start DB Migrate by hand on this branch with the migration input "20261211000000_drop_y_contract"',
    );
    expect(contractRefusal(pending, "20261211000000_drop_y")).toMatch(
      /not a _contract folder/,
    );
    expect(contractRefusal(pending, "20261212000000_drop_z_contract")).toMatch(
      /not a pending migration/,
    );
    expect(
      contractRefusal(pending, "20261211000000_drop_y_contract"),
    ).toBeNull();
    expect(contractRefusal(["20261210000000_add_x"], "")).toBeNull();
  });

  it("applies two pending _contract folders only when the input names both", () => {
    const pending = [
      "20261211000000_drop_y_contract",
      "20261212000000_drop_z_contract",
    ];
    expect(
      contractRefusal(pending, "20261211000000_drop_y_contract"),
    ).toContain(
      'the migration input "20261211000000_drop_y_contract,20261212000000_drop_z_contract"',
    );
    expect(
      contractRefusal(
        pending,
        "20261211000000_drop_y_contract, 20261212000000_drop_z_contract",
      ),
    ).toBeNull();
  });

  it("ends the pending list at Prisma's instructions even without a blank line", () => {
    expect(
      judgeStatus(
        1,
        "Following migration have not yet been applied:\n0_baseline\nTo apply migrations in production run prisma migrate deploy.",
      ),
    ).toEqual({ ok: true, pending: ["0_baseline"] });
  });

  it("refuses a build while any migration is pending, failed or unreadable", () => {
    expect(buildRefusal(judgeStatus(1, PENDING))).toMatch(
      /lacks 20261210000000_add_x, 20261211000000_drop_y_contract/,
    );
    expect(buildRefusal(judgeStatus(1, FAILED))).toMatch(/failed/);
    expect(
      buildRefusal(judgeStatus(0, "Database schema is up to date!")),
    ).toBeNull();
  });
});

describe("deploy to a database that was never migrated", () => {
  const pending = ["0_baseline"];
  it("refuses one that already holds tables, where migrate deploy stops with P3005", () => {
    expect(
      unmigratedRefusal(pending, { hasHistory: false, hasTables: true }),
    ).toMatch(/holds tables but no migration history.*P3005/);
  });

  it("passes an empty database, a migrated one and a run with nothing pending", () => {
    expect(
      unmigratedRefusal(pending, { hasHistory: false, hasTables: false }),
    ).toBeNull();
    expect(
      unmigratedRefusal(pending, { hasHistory: true, hasTables: true }),
    ).toBeNull();
    expect(
      unmigratedRefusal([], { hasHistory: false, hasTables: true }),
    ).toBeNull();
  });
});

describe("the gate runs only as its own script", () => {
  const ROOT = path.join(__dirname, "..", "..");
  // Two URLs naming different databases make the build check stop at once, before Prisma.
  const runTsx = (file: string) =>
    spawnSync(
      path.join(ROOT, "node_modules", ".bin", "tsx"),
      [file, "--build"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          CONTEXT: "production",
          DATABASE_URL: "postgresql://u@127.0.0.1:1/one",
          DIRECT_URL: "postgresql://u@127.0.0.1:1/two",
        },
      },
    );

  it("stays silent when imported from a folder whose name contains its own", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-gate-copy-"));
    const importer = path.join(dir, "importer.ts");
    fs.writeFileSync(
      importer,
      `import ${JSON.stringify(path.join(ROOT, "scripts", "ci", "migrate-gate.ts"))};\nconsole.log("imported");\n`,
    );
    try {
      const run = runTsx(importer);
      expect(run.stderr).not.toContain("Migration gate");
      expect(run.stdout).toContain("imported");
      expect(run.status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("still runs as scripts/ci/migrate-gate.ts", () => {
    const run = runTsx(path.join("scripts", "ci", "migrate-gate.ts"));
    expect(run.stderr).toContain(
      "::error title=Migration gate::DATABASE_URL and DIRECT_URL name different databases",
    );
    expect(run.status).toBe(1);
  }, 30_000);
});

describe("a checkout without migration history", () => {
  it("is refused, in build and deploy mode alike", () => {
    expect(lockFileRefusal(false)).toMatch(/no migration history/);
    expect(lockFileRefusal(false)).toMatch(/migration_lock\.toml/);
    expect(lockFileRefusal(true)).toBeNull();
  });
});

describe("build check by Netlify context", () => {
  const pending = judgeStatus(1, PENDING);
  const upToDate = judgeStatus(0, "Database schema is up to date!");

  it("refuses production and dev branch builds while a migration is pending", () => {
    expect(buildAction("production", pending).action).toBe("refuse");
    expect(buildAction("branch-deploy", pending).action).toBe("refuse");
  });

  it("warns and builds a deploy preview while a migration is pending", () => {
    const preview = buildAction("deploy-preview", pending);
    expect(preview.action).toBe("warn");
    expect(preview.message).toMatch(/20261210000000_add_x/);
  });

  it("refuses an unknown or missing context, and builds every context when up to date", () => {
    expect(buildAction(undefined, pending).action).toBe("refuse");
    expect(buildAction("dev", pending).action).toBe("refuse");
    for (const context of [
      "production",
      "branch-deploy",
      "deploy-preview",
      undefined,
    ])
      expect(buildAction(context, upToDate).action).toBe("build");
  });
});

describe("transaction shape", () => {
  it("accepts a wrapped file and a lone CONCURRENTLY statement", () => {
    expect(
      lint("20261210000000_add_x", wrap('ALTER TABLE "t" ADD COLUMN "c" int;')),
    ).toEqual([]);
    expect(
      lint("20261210000000_idx", 'CREATE INDEX CONCURRENTLY "i" ON "t" ("c");'),
    ).toEqual([]);
  });

  it("refuses unwrapped files, a missing lock timeout, leaking SETs and mixed CONCURRENTLY", () => {
    expect(lint("f", 'ALTER TABLE "t" ADD COLUMN "c" int;')).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/does not start with BEGIN/),
      ]),
    );
    expect(
      lint("f", 'BEGIN;\nALTER TABLE "t" ADD COLUMN "c" int;\nCOMMIT;'),
    ).toEqual([expect.stringMatching(/SET LOCAL lock_timeout = '3s'/)]);
    expect(lint("f", wrap("SET statement_timeout = '1s';"))).toEqual([
      expect.stringMatching(/session-level value/),
    ]);
    expect(
      lint("f", wrap("SELECT set_config('search_path', 'x', false);")),
    ).toEqual([expect.stringMatching(/session-level value/)]);
    expect(
      lint("f", wrap('CREATE INDEX CONCURRENTLY "i" ON "t" ("c");')),
    ).toEqual([expect.stringMatching(/only statement/)]);
  });

  it("never splits on a semicolon inside a function body or a literal", () => {
    const fn = `CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1; SELECT 2; $$;`;
    expect(lint("f", wrap(fn, "COMMENT ON TABLE \"t\" IS 'a; b';"))).toEqual(
      [],
    );
  });
});

describe("DDL classification", () => {
  it("refuses an unsuffixed DROP COLUMN, the case the earlier gate waved through", () => {
    expect(
      lint(
        "20261210000000_drop_email",
        wrap('ALTER TABLE "User" DROP COLUMN "email";'),
      ),
    ).toEqual([expect.stringMatching(/DROP COLUMN.*_contract/)]);
  });

  it.each([
    ["DROP TABLE", 'DROP TABLE "Referral";'],
    ["DROP TYPE", 'DROP TYPE "Status";'],
    ["DROP DEFAULT", 'ALTER TABLE "t" ALTER COLUMN "c" DROP DEFAULT;'],
    ["DROP CONSTRAINT", 'ALTER TABLE "t" DROP CONSTRAINT "t_c_check";'],
    ["DROP INDEX", 'DROP INDEX "t_c_key";'],
    ["RENAME", 'ALTER TABLE "t" RENAME COLUMN "a" TO "b";'],
    ["RENAME", "ALTER TYPE \"Status\" RENAME VALUE 'A' TO 'B';"],
    ["type change", 'ALTER TABLE "t" ALTER COLUMN "c" TYPE varchar(10);'],
    ["type change", 'ALTER TABLE "t" ALTER COLUMN "c" SET DATA TYPE int;'],
    ["SET NOT NULL", 'ALTER TABLE "t" ALTER COLUMN "c" SET NOT NULL;'],
    ["SET NOT NULL", 'ALTER DOMAIN "d" SET NOT NULL;'],
    [
      "required column without a default",
      'ALTER TABLE "t" ADD COLUMN "c" numeric(10,2) NOT NULL;',
    ],
    ["TRUNCATE", 'TRUNCATE "t";'],
    ["TRUNCATE", 'DO $$ BEGIN TRUNCATE TABLE "ledger"; END $$;'],
    [
      "required column without a default",
      'DO $$ BEGIN ALTER TABLE "t" ADD COLUMN "c" int NOT NULL; END $$;',
    ],
    [
      "required column without a default",
      'ALTER TABLE "t" ADD COLUMN "a,b" text NOT NULL;',
    ],
    [
      "dynamic SQL",
      "DO $$ BEGIN EXECUTE 'ALTER TABLE t DROP COLUMN c'; END $$;",
    ],
  ])("classifies %s as contract-only", (label, statement) => {
    expect(lint("20261210000000_change", wrap(statement))).toEqual([
      expect.stringContaining(label),
    ]);
    expect(lint("20261210000000_change_contract", wrap(statement))).toEqual([]);
  });

  it("passes expand changes and same-file replacements", () => {
    expect(
      lint(
        "20261210000000_guard",
        wrap(
          'DO $$ BEGIN ALTER TABLE "t" DROP CONSTRAINT IF EXISTS "g"; ALTER TABLE "t" ADD CONSTRAINT "g" CHECK ("a" > 0); END $$;',
        ),
      ),
    ).toEqual([]);
    const expand = wrap(
      'ALTER TABLE "t" ADD COLUMN "a" int, ADD COLUMN "b" int NOT NULL DEFAULT 0;',
      'ALTER TABLE "t" ALTER COLUMN "c" DROP NOT NULL;',
      'ALTER TABLE "t" DROP CONSTRAINT IF EXISTS "t_a_check", ADD CONSTRAINT "t_a_check" CHECK ("a" > 0);',
      'DROP TRIGGER IF EXISTS "g" ON "t";',
      'CREATE TRIGGER "g" AFTER INSERT ON "t" FOR EACH ROW EXECUTE FUNCTION f();',
      'DROP VIEW IF EXISTS "v";',
      'CREATE VIEW "v" AS SELECT 1;',
      'COMMENT ON COLUMN "t"."a" IS \'we DROP this later\';',
      "CREATE OR REPLACE FUNCTION g() RETURNS int LANGUAGE plpgsql AS $$ BEGIN DROP TABLE x; RETURN 1; END $$;",
    );
    expect(lint("20261210000000_add_a", expand)).toEqual([]);
  });

  it("counts a replacement only when real DDL re-creates the name, never a comment or a literal", () => {
    const drop = 'ALTER TABLE "t" DROP CONSTRAINT "t_a_check";';
    expect(
      lint(
        "20261210000000_drop_check",
        wrap(
          "-- ADD CONSTRAINT t_a_check comes back later",
          drop,
          "COMMENT ON TABLE \"t\" IS 'ADD CONSTRAINT t_a_check (soon)';",
        ),
      ),
    ).toEqual([expect.stringContaining("DROP CONSTRAINT t_a_check")]);
  });

  it("lets a reviewed exception through and fails a stale one", () => {
    const statement = 'ALTER TABLE "t" ALTER COLUMN "c" TYPE text';
    const exception = {
      migration: "20261210000000_widen_c",
      statement,
      reason: "varchar(40) to text is a widening with no table rewrite",
    };
    expect(
      lint("20261210000000_widen_c", wrap(`${statement};`), [exception]),
    ).toEqual([]);
    expect(
      lint("20261210000000_other", wrap("SELECT 1;"), [exception]),
    ).toEqual([
      expect.stringMatching(/stale exception.*20261210000000_widen_c/),
    ]);
  });
});

describe("DDL classification ignores words inside literals and comments", () => {
  // Verbatim from prisma/sql/support-auto-close-progress.sql.
  const INDEX_GATE = `DO $gate$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('"SupportCase_status_autoCloseLastAttemptAt_resolvedAt_id_idx"')
      AND indrelid = '"SupportCase"'::regclass
      AND indisvalid AND indisready
  ) THEN
    RAISE EXCEPTION 'Auto-close progress index is invalid; drop the invalid index concurrently outside a transaction and rerun this file';
  END IF;
END;
$gate$;`;

  it.each([
    ["the support auto-close index gate", INDEX_GATE],
    [
      "a RAISE naming rename, truncate and execute",
      "DO $$ BEGIN RAISE NOTICE 'rename or truncate first, then execute the drop'; END $$;",
    ],
    [
      "comments in a DO body",
      "DO $$ BEGIN -- drop column later\n /* TRUNCATE t; ALTER TABLE t RENAME TO u */ PERFORM 1; END $$;",
    ],
    [
      "an escaped literal and a nested dollar string",
      "DO $outer$ BEGIN RAISE NOTICE E'it\\'s a drop table'; RAISE NOTICE $m$ALTER TABLE t DROP COLUMN c$m$; END $outer$;",
    ],
  ])("passes %s outside _contract", (_label, statement) => {
    expect(lint("20261210000000_guard", wrap(statement))).toEqual([]);
  });

  it("splits around an E'' escape and a dollar tag with digits", () => {
    expect(
      lint(
        "20261210000000_guard",
        wrap("SELECT E'it\\'s;still';", "DO $v1$ BEGIN PERFORM 1; END $v1$;"),
      ),
    ).toEqual([]);
  });

  it("counts a trigger or constraint as replaced only on the same table", () => {
    expect(
      lint(
        "20261210000000_move_audit",
        wrap(
          'DROP TRIGGER IF EXISTS "audit" ON "orders";',
          'CREATE TRIGGER "audit" AFTER INSERT ON "customers" FOR EACH ROW EXECUTE FUNCTION f();',
          'ALTER TABLE "orders" DROP CONSTRAINT "c";',
          'ALTER TABLE "customers" ADD CONSTRAINT "c" CHECK (true);',
        ),
      ),
    ).toEqual([
      expect.stringContaining("DROP TRIGGER audit"),
      expect.stringContaining("DROP CONSTRAINT c"),
    ]);
  });

  it("still refuses real destructive DDL beside a literal that names it", () => {
    expect(
      lint(
        "20261210000000_drop_email",
        wrap(
          'DO $$ BEGIN\n  -- tidy up\n  ALTER TABLE "User" DROP COLUMN "email";\nEND $$;',
        ),
      ),
    ).toEqual([expect.stringMatching(/DROP COLUMN.*_contract/)]);
    expect(
      lint(
        "20261210000000_drop_email",
        wrap(
          'DO $$ BEGIN RAISE NOTICE \'dropping email\'; ALTER TABLE "User" DROP COLUMN "email"; END $$;',
        ),
      ),
    ).toEqual([expect.stringMatching(/DROP COLUMN.*_contract/)]);
    expect(
      lint(
        "20261210000000_drop_email",
        wrap(
          "COMMENT ON TABLE \"User\" IS 'keeps email';",
          'ALTER TABLE "User" DROP COLUMN "email";',
        ),
      ),
    ).toEqual([expect.stringMatching(/DROP COLUMN.*_contract/)]);
  });
});

describe("row changes, grants and disabled guards", () => {
  it.each([
    ["DELETE without WHERE", 'DELETE FROM "Payment";'],
    ["DELETE without WHERE", 'DELETE FROM ONLY "Payment" RETURNING "id";'],
    [
      "DELETE without WHERE",
      'DELETE FROM "t" USING (SELECT "id" FROM "u" WHERE "x") s;',
    ],
    [
      "DELETE without WHERE",
      'WITH gone AS (DELETE FROM "t" RETURNING "id") SELECT * FROM gone WHERE "id" > 1;',
    ],
    [
      "DELETE without WHERE",
      'WITH old AS (SELECT "id" FROM "u" WHERE "x") DELETE FROM "t";',
    ],
    [
      "DELETE without WHERE",
      'DO $$ BEGIN IF true THEN DELETE FROM "t"; END IF; END $$;',
    ],
    [
      "DELETE without WHERE",
      'DO $$ BEGIN\n  -- clear the table first\n  DELETE FROM "t";\nEND $$;',
    ],
    ["DELETE without WHERE", 'DELETE FROM "t" /* WHERE "id" = 1 */;'],
    ["UPDATE without WHERE", 'UPDATE "t" SET "c" = \'WHERE\';'],
    ["UPDATE without WHERE", 'UPDATE public."t" AS x SET "where" = 1;'],
    [
      "UPDATE without WHERE",
      'UPDATE "t" SET "c" = (SELECT "d" FROM "u" WHERE "u"."id" = "t"."id");',
    ],
    [
      "UPDATE without WHERE",
      'WITH u AS (UPDATE "t" SET "c" = 1 RETURNING "id") SELECT 1 FROM u;',
    ],
    [
      "UPDATE without WHERE",
      'DO $$ DECLARE r record; BEGIN FOR r IN UPDATE "t" SET "c" = 1 RETURNING "id" LOOP UPDATE "u" SET "c" = 1 WHERE "id" = r.id; END LOOP; END $$;',
    ],
    ["GRANT to", "GRANT ALL ON ALL TABLES IN SCHEMA public TO anon;"],
    [
      "GRANT to",
      "GRANT USAGE ON SCHEMA public TO service_role, authenticated;",
    ],
    ["GRANT to", "GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO PUBLIC;"],
    [
      "GRANT to",
      'GRANT EXECUTE ON FUNCTION f(int) TO "anon" WITH GRANT OPTION;',
    ],
    [
      "GRANT to",
      "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;",
    ],
    ["GRANT to", 'DO $$ BEGIN GRANT SELECT ON "t" TO Authenticated; END $$;'],
    ["DISABLE TRIGGER", 'ALTER TABLE "t" DISABLE TRIGGER ALL;'],
    ["DISABLE TRIGGER", 'ALTER TABLE ONLY "t" DISABLE TRIGGER "guard";'],
    [
      "DISABLE TRIGGER",
      'DO $$ BEGIN ALTER TABLE "t" DISABLE TRIGGER USER; END $$;',
    ],
    [
      "DISABLE ROW LEVEL SECURITY",
      'ALTER TABLE "t" ADD COLUMN "c" int, DISABLE ROW LEVEL SECURITY;',
    ],
    [
      "MERGE with DELETE",
      'MERGE INTO "t" USING "s" ON "t"."id" = "s"."id" WHEN NOT MATCHED BY SOURCE THEN DELETE;',
    ],
    [
      "MERGE with UPDATE",
      'MERGE INTO ONLY "t" AS x USING (SELECT 1 AS "id") s ON x."id" = s."id" WHEN MATCHED AND x."c" IS NULL THEN UPDATE SET "c" = 1;',
    ],
    [
      "MERGE with DELETE",
      'WITH s AS (SELECT 1 AS "id") MERGE INTO "t" USING s ON t.loop = s."id" WHEN MATCHED THEN DELETE;',
    ],
    [
      "MERGE with DELETE",
      'WITH gone AS (MERGE INTO "t" USING "s" ON true WHEN MATCHED THEN DELETE RETURNING "t"."id") SELECT * FROM gone;',
    ],
    [
      "MERGE with DELETE",
      'DO $$ BEGIN\n  -- tidy\n  MERGE INTO "t" USING "s" ON true WHEN MATCHED THEN DELETE;\nEND $$;',
    ],
    [
      "MERGE with UPDATE",
      'DO $$ BEGIN MERGE INTO "t" USING "s" ON true WHEN MATCHED THEN UPDATE SET "c" = 1; END $$;',
    ],
    [
      "SET session_replication_role",
      "SET LOCAL session_replication_role = replica;",
    ],
    [
      "SET session_replication_role",
      "SET LOCAL \"session_replication_role\" TO 'replica';",
    ],
    [
      "SET session_replication_role",
      "DO $$ BEGIN SET session_replication_role = replica; END $$;",
    ],
    [
      "SET session_replication_role",
      "DO $$ BEGIN SET SESSION session_replication_role = replica; END $$;",
    ],
    [
      "ENABLE REPLICA TRIGGER",
      'ALTER TABLE "t" ENABLE REPLICA TRIGGER "guard";',
    ],
    [
      "ENABLE REPLICA TRIGGER",
      'DO $$ BEGIN ALTER TABLE "t" ENABLE REPLICA TRIGGER "guard"; END $$;',
    ],
    ["ENABLE REPLICA RULE", 'ALTER TABLE "t" ENABLE REPLICA RULE "r";'],
    [
      "ENABLE REPLICA RULE",
      'DO $$ BEGIN ALTER TABLE "t" ENABLE REPLICA RULE "r"; END $$;',
    ],
  ])("refuses %s outside _contract: %s", (label, statement) => {
    expect(lint("20261210000000_change", wrap(statement))).toEqual([
      expect.stringContaining(`${label}`),
    ]);
    expect(lint("20261210000000_change_contract", wrap(statement))).toEqual([]);
  });

  it.each([
    'DELETE FROM "t" WHERE "id" = 1;',
    'UPDATE "t" SET "c" = (SELECT 1) WHERE "c" IS NULL;',
    'UPDATE "t" SET "c" = s."c" FROM (SELECT 1 AS "c") s WHERE true RETURNING "id";',
    'WITH gone AS (DELETE FROM "t" WHERE "old" RETURNING "id") SELECT * FROM gone;',
    'DO $$ BEGIN\n  -- only the orphans\n  DELETE FROM "t" WHERE "x" IS NULL;\nEND $$;',
    'INSERT INTO "t" ("id") VALUES (1) ON CONFLICT ("id") DO UPDATE SET "c" = 1;',
    'ALTER TABLE "t" ADD CONSTRAINT "f" FOREIGN KEY ("c") REFERENCES "u"("id") ON DELETE SET NULL ON UPDATE SET NULL;',
    'CREATE TRIGGER "g" BEFORE INSERT OR UPDATE OF "c" OR DELETE ON "t" FOR EACH ROW EXECUTE FUNCTION f();',
    'DO $$ BEGIN PERFORM 1 FROM "t" FOR NO KEY UPDATE; END $$;',
    "CREATE FUNCTION g() RETURNS int LANGUAGE sql AS $$ DELETE FROM t; SELECT 1 $$;",
    "GRANT SELECT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;",
    "REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE GRANT OPTION FOR SELECT ON TABLES FROM anon;",
    "COMMENT ON TABLE \"t\" IS 'DELETE FROM t; GRANT ALL ON t TO anon; DISABLE TRIGGER';",
    'ALTER TABLE "t" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "t" ENABLE TRIGGER "guard";',
    'ALTER TABLE "t" ENABLE ALWAYS TRIGGER "guard";',
    'MERGE INTO "t" USING (SELECT "id" FROM "u" FOR UPDATE) s ON "t"."id" = s."id" WHEN NOT MATCHED THEN INSERT ("id") VALUES (s."id") WHEN MATCHED THEN DO NOTHING;',
    'DO $$ BEGIN MERGE INTO "t" USING "s" ON true WHEN NOT MATCHED THEN INSERT DEFAULT VALUES; UPDATE "u" SET "c" = 1 WHERE "id" = 1; END $$;',
    "COMMENT ON TABLE \"t\" IS 'MERGE INTO t USING s WHEN MATCHED THEN DELETE';",
    'DO $$ BEGIN ALTER TABLE "t" ENABLE TRIGGER "guard"; END $$;',
    "SET LOCAL statement_timeout = '60s';",
    "COMMENT ON TABLE \"t\" IS 'SET session_replication_role; ENABLE REPLICA TRIGGER';",
  ])("passes %s", (statement) => {
    expect(lint("20261210000000_change", wrap(statement))).toEqual([]);
  });
});

describe("trigger functions", () => {
  const body = "AS $$ BEGIN RETURN NEW; END $$";
  it("refuses a trigger function that does not pin search_path", () => {
    expect(
      lint(
        "f",
        wrap(
          `CREATE OR REPLACE FUNCTION assert_x() RETURNS trigger LANGUAGE plpgsql ${body};`,
        ),
      ),
    ).toEqual([expect.stringMatching(/assert_x.*search_path/)]);
    expect(
      lint(
        "f",
        wrap(
          `CREATE OR REPLACE FUNCTION assert_x() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp ${body};`,
        ),
      ),
    ).toEqual([]);
  });
});

describe("history", () => {
  it("orders new folders after the base", () => {
    expect(
      outOfOrder(["0_baseline", "20261210000000_x"], ["20261209000000_y"]),
    ).toEqual(["20261209000000_y"]);
    expect(outOfOrder([], ["0_baseline"])).toEqual([]);
  });

  it("filters only the drops of NULLS NOT DISTINCT indexes the history keeps", () => {
    const owned = nullsNotDistinctIndexes([
      wrap(
        'CREATE UNIQUE INDEX "kept_key" ON "t" ("a", "b") NULLS NOT DISTINCT;',
        'CREATE UNIQUE INDEX "gone_key" ON "t" ("a") NULLS NOT DISTINCT;',
      ),
      wrap('DROP INDEX "gone_key";'),
      wrap(
        'CREATE UNIQUE INDEX "old_key" ON "t" ("b") NULLS NOT DISTINCT;',
        'ALTER INDEX "old_key" RENAME TO "new_key";',
      ),
    ]);
    expect([...owned]).toEqual(["kept_key", "new_key"]);
    const plan = `-- DropIndex\nDROP INDEX "kept_key";\n\n-- DropIndex\nDROP INDEX "other_key";\n`;
    expect(unexpectedDiff(plan, owned)).toEqual(['DROP INDEX "other_key"']);
    expect(unexpectedDiff("-- This is an empty migration.", owned)).toEqual([]);
  });
});

describe("an applied migration edited or deleted on disk", () => {
  let root: string;
  const git = (...args: string[]) =>
    execFileSync(
      gitBin(),
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const file = (folder: string) =>
    path.join(root, "prisma", "migrations", folder, "migration.sql");
  const write = (folder: string, sql: string) => {
    fs.mkdirSync(path.dirname(file(folder)), { recursive: true });
    fs.writeFileSync(file(folder), sql);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  let base: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fw-history-"));
    git("init", "-q");
    write("0_baseline", wrap("SELECT 1;"));
    write("20270101000000_a", wrap("SELECT 2;"));
    base = commit();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("passes a new migration added after the base", () => {
    write("20270102000000_b", wrap("SELECT 3;"));
    commit();
    expect(appliedHistory(base, { ci: true, root })).toEqual({
      inUse: true,
      errors: [],
    });
  });

  it("refuses an edit and a deleted folder", () => {
    write("0_baseline", wrap("SELECT 9;"));
    fs.rmSync(path.dirname(file("20270101000000_a")), { recursive: true });
    commit();
    expect(appliedHistory(base, { ci: true, root }).errors).toEqual([
      expect.stringMatching(/0_baseline\/migration\.sql.*was edited/),
      expect.stringMatching(/20270101000000_a\/migration\.sql.*was deleted/),
    ]);
  });

  it("refuses the whole history deleted, which is not the state before the cutover", () => {
    fs.rmSync(path.join(root, "prisma"), { recursive: true });
    commit();
    const { inUse, errors } = appliedHistory(base, { ci: true, root });
    expect(inUse).toBe(true);
    expect(errors).toHaveLength(2);
    expect(appliedHistory("HEAD", { ci: true, root })).toEqual({
      inUse: false,
      errors: [],
    });
  });

  it("refuses to run in CI without a base ref, and only there", () => {
    for (const none of [undefined, ""]) {
      expect(appliedHistory(none, { ci: true, root }).errors).toEqual([
        expect.stringMatching(/no base ref/),
      ]);
      expect(appliedHistory(none, { ci: false, root }).errors).toEqual([]);
    }
  });

  it("refuses a base that is an option or not a commit", () => {
    expect(appliedHistory("--output=x", { ci: true, root }).errors).toEqual([
      expect.stringMatching(/not a ref name/),
    ]);
    expect(appliedHistory("0".repeat(40), { ci: true, root }).errors).toEqual([
      expect.stringMatching(/not a commit/),
    ]);
  });
});

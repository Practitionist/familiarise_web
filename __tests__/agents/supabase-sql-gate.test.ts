import { describe, expect, it } from "vitest";
import {
  FAMILIARISE_DEV_PROJECT_REF,
  classifySql,
  decide,
  stripSql,
} from "../../.claude/hooks/supabase-sql-gate";
import { PRODUCTION_PROJECT_REF } from "../../prisma/seedFiles/seed-target";

const UNPARSEABLE =
  'unparseable SQL (unterminated literal or comment, or U&"…")';

const sqlInput = (
  query: unknown,
  permission_mode = "default",
  project_id: unknown = "ref",
) => ({
  hook_event_name: "PreToolUse",
  tool_name: "mcp__supabase__execute_sql",
  permission_mode,
  tool_input: { project_id, query },
});

const onDev = (query: unknown, permission_mode = "default") =>
  decide(sqlInput(query, permission_mode, FAMILIARISE_DEV_PROJECT_REF))
    .hookSpecificOutput;

describe("classifySql", () => {
  it.each([
    ['SELECT id, status FROM "Payment" WHERE id = $1'],
    ["select count(*) from pg_stat_activity"],
    ["WITH recent AS (SELECT * FROM t) SELECT * FROM recent"],
    ["EXPLAIN SELECT * FROM t"],
    ["EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM t"],
    ["SHOW statement_timeout"],
    ["SELECT pg_catalog.pg_get_constraintdef(oid) FROM pg_constraint"],
    ["(SELECT 1) UNION (SELECT 2)"],
  ])("allows the read %s", (query) => {
    expect(classifySql(query)).toEqual({ readOnly: true, statements: 1 });
  });

  it("allows a batch of reads in one call", () => {
    expect(
      classifySql(
        `SELECT 1;\nSELECT count(*) FROM "Payment";\n-- trailing note\nSELECT now();`,
      ),
    ).toEqual({ readOnly: true, statements: 3 });
  });

  it("asks when one statement of a batch writes", () => {
    expect(
      classifySql("SELECT 1; UPDATE \"Payment\" SET status = 'FAILED'"),
    ).toEqual({
      readOnly: false,
      reason: "UPDATE",
    });
  });

  it.each([
    [
      "WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone",
      "data-modifying CTE (DELETE)",
    ],
    [
      "WITH x AS (INSERT INTO t VALUES (1) RETURNING id) SELECT id FROM x",
      "data-modifying CTE (INSERT)",
    ],
    ["SELECT setval('t_id_seq', 1)", "mutating function setval()"],
    ["SELECT nextval('t_id_seq')", "mutating function nextval()"],
    [
      "SELECT pg_terminate_backend(123)",
      "mutating function pg_terminate_backend()",
    ],
    ["SELECT set_config('x', 'y', false)", "mutating function set_config()"],
    ["SELECT lo_unlink(42)", "mutating function lo_unlink()"],
    [
      "SELECT dblink_exec('conn', 'drop table t')",
      "mutating function dblink_exec()",
    ],
    [
      "SELECT net.http_post('https://x', '{}')",
      "mutating function http_post()",
    ],
    [
      "SELECT cron.schedule('j', '* * * * *', 'delete from t')",
      "schema-qualified call cron.…()",
    ],
    ["SELECT * INTO backup FROM t", "SELECT … INTO"],
    ["SELECT * FROM t FOR UPDATE", "row lock (FOR UPDATE/SHARE)"],
    ["SELECT * FROM t FOR KEY SHARE", "row lock (FOR UPDATE/SHARE)"],
    ["EXPLAIN ANALYZE DELETE FROM t", "EXPLAIN DELETE"],
    ["CREATE TABLE t (id int)", "CREATE"],
    ["ALTER TABLE t DROP COLUMN x", "ALTER"],
    ["DROP INDEX payment_unique", "DROP"],
    ["INSERT INTO t VALUES (1)", "INSERT"],
    ['DELETE FROM "Payment"', "DELETE"],
    ["TRUNCATE t", "TRUNCATE"],
    ["COPY t FROM '/tmp/x'", "COPY"],
    ["CALL do_things()", "CALL"],
    ["DO $$ BEGIN DELETE FROM t; END $$", "DO"],
    ["SET statement_timeout = 0", "SET"],
    ["LOCK TABLE t", "LOCK"],
    ["VACUUM t", "VACUUM"],
    ["BEGIN; SELECT 1; COMMIT", "BEGIN, COMMIT"],
  ])("asks for %s", (query, reason) => {
    expect(classifySql(query)).toEqual({ readOnly: false, reason });
  });

  it("ignores write keywords inside string literals, identifiers and comments", () => {
    expect(
      classifySql(
        `SELECT 'DELETE FROM t; DROP TABLE x' AS note, "update" FROM t -- INSERT INTO t\n/* UPDATE t SET a = 1 */ WHERE a = E'it\\'s; delete' AND b = $tag$ drop table t; $tag$`,
      ),
    ).toEqual({ readOnly: true, statements: 1 });
  });

  it("still sees a write hidden after a comment or a string", () => {
    expect(classifySql("SELECT '--'; DELETE FROM t")).toEqual({
      readOnly: false,
      reason: "DELETE",
    });
    expect(classifySql("/* select */ DELETE FROM t")).toEqual({
      readOnly: false,
      reason: "DELETE",
    });
  });

  it.each([
    [`SELECT "setval"('t_id_seq', 1)`, "mutating function setval()"],
    [`SELECT pg_catalog."setval"('t_id_seq', 1)`, "mutating function setval()"],
    [
      `SELECT pg_catalog."set_config"('x', 'y', false)`,
      "mutating function set_config()",
    ],
    [
      `SELECT "cron"."schedule"('j', '* * * * *', 'x')`,
      "schema-qualified call cron.…()",
    ],
    [`SELECT U&"\\0073etval"('s', 1)`, UNPARSEABLE],
    [
      "SELECT pg_catalog.now(), cron.unschedule('j')",
      "schema-qualified call cron.…()",
    ],
    [
      "SELECT pg_logical_emit_message(false, 'x', 'y')",
      "mutating function pg_logical_emit_message()",
    ],
    [
      "SELECT pg_stat_statements_reset()",
      "mutating function pg_stat_statements_reset()",
    ],
    [
      "SELECT brin_summarize_new_values('i')",
      "mutating function brin_summarize_new_values()",
    ],
    ["SELECT 1 AS a$$$; DELETE FROM t; -- $$\n", "DELETE"],
    ["SELECT $é$ '$é$; DELETE FROM t; -- '", "DELETE"],
    ["SELECT 1; -- note\rDELETE FROM t", "DELETE"],
  ])("asks for the disguised write %s", (query, reason) => {
    expect(classifySql(query)).toEqual({ readOnly: false, reason });
  });

  it.each([
    ['SELECT "id", "status" FROM "Payment" WHERE "update" IS NULL'],
    ['SELECT "a""b" FROM t'],
    ["SELECT $é$ ; delete $é$ AS note"],
    ["SELECT a$b, $1 FROM t"],
    ['SELECT pg_catalog."pg_get_constraintdef"(oid) FROM pg_constraint'],
  ])("allows the quoted or tagged read %s", (query) => {
    expect(classifySql(query)).toEqual({ readOnly: true, statements: 1 });
  });

  it.each([
    ["", "empty or missing query"],
    ["   ", "empty or missing query"],
    [undefined, "empty or missing query"],
    [42, "empty or missing query"],
    ["SELECT 'unterminated", UNPARSEABLE],
    ["SELECT 1 /* open comment", UNPARSEABLE],
    ["SELECT $q$ never closed", UNPARSEABLE],
    [";;", "no SQL statement"],
    ["}{ garbage", "unparsed statement"],
  ])("asks for garbage input %j", (query, reason) => {
    expect(classifySql(query)).toEqual({ readOnly: false, reason });
  });
});

describe("stripSql", () => {
  it("keeps statement separators outside literals only", () => {
    expect(stripSql("SELECT 'a;b'; SELECT 2")?.split(";")).toHaveLength(2);
  });
});

describe("decide", () => {
  it("allows a read-only batch without a prompt", () => {
    expect(
      decide(sqlInput("SELECT 1; SELECT 2")).hookSpecificOutput,
    ).toMatchObject({
      permissionDecision: "allow",
    });
  });

  it("asks for a write on an unknown project and names the statement", () => {
    const out = decide(sqlInput("DELETE FROM t")).hookSpecificOutput;
    expect(out.permissionDecision).toBe("ask");
    expect(out.permissionDecisionReason).toContain("DELETE");
    expect(out.permissionDecisionReason).toContain("familiarise-dev");
  });

  it("denies a write in bypassPermissions mode and says how to get approval", () => {
    const out = decide(
      sqlInput("DROP TABLE t", "bypassPermissions"),
    ).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("Shift+Tab");
  });

  it("still allows a read in bypassPermissions mode", () => {
    expect(
      decide(sqlInput("SELECT 1", "bypassPermissions")).hookSpecificOutput,
    ).toMatchObject({
      permissionDecision: "allow",
    });
  });

  it.each([[null], ["not json"], [{}], [{ tool_input: "x" }]])(
    "asks on malformed input %j",
    (input) => {
      expect(decide(input).hookSpecificOutput.permissionDecision).toBe("ask");
    },
  );
});

describe("decide by project", () => {
  it("keeps the dev ref distinct from the production ref", () => {
    expect(FAMILIARISE_DEV_PROJECT_REF).not.toBe(PRODUCTION_PROJECT_REF);
  });

  it.each([
    ["INSERT INTO t (a) VALUES (1)"],
    ["UPDATE t SET a = 2 WHERE id = 1"],
    ["DELETE FROM t WHERE id = 1"],
    ["MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE"],
    ["INSERT INTO public.\"Payment\" (id, status) VALUES (1, 'PAID')"],
    ["INSERT INTO t SELECT * FROM s ON CONFLICT DO NOTHING RETURNING id"],
    ["WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone"],
    ["SELECT 1; UPDATE t SET a = 1; DELETE FROM u"],
    ["WITH x AS (SELECT 1 AS a) INSERT INTO t SELECT a FROM x"],
    [
      "WITH x AS (INSERT INTO t VALUES (1) RETURNING id) INSERT INTO u SELECT id FROM x",
    ],
    ["WITH x AS NOT MATERIALIZED (INSERT INTO t VALUES (1)) SELECT 1"],
    [
      "WITH x AS (SELECT 1 AS a) MERGE INTO t USING x ON t.a = x.a WHEN MATCHED THEN DELETE",
    ],
    ["EXPLAIN INSERT INTO t VALUES (1)"],
    ["SELECT 1"],
  ])(
    "runs the data write or read on familiarise-dev without a prompt: %s",
    (q) => {
      expect(onDev(q).permissionDecision).toBe("allow");
      expect(onDev(q, "bypassPermissions").permissionDecision).toBe("allow");
    },
  );

  it.each([
    ["DROP TABLE t"],
    ["ALTER TABLE t ADD COLUMN b int"],
    ["CREATE INDEX i ON t (a)"],
    ["TRUNCATE t"],
    ["INSERT INTO t VALUES (1); DROP TABLE t"],
    ["INSERT INTO t SELECT setval('s', 1)"],
    ["UPDATE t SET a = nextval('s')"],
    ["INSERT INTO t SELECT cron.schedule('j', '* * * * *', 'select 1')"],
    ["SELECT * INTO backup FROM t"],
    ["WITH x AS (SELECT 1) SELECT * INTO backup FROM x"],
    ["SELECT 1 AS merge INTO public.review_gate_probe"],
    ["SELECT 1 AS insert INTO public.review_gate_probe"],
    ["SELECT 1 merge INTO public.review_gate_probe"],
    ["SELECT (1) merge INTO public.review_gate_probe"],
    ["WITH x AS (SELECT 1) SELECT (1) merge INTO public.review_gate_probe"],
    ["WITH x AS (SELECT 1) SELECT 1 AS insert INTO public.review_gate_probe"],
    ["WITH x AS (SELECT 1 AS merge INTO t2) SELECT 1"],
    ["DO $$ BEGIN DELETE FROM t; END $$"],
    ["COPY t FROM STDIN"],
    ["BEGIN"],
    ["INSERT INTO t VALUES ('unterminated"],
    [""],
  ])("still asks for %s on familiarise-dev", (q) => {
    expect(onDev(q).permissionDecision).toBe("ask");
  });

  it("denies dev DDL in bypassPermissions mode", () => {
    expect(onDev("DROP TABLE t", "bypassPermissions")).toMatchObject({
      permissionDecision: "deny",
    });
    expect(
      onDev(
        "SELECT 1 AS merge INTO public.review_gate_probe",
        "bypassPermissions",
      ),
    ).toMatchObject({ permissionDecision: "deny" });
  });

  it("asks for a data write on familiarise-prod and denies it in bypass mode", () => {
    const send = (mode: string) =>
      decide(sqlInput("UPDATE t SET a = 1", mode, PRODUCTION_PROJECT_REF))
        .hookSpecificOutput.permissionDecision;
    expect(send("default")).toBe("ask");
    expect(send("bypassPermissions")).toBe("deny");
  });

  it.each([["some-other-ref"], [""], [null], [42], [undefined]])(
    "asks for a data write when project_id is %j",
    (project_id) => {
      const out = decide(
        sqlInput("DELETE FROM t", "default", project_id),
      ).hookSpecificOutput;
      expect(out.permissionDecision).toBe("ask");
    },
  );

  it("asks for a data write when project_id is absent", () => {
    const out = decide({
      permission_mode: "default",
      tool_input: { query: "DELETE FROM t" },
    }).hookSpecificOutput;
    expect(out.permissionDecision).toBe("ask");
    expect(
      decide({
        permission_mode: "bypassPermissions",
        tool_input: { query: "DELETE FROM t" },
      }).hookSpecificOutput.permissionDecision,
    ).toBe("deny");
  });

  it("still allows a read on a project it does not know", () => {
    expect(
      decide(sqlInput("SELECT 1", "default", "other")).hookSpecificOutput
        .permissionDecision,
    ).toBe("allow");
  });
});

/**
 * @jest-environment node
 */

/** The rehearsal's catalog diff, its allowlist and its localhost-only guard. */

import fs from "node:fs";

import {
  ALLOWLIST_FILE,
  allowlistSchema,
  catalogQueries,
  diffCatalogs,
  rehearsalServer,
} from "@/scripts/db/cutover-rehearsal";

const history = {
  extensions: [
    "btree_gist in schema extensions",
    "plpgsql in schema pg_catalog",
  ],
  constraints: ['"Payment" payment_amounts_nonnegative: CHECK (amount >= 0)'],
};
const pushed = {
  extensions: ["btree_gist in schema public", "plpgsql in schema pg_catalog"],
  constraints: [],
};

it("labels every line one build has and the other lacks", () => {
  expect(diffCatalogs(history, pushed, []).unexpected).toEqual([
    '[constraints] history-only: "Payment" payment_amounts_nonnegative: CHECK (amount >= 0)',
    "[extensions] history-only: btree_gist in schema extensions",
    "[extensions] push-only: btree_gist in schema public",
  ]);
  expect(diffCatalogs(history, history, []).unexpected).toEqual([]);
});

it("lets an allowlisted difference through and reports an entry that matched nothing", () => {
  const move = {
    category: "extensions",
    side: "history-only" as const,
    entry: "btree_gist in schema extensions",
    reason: "btree_gist moves to the extensions schema at the cutover",
  };
  const stale = { ...move, entry: "pgcrypto in schema extensions" };
  const diff = diffCatalogs(history, pushed, [move, stale]);
  expect(diff.allowed).toEqual([
    "[extensions] history-only: btree_gist in schema extensions",
  ]);
  expect(diff.unexpected).toHaveLength(2);
  expect(diff.stale).toEqual([stale]);
});

it("refuses any server but localhost", () => {
  expect(
    rehearsalServer("postgresql://postgres:postgres@localhost:5432/postgres")
      .port,
  ).toBe("5432");
  expect(() =>
    rehearsalServer("postgresql://u:p@db.example.supabase.co:5432/postgres"),
  ).toThrow(/localhost/);
  expect(() => rehearsalServer(undefined)).toThrow(/unset/);
});

it("keeps a valid allowlist file", () => {
  expect(() =>
    allowlistSchema.parse(JSON.parse(fs.readFileSync(ALLOWLIST_FILE, "utf8"))),
  ).not.toThrow();
});

it("scopes a catalog read to one schema without grants, and keeps every schema and grant by default", () => {
  const everything = catalogQueries();
  expect(everything.relations).toContain("acl=' || coalesce(c.relacl::text");
  expect(everything.relations).toContain("NOT (n.nspname LIKE");
  expect(everything.default_privileges).toContain("pg_default_acl");
  const scoped = catalogQueries({
    onlySchema: "public",
    ignoreAcl: true,
    skipExtensions: ["plpgsql", "it's"],
  });
  expect(scoped.relations).toContain("n.nspname = 'public'");
  expect(scoped.relations).not.toContain("relacl");
  expect(scoped.triggers).toContain("'public'::regnamespace");
  expect(scoped.sequences).toContain("'public'::regnamespace");
  expect(scoped.default_privileges).not.toContain("pg_default_acl");
  expect(scoped.extensions).toContain("NOT IN ('plpgsql', 'it''s')");
});

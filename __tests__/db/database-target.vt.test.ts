/**
 * @vitest-environment node
 */

/** Which database a connection URL names, and the three checks that read it. */

import { describe, expect, it } from "vitest";
import {
  databaseTarget,
  differentDatabases,
  localMigrateRefusal,
  shadowRefusal,
  wrongProject,
} from "@/scripts/ci/database-target";

const A = "a".repeat(20);
const B = "b".repeat(20);
const direct = (ref: string, db = "postgres") =>
  `postgresql://postgres:p@db.${ref}.supabase.co:5432/${db}`;
const pooled = (ref: string, port = 6543, db = "postgres") =>
  `postgresql://postgres.${ref}:p@aws-0-ap-south-1.pooler.supabase.com:${port}/${db}`;
const LOCAL = "postgresql://postgres:p@localhost:5432/ci";

describe("databaseTarget", () => {
  it.each([
    ["the direct host", direct(A)],
    ["the pooler user", pooled(A)],
    ["a pooler URL with options", `${pooled(A)}?pgbouncer=true`],
  ])("reads the project from %s", (_label, url) => {
    expect(databaseTarget(url)).toMatchObject({
      project: A,
      database: "postgres",
    });
  });

  it.each([
    ["not a URL", "garbage"],
    ["no database", "postgresql://postgres:p@localhost:5432"],
    ["a host in the query", `${direct(A)}?host=db.${B}.supabase.co`],
    ["a user in the query", `${pooled(A)}?user=postgres.${B}`],
    ["a database in the query", `${LOCAL}?dbname=other`],
    [
      "a pooler user with no project",
      "postgresql://postgres:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres",
    ],
    [
      "a host and a user of different projects",
      `postgresql://postgres.${B}:p@db.${A}.supabase.co:5432/postgres`,
    ],
  ])("reads nothing from %s", (_label, url) => {
    expect(databaseTarget(url)).toBeNull();
  });

  it("gives no project to a host that is not Supabase's", () => {
    for (const url of [
      LOCAL,
      `postgresql://postgres.${A}:p@db.example.com:5432/postgres`,
      `postgresql://postgres:p@db.${A}.supabase.co.example.com:5432/postgres`,
    ])
      expect(databaseTarget(url)?.project).toBeNull();
  });
});

describe("the migration workflow's project check", () => {
  it.each([direct(A), pooled(A, 5432)])("passes %s", (url) => {
    expect(wrongProject(url, A)).toBeNull();
  });

  it.each([
    ["another project", pooled(B, 5432)],
    [
      "another project whose password holds the ref",
      `postgresql://postgres.${B}:${A}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`,
    ],
    [
      "another project with the ref in a parameter",
      `${pooled(B, 5432)}?application_name=${A}`,
    ],
    ["another database of the project", pooled(A, 5432, "template1")],
    ["a local database", LOCAL],
    ["no URL", undefined],
  ])("refuses %s", (_label, url) => {
    expect(wrongProject(url, A)).not.toBeNull();
  });

  it("refuses a missing or partial project ref, and never prints the URL", () => {
    expect(wrongProject(direct(A), undefined)).toMatch(/DATABASE_PROJECT_REF/);
    expect(wrongProject(direct(A), A.slice(1))).toMatch(/DATABASE_PROJECT_REF/);
    expect(wrongProject(direct(A), B)).not.toContain(A);
  });
});

describe("the build's check that both URLs name one database", () => {
  it.each([
    ["a pooled and a direct URL of one project", pooled(A), direct(A)],
    ["a pooled and a session URL of one project", pooled(A), pooled(A, 5432)],
    ["two local names", LOCAL, "postgresql://u:p@127.0.0.1/ci"],
  ])("passes %s", (_label, database, directUrl) => {
    expect(differentDatabases(database, directUrl)).toBeNull();
  });

  it.each([
    ["two projects", pooled(B), direct(A)],
    ["two databases of one project", pooled(A, 6543, "other"), direct(A)],
    ["a local and a Supabase database", LOCAL, direct(A)],
    ["two local ports", LOCAL, "postgresql://u:p@localhost:5433/ci"],
    ["no DATABASE_URL", undefined, direct(A)],
    ["no DIRECT_URL", pooled(A), ""],
    ["an unreadable DATABASE_URL", "garbage", direct(A)],
  ])("refuses %s", (_label, database, directUrl) => {
    expect(differentDatabases(database, directUrl)).not.toBeNull();
  });
});

describe("the shadow database check", () => {
  const shadow = "postgresql://postgres:p@localhost:5432/migrations_shadow";

  it.each([
    shadow,
    "postgresql://postgres:p@127.0.0.1:5432/migrations_shadow",
    "postgresql://postgres:p@[::1]:5432/migrations_shadow",
  ])("passes %s beside another database", (url) => {
    expect(shadowRefusal(url, [LOCAL, undefined])).toBeNull();
  });

  it.each([
    [
      "the primary by another loopback name",
      LOCAL.replace("localhost", "127.0.0.1"),
    ],
    [
      "another local database",
      "postgresql://postgres:p@localhost:5432/ci_shadow",
    ],
    ["a remote host", direct(A, "migrations_shadow")],
    [
      "a host that only starts with localhost",
      "postgresql://p:p@localhost.example.com:5432/migrations_shadow",
    ],
    [
      "a localhost in the password",
      "postgresql://u:x%40localhost:5432%2F@db.example.com:5432/migrations_shadow",
    ],
    ["a remote host in the query", `${shadow}?host=db.example.com`],
    ["an unreadable URL", "garbage"],
  ])("refuses %s", (_label, url) => {
    expect(shadowRefusal(url, [LOCAL])).not.toBeNull();
  });

  it.each([
    ["the same URL", shadow],
    [
      "another loopback name and the default port",
      "postgresql://u:p@127.0.0.1/migrations_shadow",
    ],
    ["the IPv6 loopback", "postgresql://u:p@[::1]:5432/migrations_shadow"],
    ["an unreadable URL", "garbage"],
  ])("refuses when a primary is %s", (_label, primary) => {
    expect(shadowRefusal(shadow, [LOCAL, primary])).not.toBeNull();
  });
});

describe("localMigrateRefusal", () => {
  it("lets migrate dev run when every URL it may reach is on this machine", () => {
    expect(
      localMigrateRefusal({
        DIRECT_URL: LOCAL,
        DATABASE_URL: LOCAL,
        SHADOW_DATABASE_URL: "postgresql://postgres:p@127.0.0.1:5432/shadow",
      }),
    ).toBeNull();
    expect(localMigrateRefusal({ DIRECT_URL: LOCAL })).toBeNull();
  });

  it.each([
    ["DIRECT_URL is missing", {}],
    ["DIRECT_URL names a project", { DIRECT_URL: direct(A) }],
    [
      "DATABASE_URL names a project",
      { DIRECT_URL: LOCAL, DATABASE_URL: pooled(A) },
    ],
    [
      "the shadow database is remote",
      { DIRECT_URL: LOCAL, SHADOW_DATABASE_URL: direct(B, "shadow") },
    ],
    ["DIRECT_URL cannot be read", { DIRECT_URL: "not a url" }],
  ])("refuses when %s", (_label, env) => {
    expect(localMigrateRefusal(env)).toMatch(/refusing/);
  });
});

describe("localMigrateRefusal with arguments", () => {
  it.each([
    ["--url", "x"],
    ["--url=x"],
    ["--config", "other.ts"],
    ["--config=other.ts"],
  ])(
    "refuses %s, which picks another database than the checked one",
    (...args) => {
      expect(localMigrateRefusal({ DIRECT_URL: LOCAL }, args)).toMatch(
        /refusing/,
      );
    },
  );

  it("keeps the options that write or name a migration", () => {
    expect(
      localMigrateRefusal({ DIRECT_URL: LOCAL }, [
        "--create-only",
        "--name",
        "add_x",
      ]),
    ).toBeNull();
  });
});

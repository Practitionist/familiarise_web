/** @vitest-environment node */
import { describe, expect, it } from "vitest";
import { assertDisposableDatabase } from "./guard";

const run = (url: string) => () =>
  assertDisposableDatabase({ ...process.env, CI: "true", DATABASE_URL: url });

describe("the database-tier guard checks the target the pg driver will open", () => {
  it.each([
    ["CI's loopback URL", "postgresql://postgres:postgres@localhost:5432/ci"],
    [
      "the URL db-tier-local.sh builds",
      "postgresql://postgres:postgres@localhost:49153/ci",
    ],
    ["an IPv4 loopback", "postgresql://u:p@127.0.0.1:5432/ci"],
    ["an IPv6 loopback", "postgresql://u:p@[::1]:5432/ci"],
    ["a percent-encoded localhost", "postgresql://u:p@%6Cocalhost:5432/ci"],
    [
      "a setting that names no target",
      "postgresql://u:p@localhost:5432/ci?schema=public",
    ],
  ])("accepts %s", (_case, url) => {
    expect(run(url)).not.toThrow();
  });

  it.each([
    [
      "a host parameter",
      "postgresql://u:p@localhost:5432/ci?host=db.example.invalid",
    ],
    [
      "a hostaddr parameter",
      "postgresql://u:p@localhost:5432/ci?hostaddr=192.0.2.10",
    ],
    ["a port parameter", "postgresql://u:p@localhost:5432/ci?port=6543"],
    ["a dbname parameter", "postgresql://u:p@localhost:5432/ci?dbname=shared"],
    [
      "a service parameter",
      "postgresql://u:p@localhost:5432/ci?service=shared",
    ],
    [
      "an empty authority with a host parameter",
      "postgresql://u:p@/ci?host=db.example.invalid",
    ],
    [
      "a percent-encoded remote host",
      "postgresql://u:p@%64b.example.invalid:5432/ci",
    ],
    ["a unix-socket path", "postgresql://u:p@%2Fvar%2Frun%2Fpostgresql/ci"],
    ["a socket URL", "socket:/var/run/postgresql?db=ci"],
    ["a remote host", "postgresql://u:p@db.example.invalid:5432/ci"],
    ["another database", "postgresql://u:p@localhost:5432/shared"],
  ])("refuses %s", (_case, url) => {
    expect(run(url)).toThrow(/database tier runs only in CI/);
  });

  it("refuses outside CI", () => {
    expect(() =>
      assertDisposableDatabase({
        ...process.env,
        CI: undefined,
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/ci",
      }),
    ).toThrow(/database tier runs only in CI/);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])(
    "refuses an %s URL even with PG variables naming a target",
    (_form, url) => {
      expect(() =>
        assertDisposableDatabase({
          ...process.env,
          CI: "true",
          DATABASE_URL: url,
          PGHOST: "localhost",
          PGDATABASE: "ci",
        }),
      ).toThrow(/database tier runs only in CI/);
    },
  );
});

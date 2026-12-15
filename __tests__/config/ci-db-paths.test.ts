/** @jest-environment node */
import { readFileSync } from "node:fs";
import path from "node:path";

// The `db` output of ci.yaml's "Select changed files" step decides whether the
// sidecar guard and the database tier run; this reads its grep pattern as written.
function dbPathPattern(): RegExp {
  const workflow = readFileSync(
    path.join(__dirname, "../../.github/workflows/ci.yaml"),
    "utf8",
  );
  const line = workflow.split("\n").find((l) => l.includes("then db=false"));
  const match = line && /grep -zEq '([^']+)'/.exec(line);
  if (!match) throw new Error("ci.yaml: the db path filter was not found");
  return new RegExp(match[1]);
}

it.each([
  "scripts/db/session-time-zone.ts",
  "scripts/db/sidecar-objects.ts",
  "lib/prisma.ts",
  "lib/prisma-extensions.ts",
  "lib/prisma-sso-secret-extension.ts",
  "lib/db/pool-size.ts",
  "lib/db/serializable-retry.ts",
  "prisma/sql/database-settings.sql",
  "scripts/ci/check-db-sidecars.ts",
  "scripts/ci/check-migrations.ts",
  "scripts/ci/database-target.ts",
  "scripts/ci/migration-ddl-exceptions.json",
  "prisma/migrations/0_baseline/migration.sql",
  "__tests__/db/session-time-zone.db.test.ts",
])("runs the database checks when %s changes", (file) => {
  expect(dbPathPattern().test(file)).toBe(true);
});

it.each([
  "lib/prisma-helpers.ts",
  "lib/payments/core/razorpay.ts",
  "scripts/ci/check-docs-drift.ts",
])("skips them for %s", (file) => {
  expect(dbPathPattern().test(file)).toBe(false);
});

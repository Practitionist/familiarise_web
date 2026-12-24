/** @vitest-environment node */
import { expect, it } from "vitest";
import { rmSync } from "node:fs";

import { ciYaml, runStep, throwawayRepo } from "../fixtures/ci-workflow";

// The `db` output of ci.yaml's `changes` job decides whether the database tier
// runs; this reads its grep pattern as written.
function dbPathPattern(): RegExp {
  const match = /grep -zEq '([^']+)' \/tmp\/all\.z; then\n\s+db=false/.exec(
    ciYaml(),
  );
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
  "lib/payments/operations/event-refunds.ts",
  "lib/booking/allocation/manual.ts",
  "lib/backoffice/x.ts",
  "lib/stream/x.ts",
  "lib/support/x.ts",
  "lib/email/x.ts",
  "lib/compliance/gst.ts",
  "lib/cron/with-cron-lock.ts",
  "utils/appointmentlock.ts",
  "schemas/checkout.ts",
  "actions/stream/x.ts",
  "jobs/email/x.ts",
  "scripts/appointments/x.ts",
  "app/api/checkout/route.ts",
  "vitest.db.config.mts",
  "vitest.env.ts",
  "package-lock.json",
  ".github/workflows/ci.yaml",
  ".github/actions/setup-app/action.yml",
])("runs the database checks when %s changes", (file) => {
  expect(dbPathPattern().test(file)).toBe(true);
});

it.each([
  "components/ui/button.tsx",
  "app/explore/page.tsx",
  "__tests__/payments/x.test.ts",
  "public/logo.svg",
  ".github/workflows/novu-sync.yml",
])("skips them for %s", (file) => {
  expect(dbPathPattern().test(file)).toBe(false);
});

// The whole pick script, run in a throwaway repository.
function pick(files: string[], release = false): string {
  const repo = throwawayRepo();
  const before = repo.commit();
  repo.commit(...files);
  const result = runStep("pick", repo.dir, {
    EVENT: "push",
    BEFORE: before,
    RELEASE: String(release),
  });
  rmSync(repo.dir, { recursive: true, force: true });
  return result;
}

it.each([
  [["docs/a.md", "README.md", ".claude/hooks/x.sh", "prompts/p.txt"]],
  [["lib/payments/AGENTS.md"]],
  [["docs/a.md", "scripts/ci/docs-baseline.json"]],
])("skips the code jobs for %j", (files) => {
  expect(pick(files)).toBe("code=false db=false");
  expect(pick(files, true)).toBe("code=false db=false");
});

it.each([
  [["docs/enterprise/50-operations/07-required-secrets.md"], "db=false"],
  [["docs/a.md", "components/x.tsx"], "db=false"],
  [["docs/a.md", "lib/x.ts"], "db=true"],
])("runs the code jobs for %j", (files, db) => {
  expect(pick(files)).toBe(`code=true ${db}`);
});

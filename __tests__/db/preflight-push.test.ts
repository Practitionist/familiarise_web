/**
 * @jest-environment node
 */

/**
 * The guard that stops a sibling worktree reverting a schema push.
 *
 * Pinned against the ACTUAL plan `prisma migrate diff` produced for this
 * repository on 2026-09-10, from a branch one release behind. Every statement in
 * it is a statement Prisma was willing to run without prompting: the two column
 * drops target values that are NULL (or would be counted as such) on every row,
 * and neither `DROP INDEX` nor `ALTER INDEX … RENAME TO` warns under any
 * circumstance. A test that fabricated its input would not have caught that.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import {
  findDestructive,
  normalise,
  planStatements,
  sidecarOwnedUniqueIndexes,
  droppedIndexName,
} from "@/scripts/db/preflight-push";
import { parseSidecarDirectory } from "@/scripts/db/sidecar-objects";

/** Verbatim output of
 *  `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
 *  run on `dev` while the live database carried #1268's schema, with the
 *  identifiers rewritten to the #1554 vocabulary so the fixture reads as current. */
const REAL_REVERTING_PLAN = `
-- DropForeignKey
ALTER TABLE "AppointmentFeedback" DROP CONSTRAINT "AppointmentFeedback_appointmentOccurrenceId_fkey";

-- DropIndex
DROP INDEX "AppointmentFeedback_appointmentId_userId_idx";

-- DropIndex
DROP INDEX "AppointmentFeedback_appointmentOccurrenceId_userId_key";

-- DropIndex
DROP INDEX "ConsultantReview_consultantProfileId_consulteeProfileId_key";

-- AlterTable
ALTER TABLE "AppointmentFeedback" DROP COLUMN "appointmentOccurrenceId";

-- AlterTable
ALTER TABLE "ConsultantReview" DROP COLUMN "isAnonymous";

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentFeedback_appointmentId_userId_key" ON "AppointmentFeedback"("appointmentId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultantReview_appointmentId_consulteeProfileId_key" ON "ConsultantReview"("appointmentId", "consulteeProfileId");
`;

/** A genuinely additive plan — the shape every step of this train produces. */
const ADDITIVE_PLAN = `
-- AlterTable
ALTER TABLE "ConsultantReview" ADD COLUMN "track" "ReviewTrack";

-- CreateTable
CREATE TABLE "ConsultantReviewRevision" ("id" TEXT NOT NULL, CONSTRAINT "ConsultantReviewRevision_pkey" PRIMARY KEY ("id"));

-- CreateIndex
CREATE INDEX "ConsultantReview_createdAt_idx" ON "ConsultantReview"("createdAt");
`;

describe("db:push preflight", () => {
  it("refuses the plan that actually reverted a schema push here", () => {
    const found = findDestructive(REAL_REVERTING_PLAN);
    const labels = found.map((f) => f.label);
    // The two column drops are the data loss.
    expect(labels).toContain("DROP COLUMN");
    // The foreign key goes with one of them.
    expect(labels).toContain("DROP a foreign key");
    // And the unique that carried "one review per relationship".
    expect(labels).toContain("DROP a unique index");
    expect(found.length).toBeGreaterThanOrEqual(4);
  });

  it("does not gate an ordinary index replacement", () => {
    // `_idx` drops are routine — a composite changes shape and Prisma rebuilds
    // it. Refusing those would refuse every legitimate push and the guard would
    // be disabled within a week.
    const found = findDestructive(
      `-- DropIndex\nDROP INDEX "AppointmentFeedback_appointmentId_userId_idx";`,
    );
    expect(found).toEqual([]);
  });

  it("lets an additive plan through untouched", () => {
    expect(findDestructive(ADDITIVE_PLAN)).toEqual([]);
    expect(planStatements(ADDITIVE_PLAN)).toHaveLength(3);
  });

  it("catches the index rename that transplants a partial predicate", () => {
    // Not a drop, and it never prompts — but it is how a `WHERE`-clause index
    // gets renamed onto a constraint the schema declares as total, which is the
    // #1268 trap. A drop-only gate waves it through.
    const found = findDestructive(
      `-- AlterIndex\nALTER INDEX "consultant_review_legacy_pair_key" RENAME TO "ConsultantReview_consultantProfileId_consulteeProfileId_key";`,
    );
    expect(found).toHaveLength(1);
    expect(found[0].label).toBe("index rename");
  });

  it("catches a foreign-key drop whose constraint has a custom name", () => {
    // `@relation(map: "…")` names the constraint whatever the schema says, so the
    // `_fkey` suffix is a convention and not a rule. The operation marker Prisma
    // writes above the statement is the part that names what is happening.
    const found = findDestructive(
      `-- DropForeignKey\nALTER TABLE "ConsultantReviewRevision" DROP CONSTRAINT "revision_editor_ref";`,
    );
    expect(found).toHaveLength(1);
    expect(found[0].label).toBe("DROP a foreign key");
  });

  it("keeps the suffix fallback for a plan that arrives without markers", () => {
    const found = findDestructive(
      `ALTER TABLE "ConsultantReview" DROP CONSTRAINT "ConsultantReview_excludedByUserId_fkey";`,
    );
    expect(found.map((f) => f.label)).toEqual(["DROP a foreign key"]);
  });

  it("does not read a DropForeignKey marker onto the next statement", () => {
    // The marker is per-chunk, and chunks are split on `;`. A CreateIndex following
    // a DropForeignKey must not inherit its label.
    const labels = findDestructive(
      `-- DropForeignKey\nALTER TABLE "A" DROP CONSTRAINT "a_ref";\n\n-- CreateIndex\nCREATE INDEX "A_b_idx" ON "A"("b");`,
    ).map((f) => f.label);
    expect(labels).toEqual(["DROP a foreign key"]);
  });

  it("reads an empty plan as nothing to do, not as a pass on garbage", () => {
    expect(planStatements("-- This is an empty migration.")).toEqual([]);
  });
});

describe("the allowlist match", () => {
  it("accepts an entry pasted verbatim from `migrate diff --script`, semicolon and all", () => {
    // The plan is split on `;`, so a planned statement never carries one; the
    // allowlist entry, copied from the script output, always does. The first
    // real entry (#1542's FK swap) was refused on exactly this mismatch.
    const planned = planStatements(
      '-- DropForeignKey\nALTER TABLE "ConsultantReviewRevision" DROP CONSTRAINT "ConsultantReviewRevision_reviewId_fkey";\n',
    )[0];
    const entry =
      'ALTER TABLE "ConsultantReviewRevision"\n  DROP CONSTRAINT "ConsultantReviewRevision_reviewId_fkey";';
    expect(normalise(entry)).toBe(normalise(planned));
  });
});

describe("sidecar-owned unique indexes", () => {
  it("reads every CREATE UNIQUE INDEX name from the sidecar files, and only those", () => {
    // #1554 / #1569 — the NULLS NOT DISTINCT uniques live only in prisma/sql, so
    // every push plans to drop them; db:sidecars restores them right after.
    const owned = sidecarOwnedUniqueIndexes();
    expect(owned.has("appointment_feedback_level_key")).toBe(true);
    expect(owned.has("consultant_earnings_occurrence_key")).toBe(true);
    expect(owned.has("Payment_pkey")).toBe(false);
  });

  it("does not treat schema-declared indexes from a one-off rollout file as sidecar-owned", () => {
    const dir = path.join(process.cwd(), "prisma/sql");
    const cursorIndexes = [
      "organizations_lastAccrualRollupAt_id_idx",
      "Payment_paymentStatus_lastReconciledAt_id_idx",
      "Refund_status_lastReconciledAt_id_idx",
      "WalletTopUp_status_lastReconciledAt_id_idx",
    ];
    const parsed = new Set(parseSidecarDirectory(dir).map((o) => o.name));
    for (const name of cursorIndexes) expect(parsed.has(name)).toBe(false);
    expect(parsed.has("payment_legs_sum_to_amount")).toBe(true);
  });

  it("records each sidecar function's argument types and return type, so the guard checks its exact signature", () => {
    const functions = parseSidecarDirectory(
      path.join(process.cwd(), "prisma/sql"),
    ).filter((o) => o.kind === "function");
    expect(functions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "uuidv7", args: [], returns: "uuid" }),
        expect.objectContaining({
          name: "assert_payment_legs_ok",
          args: ["text"],
          returns: "void",
        }),
      ]),
    );
    expect(functions.filter((f) => !f.returns)).toEqual([]);
  });

  it("#1766 — the earnings unique carries the cycle ordinal and keeps NULLS NOT DISTINCT", () => {
    // A subscription mints one row per cycle on the same (payment, consultant,
    // role, NULL occurrence) key, so the widened unique is what lets the
    // tranches coexist while a second whole-purchase row still collides.
    const sql = readFileSync(
      path.join(process.cwd(), "prisma/sql/check-constraints.sql"),
      "utf8",
    );
    const create = sql.match(
      /CREATE UNIQUE INDEX IF NOT EXISTS "consultant_earnings_occurrence_key"\s+ON "ConsultantEarnings" \(([^)]*)\)\s+NULLS NOT DISTINCT;/,
    );
    expect(create).not.toBeNull();
    expect(create![1].split(",").map((c) => c.trim())).toEqual([
      '"paymentId"',
      '"consultantProfileId"',
      '"role"',
      '"appointmentOccurrenceId"',
      '"cycleOrdinal"',
    ]);
  });

  it("names the index a DROP INDEX statement targets, and nothing else", () => {
    expect(
      droppedIndexName('DROP INDEX "consultant_earnings_occurrence_key"'),
    ).toBe("consultant_earnings_occurrence_key");
    expect(droppedIndexName('DROP INDEX IF EXISTS "x_key"')).toBe("x_key");
    expect(
      droppedIndexName('ALTER TABLE "Payment" DROP CONSTRAINT "p_fkey"'),
    ).toBeNull();
  });
});

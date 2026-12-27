/**
 * CI guard: a row id comes from `newId()` (lib/ids/new-id.ts) in TypeScript or `uuidv7()` in SQL.
 * A random v4 (`randomUUID()`, `gen_random_uuid()`, `uuidv4()`) appears only at the counted sites
 * below, each a secret, token, nonce or idempotency key, because a v7 id shows when it was made.
 * Mentions inside comments do not count. Usage: tsx scripts/ci/check-uuid-v4-mints.ts
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { gitBin } from "./git-bin";

const SELF = "scripts/ci/check-uuid-v4-mints.ts";

export const V4_MINT =
  /\brandomUUID\s*\(|\bgen_random_uuid\s*\(|\buuidv4\s*\(/g;

const SCANNED = /\.(?:[cm]?[jt]sx?|sql|prisma)$/;
const SKIPPED =
  /^(?:__tests__|__mocks__|e2e|tests|docs|prompts)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

type Allowed = { count: number; why: string };

const IDEMPOTENCY_KEY = "idempotency key";
const GATEWAY_PLACEHOLDER = "unique placeholder for a gateway reference";

export const V4_ALLOWED: Readonly<Record<string, Allowed>> = {
  "app/api/admin/maintenance/route.ts": { count: 1, why: "bypass secret" },
  "app/api/admin/system-jobs/run/route.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "app/api/checkout/route.ts": { count: 2, why: IDEMPOTENCY_KEY },
  "app/api/organizations/[orgId]/billing-account/wallet/top-ups/route.ts": {
    count: 2,
    why: "idempotency key and claim nonce",
  },
  "app/api/perf/_probe.ts": {
    count: 1,
    why: "log tag in a probe that imports Node built-ins only",
  },
  "app/checkout/plans/utils.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "app/dashboard/learner/[learnerId]/(features)/appointments/[appointmentId]/rebook/RebookClient.tsx":
    { count: 1, why: IDEMPOTENCY_KEY },
  "app/dashboard/organization/[orgId]/billing/AddMoneyDialog.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "app/dashboard/organization/[orgId]/members/import/ImportPeople.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "app/explore/experts/[expertId]/components/ConsultationPricingToggle.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/SystemJobsPanel.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/users/ExpertMoney.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/money/RefundDoorDialog.tsx": {
    count: 2,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/referrals/referral-shared.ts": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/support/StaffSupportComposeDialog.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/support/RecordComplaintDialog.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/support/case-chat-data.ts": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/backoffice/support/useCaseMutations.ts": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/shared/support/AskUsDialog.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/shared/support/CreateTicketDialog.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/dashboard/shared/support/SupportRequestView.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/scheduling/MobileAutoSchedule.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/scheduling/MobileSetTimes.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/support/EvidenceInbox.tsx": { count: 1, why: IDEMPOTENCY_KEY },
  "components/support/PlatformSupportSheet.tsx": {
    count: 2,
    why: IDEMPOTENCY_KEY,
  },
  "components/support/resolution/AppealAction.tsx": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/support/resolution/resolution-data.ts": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "components/support/useSupportThread.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "hooks/scheduling/useScheduling.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "lib/api/submission-key.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "lib/booking/plan-session-request.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "lib/payments/billing/overage-settlement.ts": {
    count: 2,
    why: `${IDEMPOTENCY_KEY} and ${GATEWAY_PLACEHOLDER}`,
  },
  "lib/payments/checkout/commit/payment-row.ts": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "lib/payments/checkout/seat-pre-mint.ts": {
    count: 1,
    why: GATEWAY_PLACEHOLDER,
  },
  "lib/payments/core/razorpay.ts": {
    count: 1,
    why: "receipt suffix of 8 random hex digits",
  },
  "lib/payments/operations/approval-payment.ts": {
    count: 2,
    why: `${GATEWAY_PLACEHOLDER} and ${IDEMPOTENCY_KEY}`,
  },
  "lib/payments/operations/booking-refund.ts": {
    count: 3,
    why: GATEWAY_PLACEHOLDER,
  },
  "lib/payments/operations/refund.ts": { count: 1, why: GATEWAY_PLACEHOLDER },
  "lib/payments/payouts/org-payout-service.ts": {
    count: 1,
    why: IDEMPOTENCY_KEY,
  },
  "lib/payments/payouts/payout-service.ts": {
    count: 2,
    why: "batch label suffix of 8 random hex digits",
  },
  "lib/redis.ts": { count: 1, why: "lock token" },
  "lib/storage/upload-staging.ts": { count: 1, why: "unguessable object name" },
  "lib/supabase-storage-core.ts": {
    count: 1,
    why: "unguessable public object name",
  },
  "lib/support/service.ts": { count: 1, why: IDEMPOTENCY_KEY },
  "netlify/functions/cron-tick.mts": { count: 1, why: "claim token" },
  "prisma/migrations/0_baseline_03_uuidv7/migration.sql": {
    count: 1,
    why: "the same shim, in the migration history",
  },
  "prisma/sql/uuidv7.sql": {
    count: 1,
    why: "the uuidv7() shim takes its random bits from a v4",
  },
  "scripts/dev/lane.ts": { count: 1, why: "nonce that makes a claim unique" },
  "utils/appointmentlock.ts": { count: 1, why: "lock token" },
};

/** The source with every comment removed; text inside quotes stays, and a quote ends at its line's end. */
export function codeOf(source: string, sql: boolean): string {
  let out = "";
  let quote: string | null = null;
  let block = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    const pair = source.slice(i, i + 2);
    if (block) {
      if (pair === "*/") {
        block = false;
        i++;
      } else if (c === "\n") out += c;
      continue;
    }
    if (quote) {
      out += c;
      if (c === "\\" && !sql) out += source[++i] ?? "";
      else if (c === quote || (c === "\n" && quote !== "`")) quote = null;
      continue;
    }
    if (c === "'" || (!sql && (c === '"' || c === "`"))) {
      quote = c;
      out += c;
    } else if (pair === "/*") {
      block = true;
      i++;
    } else if (sql ? pair === "--" : pair === "//") {
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
    } else out += c;
  }
  return out;
}

/** Random-v4 calls in one file's code, not counting text inside comments. */
export function countV4Mints(path: string, source: string): number {
  return codeOf(source, path.endsWith(".sql")).match(V4_MINT)?.length ?? 0;
}

export function isScanned(path: string): boolean {
  return SCANNED.test(path) && !SKIPPED.test(path) && path !== SELF;
}

/** One message per file whose random-v4 count differs from its allowlist entry. */
export function findV4Violations(
  files: ReadonlyMap<string, string>,
  allowed: Readonly<Record<string, Allowed>> = V4_ALLOWED,
): string[] {
  const violations: string[] = [];
  for (const [path, source] of files) {
    const count = countV4Mints(path, source);
    const expected = allowed[path]?.count ?? 0;
    if (count !== expected) {
      violations.push(
        `${path}: ${count} random v4 call(s), ${expected} allowed. A row id uses newId() or uuidv7(); a secret, token, nonce or idempotency key is listed in ${SELF} with its reason.`,
      );
    }
  }
  for (const path of Object.keys(allowed)) {
    if (!files.has(path)) {
      violations.push(
        `${path}: listed in ${SELF} but not scanned; remove the entry.`,
      );
    }
  }
  return violations;
}

export function scanRepo(): Map<string, string> {
  const listed = execFileSync(gitBin(), ["ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = new Map<string, string>();
  for (const path of listed.split("\0")) {
    if (path && isScanned(path)) files.set(path, readFileSync(path, "utf8"));
  }
  return files;
}

if (process.argv[1]?.endsWith("check-uuid-v4-mints.ts")) {
  const violations = findV4Violations(scanRepo());
  if (violations.length > 0) {
    console.error(violations.join("\n"));
    process.exit(1);
  }
  console.log("Random v4 guard: clean.");
}

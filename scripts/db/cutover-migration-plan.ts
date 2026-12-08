/**
 * Where every `prisma/sql` statement lands in the cutover history, and a renderer for the
 * sidecar-derived migrations. Doc: docs/prisma/03-sidecars-to-migrations-plan.md.
 *
 * Usage: tsx scripts/db/cutover-migration-plan.ts <out-dir>   (writes <out-dir>/<folder>/migration.sql)
 */
import fs from "node:fs";
import path from "node:path";

import { codeOnly, doBlockCode, rawStatements } from "../ci/check-migrations";

export const SQL_DIR = path.join(__dirname, "..", "..", "prisma", "sql");

export interface PlannedMigration {
  folder: string;
  /** The file's one-line header. */
  purpose: string;
  /** `file:<name>` folds a whole file; otherwise each statement lands by its owner key. */
  takes: string[];
}

/** Apply order: the generated baseline, then everything the sidecars hold. */
export const CUTOVER_MIGRATIONS: PlannedMigration[] = [
  {
    folder: "0_baseline",
    purpose:
      "Tables, enums, keys and schema-declared indexes, from migrate diff --from-empty.",
    takes: [
      "file:reconciliation-cursors.sql",
      "file:support-auto-close-progress.sql",
    ],
  },
  {
    folder: "0_baseline_01_data_api_lockdown",
    purpose:
      "The Data API roles get no grant on public, and the export ledger is RLS-locked.",
    takes: ["grants:public", "file:org-data-export-artifacts.sql"],
  },
  {
    folder: "0_baseline_02_extensions",
    purpose:
      "btree_gist, in the extensions schema, for the overlap exclusions.",
    takes: ["extension:btree_gist"],
  },
  {
    folder: "0_baseline_03_uuidv7",
    purpose: "uuidv7() for raw-SQL inserts that mint row ids.",
    takes: ["file:uuidv7.sql"],
  },
  {
    folder: "0_baseline_04_booking_guards",
    purpose:
      "Plans, appointments, occurrences, seats, collaborators and their overlap backstops.",
    takes: [
      "relation:Appointment",
      "relation:AppointmentDocument",
      "relation:AppointmentFeedback",
      "relation:AppointmentOccurrence",
      "relation:AppointmentWaitlist",
      "relation:BookingStatusHistory",
      "relation:CancellationPolicy",
      "relation:Class",
      "relation:ClassPlan",
      "relation:Collaborator",
      "relation:ConsultantProfile",
      "relation:Consultation",
      "relation:ConsultationPlan",
      "relation:Meeting",
      "relation:PlanEndChoice",
      "relation:PlanMaterial",
      "relation:Recording",
      "relation:RegularTime",
      "relation:Subscription",
      "relation:SubscriptionPlan",
      "relation:Trial",
      "relation:Webinar",
      "relation:WebinarPlan",
      "function:assert_booking_status_history_immutable",
      "function:assert_collaborator_plan_caps",
      "function:assert_collaborator_transition",
    ],
  },
  {
    folder: "0_baseline_05_payment_guards",
    purpose:
      "Payments, legs, refunds, parked captures, pricing and discounts, and their sum backstops.",
    takes: [
      "relation:ConsultantFeeWaiver",
      "relation:DiscountCode",
      "relation:Dispute",
      "relation:ParkedCapture",
      "relation:ParkedCaptureRefund",
      "relation:Payment",
      "relation:PaymentLeg",
      "relation:PlatformFeeSchedule",
      "relation:RateCard",
      "relation:ReferralCredit",
      "relation:ReferralCreditUsage",
      "relation:ReferralProgramConfig",
      "relation:Refund",
      "relation:WalletTopUp",
      "function:assert_parked_capture_identity_fixed",
      "function:assert_parked_capture_refund_fixed",
      "function:assert_parked_capture_refunded_sum",
      "function:assert_payment_legs_ok",
      "function:assert_payment_legs_on_leg_write",
      "function:assert_payment_legs_on_payment_update",
      "function:assert_payment_refunds_on_write",
      "function:assert_payment_refunds_within_amount",
    ],
  },
  {
    folder: "0_baseline_06_ledger_guards",
    purpose:
      "The double-entry ledger: balanced transactions and append-only entries.",
    takes: [
      "relation:LedgerAccount",
      "relation:LedgerEntry",
      "relation:LedgerTransaction",
      "function:assert_ledger_entry_immutable",
      "function:assert_ledger_transaction_immutable",
      "function:assert_ledger_txn_balanced",
    ],
  },
  {
    folder: "0_baseline_07_earnings_tax_guards",
    purpose: "Earnings, holds, payouts, TDS, invoices and credit notes.",
    takes: [
      "relation:ConsultantEarnings",
      "relation:ConsultantPayout",
      "relation:ConsumerCreditNote",
      "relation:ConsumerInvoice",
      "relation:CreditNote",
      "relation:EarningsHold",
      "relation:InvoiceLineItem",
      "relation:OrganizationEarnings",
      "relation:OrganizationInvoice",
      "relation:OrganizationPayout",
      "relation:TDSRecord",
      "relation:TdsAdjustment",
      "relation:TdsRate",
    ],
  },
  {
    folder: "0_baseline_08_organisation_guards",
    purpose:
      "Organisations: billing accounts, contracts, seats, credit pools, usage, invitations and SSO.",
    takes: [
      "relation:BillingAccount",
      "relation:Contract",
      "relation:CreditPoolConfig",
      "relation:LicensedSeatConfig",
      "relation:OverageEvent",
      "relation:ProgramAssignment",
      "relation:PurchaseOrder",
      "relation:UsageLedgerEntry",
      "relation:invitations",
      "relation:org_domain_claims",
      "relation:organizations",
      "relation:ssoProvider",
      "function:assert_usage_ledger_entry_immutable",
    ],
  },
  {
    folder: "0_baseline_09_digital_product_guards",
    purpose: "Digital products, assets, prices, purchases and reviews.",
    takes: [
      "relation:DigitalProduct",
      "relation:DigitalProductAsset",
      "relation:DigitalProductPriceChange",
      "relation:DigitalProductPurchase",
      "relation:DigitalProductReview",
      "relation:DigitalProductReviewRevision",
      "function:assert_digital_product_review_purchase_matches",
    ],
  },
  {
    folder: "0_baseline_10_support_trust_guards",
    purpose:
      "Support cases, decisions and chat access, moderation, reviews, erasure and incidents.",
    takes: [
      "relation:ConsultantReview",
      "relation:ConsultantReviewRevision",
      "relation:ErasureRequest",
      "relation:ModerationAction",
      "relation:ModerationReport",
      "relation:PlatformIncident",
      "relation:SupportCase",
      "relation:SupportCaseAttachment",
      "relation:SupportCaseChatAccess",
      "relation:SupportCaseDecision",
      "relation:SupportCaseSubject",
      "relation:SupportFinancialRecommendation",
      "function:assert_review_revision_immutable",
      "function:assert_support_chat_access_append_only",
      "function:assert_support_decision_immutable",
    ],
  },
  {
    folder: "0_baseline_11_platform_guards",
    purpose:
      "Jobs, outbox, failed email, webhooks, admin runs, uploads, onboarding and video config.",
    takes: [
      "relation:AdminRunRequest",
      "relation:FailedEmail",
      "relation:FailedEmailBatch",
      "relation:MultipartUpload",
      "relation:NotificationOutbox",
      "relation:PlatformVideoConfig",
      "relation:StreamRevocationRetry",
      "relation:SystemJobExecution",
      "relation:WebhookEvent",
      "relation:onboarding_drafts",
      "relation:ops_action_proposals",
    ],
  },
  {
    folder: "0_baseline_12_analytics_views",
    purpose: "The read-only demand view, off the Data API.",
    takes: ["relation:demand"],
  },
];

/** Files that become a cutover-day statement rather than a migration. */
export const NOT_MIGRATED: Record<string, string> = {
  "database-settings.sql":
    "The owner sets the database time zone to UTC before traffic (runbook-cutover.md step 9).",
};

/** Planned files that an open pull request adds; each entry fails once the file exists. */
export const ARRIVING_FILES = ["uuidv7.sql"];

const REL = String.raw`(?:"?public"?\.)?"?(\w+)"?`;
const OWNER_RULES: [RegExp, string][] = [
  [/\bCREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)/i, "extension"],
  [
    new RegExp(
      String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+` + REL,
      "i",
    ),
    "function",
  ],
  [/\bON\s+ALL\s+TABLES\s+IN\s+SCHEMA\s+"?(\w+)/i, "grants"],
  [
    new RegExp(String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+` + REL, "i"),
    "relation",
  ],
  [
    new RegExp(
      String.raw`\b(?:ALTER|CREATE)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?` +
        REL,
      "i",
    ),
    "relation",
  ],
  [
    new RegExp(
      String.raw`\b(?:INDEX|TRIGGER)\b[^;]*?\bON\s+(?:ONLY\s+)?` + REL,
      "i",
    ),
    "relation",
  ],
  [
    new RegExp(
      String.raw`\b(?:REVOKE|GRANT)\b[^;]*?\bON\s+(?:TABLE\s+)?` + REL,
      "i",
    ),
    "relation",
  ],
  [new RegExp(String.raw`\bUPDATE\s+` + REL, "i"), "relation"],
];
const DROP_INDEX = /^\s*DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?/i;

/** The object a statement belongs to, as `kind:name`; a dropped index belongs to its re-creating table. */
export function statementOwner(
  statement: string,
  fileSql: string,
): string | null {
  const trimmed = statement.trim();
  const code = doBlockCode(trimmed) ?? codeOnly(trimmed);
  const dropped = DROP_INDEX.exec(code)?.[1];
  if (dropped) {
    const created = new RegExp(
      String.raw`\bINDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?${dropped}"?\s+ON\s+(?:ONLY\s+)?` +
        REL,
      "i",
    ).exec(codeOnly(fileSql))?.[1];
    return created ? `relation:${created}` : null;
  }
  for (const [re, kind] of OWNER_RULES) {
    const name = re.exec(code)?.[1];
    if (name) return `${kind}:${name}`;
  }
  return null;
}

export interface Placement {
  file: string;
  index: number;
  statement: string;
  owner: string | null;
  /** Every planned folder that claims the statement; exactly one when the plan is sound. */
  folders: string[];
}

/** Each statement of each file in `dir`, with the planned folders that claim it. */
export function placeStatements(dir: string = SQL_DIR): Placement[] {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && !(f in NOT_MIGRATED))
    .sort();
  return files.flatMap((file) => {
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const whole = CUTOVER_MIGRATIONS.filter((m) =>
      m.takes.includes(`file:${file}`),
    );
    return rawStatements(sql).map((statement, index) => {
      const owner = statementOwner(statement, sql);
      const claimed =
        whole.length > 0
          ? whole
          : CUTOVER_MIGRATIONS.filter((m) => owner && m.takes.includes(owner));
      return {
        file,
        index,
        statement,
        owner,
        folders: claimed.map((m) => m.folder),
      };
    });
  });
}

/** Everything wrong with the plan against `dir`; empty when every statement lands exactly once. */
export function planProblems(dir: string = SQL_DIR): string[] {
  const problems: string[] = [];
  const present = new Set(
    fs.readdirSync(dir).filter((f) => f.endsWith(".sql")),
  );
  const placements = placeStatements(dir);
  for (const p of placements)
    if (p.folders.length !== 1)
      problems.push(
        `${p.file} statement ${p.index} (${p.owner ?? "no owner"}) lands in ${p.folders.length} planned migrations: ${p.folders.join(", ") || "none"}`,
      );
  const used = new Set(
    placements.filter((p) => p.folders.length === 1).map((p) => p.owner),
  );
  for (const m of CUTOVER_MIGRATIONS)
    for (const key of m.takes) {
      const file = key.startsWith("file:") ? key.slice(5) : null;
      if (file && !present.has(file) && !ARRIVING_FILES.includes(file))
        problems.push(`${m.folder} takes ${file}, which is not in prisma/sql`);
      if (!file && !used.has(key))
        problems.push(`${m.folder} takes ${key}, which no statement owns`);
    }
  for (const file of ARRIVING_FILES)
    if (present.has(file))
      problems.push(`${file} has arrived; remove it from ARRIVING_FILES`);
  for (const file of Object.keys(NOT_MIGRATED))
    if (!present.has(file))
      problems.push(
        `${file} is listed in NOT_MIGRATED but is not in prisma/sql`,
      );
  const folders = CUTOVER_MIGRATIONS.map((m) => m.folder);
  if (
    folders.some((f, i) => i > 0 && !(folders[i - 1] < f)) ||
    folders.some((f) => !/^0_baseline\w*$/.test(f) || f.endsWith("_contract"))
  )
    problems.push(
      `planned folders must sort in apply order, start 0_baseline and never end _contract: ${folders.join(", ")}`,
    );
  return problems;
}

/** The sidecar-derived migrations, each wrapped for the gate; the baseline and whole-file folds are written by hand. */
export function renderMigrations(
  dir: string = SQL_DIR,
): { folder: string; sql: string }[] {
  const placements = placeStatements(dir);
  return CUTOVER_MIGRATIONS.flatMap((m) => {
    const statements = placements.filter(
      (p) => p.folders[0] === m.folder && !m.takes.includes(`file:${p.file}`),
    );
    if (statements.length === 0) return [];
    const body = statements.map((p) => `${withoutBlankLines(p.statement)};`);
    return [
      {
        folder: m.folder,
        sql: [
          `-- ${m.purpose}`,
          "BEGIN;",
          "SET LOCAL lock_timeout = '3s';",
          ...body,
          "COMMIT;",
          "",
        ].join("\n"),
      },
    ];
  });
}

/** The statement without its blank lines (comments outside bodies are already gone). */
function withoutBlankLines(statement: string): string {
  return statement
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .join("\n");
}

if (process.argv[1] && /cutover-migration-plan/.test(process.argv[1])) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: tsx scripts/db/cutover-migration-plan.ts <out-dir>");
    process.exit(1);
  }
  const problems = planProblems();
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  for (const { folder, sql } of renderMigrations()) {
    fs.mkdirSync(path.join(out, folder), { recursive: true });
    fs.writeFileSync(path.join(out, folder, "migration.sql"), sql);
    console.log(`wrote ${folder}/migration.sql`);
  }
}

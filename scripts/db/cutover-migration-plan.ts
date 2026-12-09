/**
 * Where every `prisma/sql` statement lands in the cutover history, and a renderer for the
 * sidecar-derived migrations. Doc: docs/prisma/07-sidecars-to-migrations-plan.md.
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

/**
 * Parse a `takes` block: one `kind: name name …` line per key kind, read as `kind:name` keys.
 * A continuation line without a `kind:` prefix carries on the kind above it.
 */
function keys(block: string): string[] {
  let kind = "";
  return block.split("\n").flatMap((line) => {
    const m = /^\s*(\w+):(.*)$/.exec(line);
    if (m) kind = m[1];
    const names = (m ? m[2] : line).trim();
    return names ? names.split(/\s+/).map((n) => `${kind}:${n}`) : [];
  });
}

/** Apply order: the generated baseline, then everything the sidecars hold. */
export const CUTOVER_MIGRATIONS: PlannedMigration[] = [
  {
    folder: "0_baseline",
    purpose:
      "Tables, enums, keys and schema-declared indexes, from migrate diff --from-empty.",
    takes: keys(`
    file: reconciliation-cursors.sql support-auto-close-progress.sql
    `),
  },
  {
    folder: "0_baseline_01_data_api_lockdown",
    purpose:
      "The Data API roles get no grant on public, and the export ledger is RLS-locked.",
    takes: keys(`
    grants: public
    rls: OrgDataExportArtifact
    `),
  },
  {
    folder: "0_baseline_02_extensions",
    purpose:
      "btree_gist, in the extensions schema, for the overlap exclusions.",
    takes: keys(`
    extension: btree_gist
    `),
  },
  {
    folder: "0_baseline_03_uuidv7",
    purpose: "uuidv7() for raw-SQL inserts that mint row ids.",
    takes: keys(`
    function: uuidv7
    `),
  },
  {
    folder: "0_baseline_04_booking_guards",
    purpose:
      "Plans, appointments, occurrences, seats, collaborators and their overlap backstops.",
    takes: keys(`
    relation: Appointment AppointmentDocument AppointmentFeedback
      AppointmentOccurrence AppointmentWaitlist BookingStatusHistory
      CancellationPolicy Class ClassPlan Collaborator ConsultantProfile Consultation
      ConsultationPlan Meeting PlanEndChoice PlanMaterial Recording RegularTime
      Subscription SubscriptionPlan Trial Webinar WebinarPlan
    function: assert_booking_status_history_immutable assert_collaborator_plan_caps
      assert_collaborator_transition
    `),
  },
  {
    folder: "0_baseline_05_payment_guards",
    purpose:
      "Payments, legs, refunds, parked captures, pricing and discounts, and their sum backstops.",
    takes: keys(`
    relation: ConsultantFeeWaiver DiscountCode Dispute ParkedCapture
      ParkedCaptureRefund Payment PaymentLeg PlatformFeeSchedule RateCard
      ReferralCredit ReferralCreditUsage ReferralProgramConfig Refund WalletTopUp
    function: assert_parked_capture_identity_fixed
      assert_parked_capture_refund_fixed assert_parked_capture_refunded_sum
      assert_payment_legs_ok assert_payment_legs_on_leg_write
      assert_payment_legs_on_payment_update assert_payment_refunds_on_write
      assert_payment_refunds_within_amount
    `),
  },
  {
    folder: "0_baseline_06_ledger_guards",
    purpose:
      "The double-entry ledger: balanced transactions and append-only entries.",
    takes: keys(`
    relation: LedgerAccount LedgerEntry LedgerTransaction
    function: assert_ledger_entry_immutable assert_ledger_transaction_immutable
      assert_ledger_txn_balanced
    `),
  },
  {
    folder: "0_baseline_07_earnings_tax_guards",
    purpose: "Earnings, holds, payouts, TDS, invoices and credit notes.",
    takes: keys(`
    relation: ConsultantEarnings ConsultantPayout ConsumerCreditNote ConsumerInvoice
      CreditNote EarningsHold InvoiceLineItem OrganizationEarnings
      OrganizationInvoice OrganizationPayout TDSRecord TdsAdjustment TdsRate
    `),
  },
  {
    folder: "0_baseline_08_organisation_guards",
    purpose:
      "Organisations: billing accounts, contracts, seats, credit pools, usage, invitations and SSO.",
    takes: keys(`
    relation: BillingAccount Contract CreditPoolConfig LicensedSeatConfig
      OverageEvent ProgramAssignment PurchaseOrder UsageLedgerEntry invitations
      org_domain_claims organizations ssoProvider
    function: assert_usage_ledger_entry_immutable
    `),
  },
  {
    folder: "0_baseline_09_digital_product_guards",
    purpose: "Digital products, assets, prices, purchases and reviews.",
    takes: keys(`
    relation: DigitalProduct DigitalProductAsset DigitalProductPriceChange
      DigitalProductPurchase DigitalProductReview DigitalProductReviewRevision
    function: assert_digital_product_review_purchase_matches
    `),
  },
  {
    folder: "0_baseline_10_support_trust_guards",
    purpose:
      "Support cases, decisions and chat access, moderation, reviews, erasure and incidents.",
    takes: keys(`
    relation: ConsultantReview ConsultantReviewRevision ErasureRequest
      ModerationAction ModerationReport PlatformIncident SupportCase
      SupportCaseAttachment SupportCaseChatAccess SupportCaseDecision
      SupportCaseSubject SupportFinancialRecommendation
    function: assert_review_revision_immutable
      assert_support_chat_access_append_only assert_support_decision_immutable
    `),
  },
  {
    folder: "0_baseline_11_platform_guards",
    purpose:
      "Jobs, outbox, failed email, webhooks, admin runs, uploads, onboarding and video config.",
    takes: keys(`
    relation: AdminRunRequest FailedEmail FailedEmailBatch MultipartUpload
      NotificationOutbox PlatformVideoConfig StreamRevocationRetry
      SystemJobExecution WebhookEvent onboarding_drafts ops_action_proposals
    `),
  },
  {
    folder: "0_baseline_12_analytics_views",
    purpose: "The read-only demand view, off the Data API.",
    takes: keys(`
    relation: demand
    `),
  },
];

/** Files that become a cutover-day statement rather than a migration. */
export const NOT_MIGRATED: Record<string, string> = {
  "database-settings.sql":
    "The owner sets the database time zone to UTC before traffic (runbook-cutover.md step 6).",
};

/** Files whose CREATE TABLE and CREATE INDEX statements the schema already declares, so `0_baseline` generates them. */
export const SCHEMA_DECLARED: Record<string, string> = {
  "org-data-export-artifacts.sql":
    "The table and its indexes are schema models; only the row-level security statement is a migration.",
};
/** The skipped statements: the duplicate creates, and the file's own transaction wrapper (the renderer adds its own). */
const SCHEMA_CREATE =
  /^\s*(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b|BEGIN\b|COMMIT\b|SET\s+LOCAL\s+lock_timeout\b)/i;

const REL = String.raw`(?:"?public"?\.)?"?(\w+)"?`;
const OWNER_RULES: [RegExp, string][] = [
  [
    new RegExp(
      String.raw`\bALTER\s+TABLE\s+(?:ONLY\s+)?` +
        REL +
        String.raw`\s+(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\b`,
      "i",
    ),
    "rls",
  ],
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
    const declared = file in SCHEMA_DECLARED;
    return rawStatements(sql).flatMap((statement, index) => {
      if (declared && SCHEMA_CREATE.test(codeOnly(statement.trim()))) return [];
      const owner = statementOwner(statement, sql);
      const claimed =
        whole.length > 0
          ? whole
          : CUTOVER_MIGRATIONS.filter((m) => owner && m.takes.includes(owner));
      return [
        {
          file,
          index,
          statement,
          owner,
          folders: claimed.map((m) => m.folder),
        },
      ];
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
      if (file && !present.has(file))
        problems.push(`${m.folder} takes ${file}, which is not in prisma/sql`);
      if (!file && !used.has(key))
        problems.push(`${m.folder} takes ${key}, which no statement owns`);
    }
  for (const file of Object.keys(NOT_MIGRATED))
    if (!present.has(file))
      problems.push(
        `${file} is listed in NOT_MIGRATED but is not in prisma/sql`,
      );
  const schema = fs.readFileSync(
    path.join(SQL_DIR, "..", "schema.prisma"),
    "utf8",
  );
  for (const file of Object.keys(SCHEMA_DECLARED)) {
    if (!present.has(file)) {
      problems.push(
        `${file} is listed in SCHEMA_DECLARED but is not in prisma/sql`,
      );
      continue;
    }
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    for (const statement of rawStatements(sql)) {
      const table = /^\s*CREATE\s+TABLE\s+"?(\w+)"?/i.exec(
        codeOnly(statement.trim()),
      )?.[1];
      if (table && !new RegExp(`^model ${table} \\{`, "m").test(schema))
        problems.push(
          `${file} creates ${table}, which is not a model in schema.prisma`,
        );
    }
  }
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
  // Dollar-quoted bodies stay byte for byte, so each function's prosrc matches its sidecar.
  const tidy = (text: string) =>
    text.replace(/[ \t]+(?=\n)/g, "").replace(/\n{2,}/g, "\n");
  let out = "";
  let i = 0;
  while (i < statement.length) {
    const open = statement.slice(i).search(/\$(?:[A-Za-z_]\w*)?\$/);
    if (open === -1) {
      out += tidy(statement.slice(i));
      break;
    }
    const start = i + open;
    const tag =
      /^\$(?:[A-Za-z_]\w*)?\$/.exec(statement.slice(start))?.[0] ?? "$$";
    const close = statement.indexOf(tag, start + tag.length);
    const end = close === -1 ? statement.length : close + tag.length;
    out += tidy(statement.slice(i, start)) + statement.slice(start, end);
    i = end;
  }
  return out.trim();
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

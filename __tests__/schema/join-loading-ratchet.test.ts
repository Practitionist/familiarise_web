/**
 * @jest-environment node
 */

/**
 * The join-loading ratchet (AGENTS.md §2.6): a non-transaction request-path
 * Prisma read with three or more relation levels, or any `_count`, passes
 * `relationLoadStrategy: "join"`. This test scans `app/`, `lib/` and
 * `actions/` with the TypeScript AST against the schema's relation map and
 * fails on any such read that neither joins nor is allowlisted below.
 *
 * Scope, deliberately: `find*` operations only; literal `include`/`select`
 * trees only (shared select constants are not expanded, and calls built
 * from variables are invisible — the recording-stub suites pin those);
 * transaction receivers (`tx.*`) are excluded by doctrine. Allowlist
 * entries are keyed by `file:line` and must still match a live candidate,
 * so converting a read means deleting its entry in the same PR.
 */

import { readFileSync, readdirSync } from "fs";
import { join, relative, sep } from "path";
import ts from "typescript";

const ROOT = join(__dirname, "../..");

// Intentional exclusions, grouped by reason. Keys are `file:line`; values
// name the call so a moved read shows up as a stale entry, not a silent pass.
const ALLOWLIST: Record<string, string> = {
  // Write-path reads (pre-transaction, post-commit and validation reads on
  // POST/PATCH/DELETE handlers — joining them is a separate, named decision).
  "app/api/appointments/[appointmentId]/reschedule/route.ts:282":
    "Appointment.findUnique",
  "app/api/appointments/[appointmentId]/reschedule/route.ts:1193":
    "Appointment.findUnique",
  "app/api/trials/[trialId]/route.ts:244": "Trial.findUnique",
  "app/api/trials/[trialId]/route.ts:782": "Trial.findUnique",
  "app/api/bookings/classes/crud-with-plan/route.ts:672":
    "ClassPlan.findUnique",
  "app/api/bookings/webinars/crud-with-plan/route.ts:621":
    "WebinarPlan.findUnique",
  "app/api/bookings/consultations/[consultationId]/route.ts:231":
    "Consultation.findUnique",
  "app/api/bookings/subscriptions/[subscriptionId]/route.ts:215":
    "Mentorship.findUnique",
  "app/api/bookings/subscriptions/route.ts:225": "Mentorship.findUnique",
  "app/api/payments/[paymentId]/recover/route.ts:287": "Payment.findUnique",
  "app/api/user/consultants/[id]/route.ts:744": "ExpertProfile.findUnique",
  "lib/booking/abandon.ts:303": "Appointment.findUnique",
  "lib/booking/conduct-removal.ts:75": "Appointment.findFirst",
  "lib/moderation/cancel-user-engagements.ts:425": "Consultation.findUnique",
  "lib/moderation/cancel-user-engagements.ts:442": "Mentorship.findUnique",
  "lib/payments/operations/checkout-replay.ts:104": "Payment.findFirst",
  "lib/support/case-actions.ts:1923":
    "SupportFinancialRecommendation.findFirstOrThrow",
  // Webhook, job, sweep and post-commit notify reads.
  "lib/payments/webhooks/handlers.ts:3066": "Appointment.findUnique",
  "lib/payments/webhooks/staged-emails.ts:227": "Appointment.findUnique",
  "lib/payments/webhooks/staged-emails.ts:390": "Appointment.findUnique",
  "lib/booking/allocation/notify.ts:71": "Consultation.findUnique",
  "lib/booking/allocation/notify.ts:116": "Mentorship.findUnique",
  "lib/booking/allocation/notify.ts:160": "Webinar.findUnique",
  "lib/booking/allocation/notify.ts:219": "Class.findUnique",
  "lib/booking/event-retime.ts:73": "Appointment.findUnique",
  "lib/booking/platform-reschedule.ts:26": "Appointment.findUnique",
  "lib/booking/seat-removed-notice.ts:19": "Appointment.findUnique",
  "lib/booking/session-attendance.ts:33": "AppointmentOccurrence.findFirst",
  "lib/booking/trial-reschedule.ts:127": "RescheduleRequest.findUnique",
  "lib/digital-products/purchase-email.ts:52": "DigitalProduct.findUnique",
  "lib/digital-products/storage-sweep.ts:264": "DigitalProductAsset.findMany",
  "lib/payments/billing/overage-settlement.ts:1138":
    "ProgramAssignment.findUnique",
  "lib/payments/checkout/program-bell.ts:44": "ProgramAssignment.findUnique",
  "lib/profiles/mentees-helped.ts:167": "ExpertProfile.findUnique",
  "lib/profiles/profile-completion.ts:66": "ExpertProfile.findUnique",
  "lib/stream/org-access-revocation.ts:161": "Consultation.findMany",
  "lib/stream/org-access-revocation.ts:194": "Mentorship.findMany",
  "lib/stream/recording-retention.ts:623": "Recording.findUnique",
  "lib/stream/usage-estimator.ts:41": "MeetingPresence.findMany",
  // Shared `db`-parameter helpers (the client can be a transaction).
  "lib/api/participants/group-participants-route.ts:499":
    "Appointment.findFirst",
  "lib/booking/allocation/event-data.ts:383": "Consultation.findUnique",
  "lib/booking/allocation/event-data.ts:456": "Mentorship.findUnique",
  "lib/booking/plan-demand.ts:57": "Mentorship.findMany",
  "lib/maintenance-remediation-capacity.ts:38": "Appointment.findMany",
  "lib/scheduling/availability-digest.ts:65": "ExpertProfile.findUnique",
  "lib/stream/event-channel-service.ts:668": "Consultation.findUnique",
  "lib/stream/event-channel-service.ts:705": "Mentorship.findUnique",
  // Cursor pagination and the collaborator-channel helper (non-request
  // callers, unordered fallbacks) — join is incompatible or unsafe there.
  "actions/stream/chat/channel.action.ts:764": "WebinarPlan.findUnique",
  "actions/stream/chat/channel.action.ts:785": "ClassPlan.findUnique",
  "lib/stream/recording-service.ts:644": "Meeting.findMany",
  // Whole-row money reads deferred to explicit-select rewrites (batch E
  // follow-up); joining is safe but trimming payloads is separate work.
  "app/api/admin/subscriptions/route.ts:198": "Payment.findMany",
  "app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route.ts:43":
    "OrganizationInvoice.findFirst",
  "app/api/organizations/[orgId]/payouts/route.ts:127":
    "OrganizationPayout.findMany",
  "app/api/payments/[paymentId]/recover/route.ts:50": "Payment.findUnique",
  "app/api/payments/disputes/route.ts:112": "Dispute.findMany",
  "lib/payments/payouts/payout-service.ts:228": "ExpertPayout.findMany",
  "lib/payments/payouts/payout-service.ts:257": "ExpertPayout.findUnique",
  // Negative `take` under join loading needs a parity check first.
  "lib/support/case-workspace.ts:311": "SupportCase.findFirst",
  // Dead alternate implementation (no production caller).
  "lib/stream/recording-service.ts:348": "Appointment.findUnique",
};

const FIND_OPS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
]);

type Relation = { type: string };
const models = new Map<string, Map<string, Relation>>();

function loadSchema(): void {
  const schema = readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8");
  for (const m of schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
    const fields = new Map<string, Relation>();
    for (const raw of m[2].split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const f = /^(\w+)\s+(\S+)/.exec(line);
      if (f) {
        const type = f[2]
          .replaceAll("[", "")
          .replaceAll("]", "")
          .replaceAll("?", "");
        fields.set(f[1], { type });
      }
    }
    models.set(m[1], fields);
  }
}

const byKey = () =>
  new Map(
    [...models.keys()].map((k) => [k.charAt(0).toLowerCase() + k.slice(1), k]),
  );

function isRelation(model: string, key: string): boolean {
  const f = models.get(model)?.get(key);
  return !!f && models.has(f.type);
}

function countTree(
  model: string,
  obj: ts.ObjectLiteralExpression,
  depth = 0,
): { nodes: number; hasCount: boolean } {
  let nodes = 0;
  let hasCount = false;
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) {
      continue;
    }
    const key =
      p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : null;
    if (!key) continue;
    if (key === "_count") {
      hasCount = true;
      continue;
    }
    if (key === "include" || key === "select") {
      if (p.initializer && ts.isObjectLiteralExpression(p.initializer)) {
        const sub = countTree(model, p.initializer, depth);
        nodes += sub.nodes;
        hasCount ||= sub.hasCount;
      }
      continue;
    }
    if (isRelation(model, key)) {
      nodes += 1;
      const target = models.get(model)!.get(key)!.type;
      if (
        p.initializer &&
        ts.isObjectLiteralExpression(p.initializer) &&
        depth < 8
      ) {
        const sub = countTree(target, p.initializer, depth + 1);
        nodes += sub.nodes;
        hasCount ||= sub.hasCount;
      }
    }
  }
  return { nodes, hasCount };
}

function* sourceFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (
        !["node_modules", ".next", ".git", "__tests__", "coverage"].includes(
          e.name,
        )
      ) {
        yield* sourceFiles(full);
      }
    } else if (
      /\.tsx?$/.test(e.name) &&
      !/\.d\.ts$/.test(e.name) &&
      !/\.test\.tsx?$/.test(e.name)
    ) {
      yield full;
    }
  }
}

function scanCandidates(): Map<string, string> {
  const keyMap = byKey();
  const found = new Map<string, string>();
  for (const root of ["app", "lib", "actions"]) {
    for (const file of sourceFiles(join(ROOT, root))) {
      const text = readFileSync(file, "utf8");
      if (!/findUnique|findFirst|findMany/.test(text)) continue;
      const sf = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const ex = node.expression;
          if (
            ts.isPropertyAccessExpression(ex) &&
            FIND_OPS.has(ex.name.text) &&
            ts.isPropertyAccessExpression(ex.expression)
          ) {
            const receiver = ex.expression.getText(sf);
            const isTx =
              receiver.startsWith("tx.") || receiver.includes(".tx.");
            const model = keyMap.get(ex.expression.name.text);
            const arg = node.arguments[0];
            if (model && !isTx && arg && ts.isObjectLiteralExpression(arg)) {
              let joined = false;
              for (const p of arg.properties) {
                if (
                  ts.isPropertyAssignment(p) &&
                  p.name.getText(sf) === "relationLoadStrategy" &&
                  p.initializer.getText(sf).includes("join")
                ) {
                  joined = true;
                }
              }
              if (!joined) {
                const { nodes, hasCount } = countTree(model, arg);
                if (nodes >= 3 || hasCount) {
                  const { line } = sf.getLineAndCharacterOfPosition(
                    node.getStart(sf),
                  );
                  const rel = relative(ROOT, file).split(sep).join("/");
                  found.set(`${rel}:${line + 1}`, `${model}.${ex.name.text}`);
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  }
  return found;
}

loadSchema();

it("every non-transaction read with 3+ relation levels or _count joins or is allowlisted", () => {
  const candidates = scanCandidates();
  const violations = [...candidates.keys()].filter((k) => !(k in ALLOWLIST));
  const stale = Object.keys(ALLOWLIST).filter((k) => !candidates.has(k));
  expect({ violations, stale }).toEqual({ violations: [], stale: [] });
}, 180_000);

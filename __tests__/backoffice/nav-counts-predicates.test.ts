/**
 * Every back-office nav badge counts the SAME `where` as
 * the page it opens. The builders live in lib/backoffice/queue-predicates.ts;
 * this pins that both the badge route and each page's own route use them.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

import {
  disputeListQuerySchema,
  disputeListWhere,
} from "@/lib/backoffice/money-list-filters";
import {
  DEAD_LETTER_EMAIL_WHERE,
  OPEN_BREACH_WHERE,
  OPEN_DISPUTE_WHERE,
} from "@/lib/backoffice/queue-predicates";
import {
  inboxBadgeFilters,
  parseInboxFilters,
} from "@/lib/support/inbox-query";
import { QUEUES } from "@/lib/backoffice/queues";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

const NAV_COUNTS = read("app/api/backoffice/nav-counts/route.ts");

// [the shared name, the page-side file that must use it]
const SHARED: Array<[string, string]> = [
  // The Support inbox list and its badge read the same builders.
  ["inboxBadgeCountReads", "lib/support/case-read.ts"],
  ["PENDING_REPORT_WHERE", "app/api/staff/moderation/reports/route.ts"],
  ["PENDING_EXPERT_VERIFICATION_WHERE", "app/api/admin/verification/route.ts"],
  ["ORG_AWAITING_VERIFICATION_WHERE", "app/api/admin/organizations/route.ts"],
  // The disputes route builds its `where` here.
  ["OPEN_DISPUTE_WHERE", "lib/backoffice/money-list-filters.ts"],
  ["payoutListWhere", "lib/api/operators/payouts.ts"],
  ["OPEN_ERASURE_WHERE", "app/api/admin/erasure-requests/route.ts"],
  ["OPEN_BREACH_WHERE", "app/api/admin/data-breaches/route.ts"],
  ["readRefundNeedsHuman", "app/api/admin/refunds/needs-human/route.ts"],
  ["OPEN_PRODUCT_REPORT_WHERE", "lib/backoffice/products-read.ts"],
  // The Products tab lists products, and its badge and tile count them.
  ["REPORTED_PRODUCT_WHERE", "lib/backoffice/products-read.ts"],
  ["HELD_REFERRAL_WHERE", "app/api/admin/referrals/held/route.ts"],
  ["needsHumanWhere", "lib/backoffice/session-outcomes.ts"],
  ["inboxViewQueueRead", "lib/support/case-read.ts"],
];

describe("nav badges reuse their page's predicate", () => {
  it.each(SHARED)("%s is used by the badge route and %s", (name, page) => {
    expect(NAV_COUNTS).toContain(name);
    expect(read(page)).toContain(name);
  });

  it("the Support badge is the inbox's default view (Needs reply)", () => {
    expect(inboxBadgeFilters("u1")).toEqual(
      parseInboxFilters(() => null, "u1"),
    );
    expect(inboxBadgeFilters("u1").view).toBe("needs-reply");
    const read_ = read("lib/support/case-read.ts");
    expect(read_).toContain("inboxWhere(inboxBadgeFilters(viewerId))");
  });

  it("the Disputes list's default view is the open set the badge counts", () => {
    // The page sends `state=open` when its URL names no state.
    expect(read("components/dashboard/shared/DisputesPage.tsx")).toContain(
      ".transform((value) => value ?? OPEN_DISPUTES_VIEW)",
    );
    const { where } = disputeListWhere(
      disputeListQuerySchema.parse({ state: "open" }),
      { email: true },
    );
    expect(where).toEqual(OPEN_DISPUTE_WHERE);
    expect(read("app/api/admin/disputes/route.ts")).toContain(
      "disputeListWhere(",
    );
  });

  it("the Refunds page's Needs action tab is the list the badge counts", () => {
    // The badge counts the rows `readRefundNeedsHuman` answers; the tab lists
    // them from the one route that reads it, and labels itself with that list's length.
    expect(NAV_COUNTS).toContain("const items = await readRefundNeedsHuman();");
    expect(NAV_COUNTS).toContain("count: items.length");
    expect(
      read("components/dashboard/backoffice/refunds/refund-needs.ts"),
    ).toContain('fetch("/api/admin/refunds/needs-human")');
    const list = read(
      "components/dashboard/backoffice/refunds/RefundsNeedsAction.tsx",
    );
    expect(list).toContain("queryFn: fetchRefundNeeds");
    expect(list).toContain("items.length");
  });

  it("the Compliance badge counts erasures and open breaches, never failed emails", () => {
    expect(OPEN_BREACH_WHERE).toEqual({
      OR: [{ reportedAt: null }, { principalsNotifiedAt: null }],
    });
    expect(NAV_COUNTS).not.toContain("emailOutbox");
  });

  it("the failed-emails queue on System health lists the emails that gave up", () => {
    // Holds, policy/suppression refusals, credential mail a sending stop kept and an
    // invitation over its organisation's daily limit are expected outcomes.
    expect(DEAD_LETTER_EMAIL_WHERE).toEqual({
      status: "DEAD_LETTER",
      OR: [
        { lastError: null },
        {
          lastError: { not: "held:pre-launch" },
          NOT: [
            { lastError: { startsWith: "policy:" } },
            { lastError: { startsWith: "suppressed:" } },
            { lastError: { startsWith: "stopped:" } },
            { lastError: { startsWith: "capped:" } },
          ],
        },
      ],
    });
    expect(read("app/api/admin/failed-emails/route.ts")).toContain(
      "DEAD_LETTER_EMAIL_WHERE",
    );
    expect(read("lib/backoffice/needs-attention.ts")).toContain(
      "OR: [...retryDue(before(now, limitMs)), DEAD_LETTER_EMAIL_WHERE]",
    );
  });

  it("answers private, never-cached counts", () => {
    expect(NAV_COUNTS).toContain('"Cache-Control": "private, no-store"');
    expect(NAV_COUNTS).toContain("prisma.$transaction(");
  });
});

describe("Sessions to decide: Home's tile and the Needs decision tab are one set", () => {
  it("the tile opens Appointments on the Needs decision tab", () => {
    expect(QUEUES.sessions.path).toBe("appointments?tab=needs-decision");
    expect(
      read(
        "components/dashboard/backoffice/appointments/useAppointmentsList.ts",
      ),
    ).toContain('"needs-decision"');
  });

  it("the tile counts the predicate the tab's list and its count read", () => {
    // Home's tile: one aggregate over `needsHumanWhere(now)`.
    expect(NAV_COUNTS).toMatch(/const waiting = needsHumanWhere\(now\);/);
    expect(NAV_COUNTS).toMatch(
      /sessions: \{\s*detail: \(\) =>\s*prisma\.appointmentOccurrence\.aggregate\(\{\s*where: waiting,/,
    );
    // The tab: the queue's own route, whose reader lists and counts that predicate.
    const tab = read(
      "components/dashboard/backoffice/appointments/NeedsDecisionTab.tsx",
    );
    expect(tab).toContain("/api/admin/sessions/needs-human?");
    expect(read("app/api/admin/sessions/needs-human/route.ts")).toContain(
      "readSessionsNeedingHuman(",
    );
    const reader = read("lib/backoffice/session-outcomes.ts");
    expect(reader).toMatch(
      /const where = needsHumanWhere\(now\);\s*const \[rows, total\] = await Promise\.all\(\[\s*prisma\.appointmentOccurrence\.findMany\(\{[^}]*where,[\s\S]*?prisma\.appointmentOccurrence\.count\(\{ where \}\),/,
    );
    // The tab's count is that list's total, not a second definition.
    expect(tab).toMatch(
      /useNeedsDecisionCount[\s\S]*?return first\.data\?\.total;/,
    );
    expect(
      read("components/dashboard/shared/OperatorAppointmentsClient.tsx"),
    ).toContain("useNeedsDecisionCount(canDecide)");
    // The queue opens longest waiting first, the order of the tile's oldest item.
    expect(read("lib/backoffice/needs-human-queue.ts")).toMatch(
      /NEEDS_HUMAN_DEFAULT_SORT: NeedsHumanSort = \{\s*key: "endsAt",\s*dir: "asc",/,
    );
  });
});

/** @vitest-environment node */
/**
 * The published answers about a missed session say what the code does for each
 * kind of booking: which remedy, and what its 14 days count from.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { supportArticles } from "@/app/support/_data/support-content";
import { ALL_FLOWS } from "@/lib/support/flows";
import { CONSULTATION_HOST_NO_SHOW_ANSWER } from "@/lib/support/session-outcome-copy";

/** A source file as one line of prose, for the pages whose words live in markup. */
const prose = (file: string) =>
  readFileSync(join(process.cwd(), file), "utf8")
    .replace(/\s+/g, " ")
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll('\\"', '"');

const refundPolicy = prose("app/(pages)/refund/page.tsx");
const noShowsArticle = supportArticles
  .flatMap((a) => a.sections)
  .find((section) => section.heading === "No-shows");
const expertNeverJoined = ALL_FLOWS.find(
  (f) => f.title === "The expert didn't join",
)?.nodes.expert;

const SURFACES: [string, string | undefined][] = [
  ["the no-shows help article", noShowsArticle?.paragraphs?.join(" ")],
  [
    "the learner's 'expert never showed up' answer",
    expertNeverJoined?.kind === "TERMINAL" ? expertNeverJoined.body : undefined,
  ],
  ["the consultation FAQ answer", CONSULTATION_HOST_NO_SHOW_ANSWER],
  [
    "refund policy 3.5",
    refundPolicy.slice(
      refundPolicy.indexOf("3.5 Voided Sessions"),
      refundPolicy.indexOf("4. Refund Eligibility"),
    ),
  ],
  ["the home page FAQ", prose("components/home/data.ts")],
];

it.each(SURFACES)(
  "%s promises a make-up for a class only, and a voided webinar its refund 14 days after the record is confirmed",
  (_surface, text) => {
    expect(text).toBeTruthy();
    expect(text).not.toMatch(
      /(classes and webinars|class or webinar)[^.]*(make-up|replacement session)/i,
    );
    expect(text).toMatch(/class[^.]*(make-up|replacement session)/i);
    expect(text).toMatch(
      /webinar[^.]*refunded automatically,? 14 days after we confirm/i,
    );
  },
);

it.each(SURFACES)(
  "%s never promises a class refund for a make-up that merely goes unused",
  (_surface, text) => {
    expect(text).not.toMatch(/goes unused/i);
  },
);

const CHOOSE_REFUND =
  'choose "Can\'t make it — refund this session" on your booking before the make-up starts';

it.each(
  SURFACES.filter(([surface]) =>
    [
      "the no-shows help article",
      "the learner's 'expert never showed up' answer",
      "the home page FAQ",
    ].includes(surface),
  ),
)(
  "%s tells a class learner to choose the refund before the make-up starts, and that a missed make-up is not refunded",
  (_surface, text) => {
    expect(text).toContain(CHOOSE_REFUND);
    expect(text).toMatch(/make-up you miss without choosing is not refunded/);
    expect(text).toMatch(
      /no make-up is scheduled within 14 days, (that|the) session is refunded automatically/,
    );
  },
);

it("the consultation answer separates an expert who never joined (refunded after the 48-hour window) from one who left early (refunded 14 days after the confirmation)", () => {
  expect(CONSULTATION_HOST_NO_SHOW_ANSWER).toContain(
    "If your expert never joins a one-to-one consultation, we record it from the call and refund you in full automatically after a 48-hour window from our record, or sooner if you confirm the expert didn't join.",
  );
  expect(CONSULTATION_HOST_NO_SHOW_ANSWER).toContain(
    "If your expert joins but leaves early or misses too much of the session for it to count, we record it as cut short; that is confirmed after the same 48-hour window, or sooner if you confirm it, and the full refund follows automatically 14 days after the confirmation.",
  );
  // The 48-hour refund is never promised for a session the expert was partly in.
  expect(CONSULTATION_HOST_NO_SHOW_ANSWER).not.toContain(
    "isn't there for enough",
  );
});

const between = (from: string, to: string) =>
  refundPolicy.slice(refundPolicy.indexOf(from), refundPolicy.indexOf(to));
const platformIssues = between(
  "8.1 Platform Technical Issues",
  "8.2 User-Side",
);
const eligibleForRefund = between("4.1 Eligible for Refund", "4.2");
const voidedSessions = between("3.5 Voided Sessions", "4. Refund Eligibility");

describe("refund policy 8.1, a session lost to a platform outage", () => {
  it("gives a consultation the incident rebook, then the full refund", () => {
    expect(platformIssues).toContain(
      "when we declare a platform incident, you can rebook the session free within 48 hours of that declaration, into a slot up to 30 days away; if you don't rebook, we refund you in full automatically.",
    );
    expect(platformIssues).toContain(
      "For an outage we have not declared, the booking is refunded in full automatically 14 days after we confirm what we recorded",
    );
  });

  it("tells a class learner to ask for the refund before the make-up starts, and says what happens if they do not", () => {
    expect(platformIssues).toContain(
      "Class: the host can schedule a free make-up session within 14 days. If you can't make it, ask for the refund yourself: once a make-up is scheduled, choose \"Can't make it — refund this session\" on your booking before the make-up starts, and that session is refunded. If you don't ask and the make-up goes ahead, that session is not refunded, even if you miss the make-up. If no make-up is scheduled in 14 days, that session is refunded automatically",
    );
  });

  it("names the button the class learner presses exactly as the booking page labels it", () => {
    const controls = prose(
      "components/appointments/detail/ClassSessionControls.tsx",
    );
    expect(controls).toContain("Can't make it — refund this session");
  });

  it("never promises a class refund for a make-up that is merely missed or unused", () => {
    for (const text of [platformIssues, eligibleForRefund, voidedSessions]) {
      expect(text).not.toMatch(/make-up (goes unused|isn't taken)/i);
      expect(text).not.toMatch(/you can skip it/i);
    }
    expect(eligibleForRefund).toContain(
      "you ask for the refund before a class's make-up starts, or no class make-up is scheduled within 14 days (a make-up you simply miss is not refunded)",
    );
    expect(voidedSessions).toContain(
      "If you don't ask and the make-up goes ahead, that session is not refunded, even if you miss the make-up. If no make-up is scheduled within 14 days, that session is refunded automatically.",
    );
  });

  it("gives a webinar seat a full refund started at once for a declared incident and 14 days after the void is confirmed otherwise, with the bank's extra days after both", () => {
    expect(platformIssues).toContain(
      "Webinar: a webinar has no make-up, and each seat is refunded in full, automatically. When we declare a platform incident, we start the refund at once, with no 14-day wait: our next settlement run after the declaration starts it. For a session voided without a declared incident, we start the refund 14 days after we confirm the void, not before. In both cases your bank then needs a few more working days to show the money (see 5.2)",
    );
    expect(platformIssues).not.toMatch(/within 14 days of our confirming/i);
  });

  it("puts a plan session back in the plan and moves its end 7 days after a declared incident", () => {
    expect(platformIssues).toContain(
      "Subscription: the session goes back in your plan, and after a platform incident we declare, your plan's end date also moves 7 days later.",
    );
  });

  it("counts only seats held before the session started", () => {
    expect(platformIssues).toContain(
      "A seat counts for a voided session only if it was held before that session started",
    );
  });

  it("never offers a webinar a make-up, here or in 4.1", () => {
    for (const text of [platformIssues, eligibleForRefund]) {
      expect(text).not.toMatch(
        /(classes and webinars|class or webinar)[^.]*(make-up|replacement session)/i,
      );
    }
    expect(platformIssues).not.toMatch(/webinar[^.]*offer[^.]*make-up/i);
    expect(eligibleForRefund).toContain(
      "a webinar session is voided (a webinar has no make-up)",
    );
  });
});

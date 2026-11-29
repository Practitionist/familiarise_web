/** @jest-environment node */
/**
 * The published answers about a missed session say what the code does for each
 * kind of booking: which remedy, and what its 14 days count from.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { supportArticles } from "@/app/support/_data/support-content";
import { ALL_FLOWS } from "@/lib/support/flows";
import { CONSULTATION_HOST_NO_SHOW_ANSWER } from "@/lib/support/session-outcome-copy";

/** A source file as one line of prose, for the pages whose words live in markup. */
const prose = (file: string) =>
  readFileSync(join(process.cwd(), file), "utf8")
    .replace(/\s+/g, " ")
    .replaceAll("&apos;", "'");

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

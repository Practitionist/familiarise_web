"use client";

import {
  PLATFORM_DEFAULT_TERMS,
  computeRefundPct,
  eventRefundWindowHours,
  type CancellationPolicyTerms,
} from "@/lib/payments/operations/cancellation-policy";
import { formatInViewerZone, type ViewerZone } from "@/lib/time/viewer-zone";
import { CANCEL_FREEZE_BEFORE_START_MS } from "@/lib/booking/session-window";
import { cn } from "@/utils/tailwind";

/**
 * The refund rule, at the moment the buyer can still act on it. A webinar seat
 * has the plan's own window; a class and a 1:1 booking are priced on the ladder
 * in `PLATFORM_DEFAULT_TERMS`, which the quote itself falls back to, so the rows
 * cannot promise a figure the charge would not use.
 */

/** Cancelling closes shortly before the start (`CANCEL_FREEZE_BEFORE_START_MS`). */
export const CANCEL_FREEZE_LINE = `Cancelling closes ${CANCEL_FREEZE_BEFORE_START_MS / 60_000} minutes before a session starts.`;

/** What pays for this purchase, and so where a refund of it goes. */
export type PurchaseFunding =
  | { kind: "gateway" }
  | { kind: "credits" }
  /** Part credits, part paid now: a refund returns to both in the same proportion. */
  | { kind: "split" }
  | { kind: "organization"; name?: string | null };

/** Read from the amounts the page priced: the credits switch can be on with no credit applied. */
export function purchaseFundingOf(priced: {
  organizationId: string | null;
  toPayPaise: number;
  creditsAppliedPaise: number;
}): PurchaseFunding {
  if (priced.organizationId) return { kind: "organization", name: null };
  if (priced.creditsAppliedPaise <= 0) return { kind: "gateway" };
  return { kind: priced.toPayPaise > 0 ? "split" : "credits" };
}

/** 24 → "24 hours", 72 → "3 days", 0 → "no notice". */
export function noticePhrase(hoursBefore: number): string {
  if (hoursBefore <= 0) return "no notice";
  if (hoursBefore < 24)
    return `${hoursBefore} hour${hoursBefore === 1 ? "" : "s"}`;
  // Days only from three up: "cancel at least 1 day before" is less immediate
  // than "24 hours before", and 24 is the single most common rung on the
  // platform ladder. A buyer reading this is checking a deadline.
  if (hoursBefore < 72) return `${hoursBefore} hours`;
  const days = hoursBefore / 24;
  return Number.isInteger(days)
    ? `${days} day${days === 1 ? "" : "s"}`
    : `${hoursBefore} hours`;
}

/** "100%", "50%", "0%" — a whole number stays whole, 12.5 does not become 13. */
function pctPhrase(refundPct: number): string {
  return `${Number.isInteger(refundPct) ? refundPct : Number(refundPct.toFixed(2))}%`;
}

/** One rung: how early the buyer cancels, and what comes back. */
export interface CancellationRow {
  when: string;
  back: string;
}

function backPhrase(refundPct: number): string {
  if (refundPct === 100) return "All of it back";
  if (refundPct === 50) return "Half back";
  if (refundPct === 0) return "Nothing back";
  return `${pctPhrase(refundPct)} back`;
}

/** "2 to 24 hours"; the unit is said once when both ends share it. */
function between(from: number, to: number): string {
  const low = noticePhrase(from);
  const high = noticePhrase(to);
  const unit = " hours";
  return low.endsWith(unit) && high.endsWith(unit)
    ? `${low.slice(0, -unit.length)} to ${high}`
    : `${low} to ${high}`;
}

/** The terms' ladder as rows, most notice first. */
export function ladderRows(terms: CancellationPolicyTerms): CancellationRow[] {
  const descending = [...terms.tiers].sort(
    (a, b) => b.hoursBefore - a.hoursBefore,
  );
  return descending.map((tier, index) => {
    const above = descending[index - 1];
    let when: string;
    if (!above) {
      when =
        tier.hoursBefore === 0
          ? "Any notice"
          : `${noticePhrase(tier.hoursBefore)} or more`;
    } else if (tier.hoursBefore === 0) {
      when = `Less than ${noticePhrase(above.hoursBefore)}`;
    } else {
      when = between(tier.hoursBefore, above.hoursBefore);
    }
    return { when, back: backPhrase(tier.refundPct) };
  });
}

/** At purchase no time is agreed, so the notice is effectively infinite. */
function beforeAgreedLine(terms: CancellationPolicyTerms): string {
  const pct = computeRefundPct(terms, Number.POSITIVE_INFINITY, false);
  const share = pct === 100 ? "all of it" : `${pctPhrase(pct)} of it`;
  return `Before a time is agreed, ${share} comes back.`;
}

/**
 * The next boundary UP from `hoursUntilStart`: the number of hours of notice
 * that would move the buyer onto a better rung, and what that rung is worth.
 *
 * Null at the top of the ladder — there is nothing left to wait for. This is the
 * figure the audit called "the hours-until figure at the next tier boundary", and
 * it is the only part of the ladder that is a live number rather than a table:
 * everything else is what the policy says, this is what YOUR booking would get
 * right now.
 */
export function nextTierBoundary(
  terms: CancellationPolicyTerms,
  hoursUntilStart: number | null,
): { hoursBefore: number; refundPct: number; hoursToWait: number } | null {
  if (hoursUntilStart === null) return null;
  const nowPct = computeRefundPct(terms, hoursUntilStart, false);
  const better = terms.tiers
    .filter(
      (tier) => tier.refundPct > nowPct && tier.hoursBefore > hoursUntilStart,
    )
    .sort((a, b) => a.hoursBefore - b.hoursBefore)[0];
  if (!better) return null;
  return {
    hoursBefore: better.hoursBefore,
    refundPct: better.refundPct,
    hoursToWait: better.hoursBefore - hoursUntilStart,
  };
}

/**
 * Which rail sentence to print — the outcomes `refundRailLine` distinguishes,
 * and the split one, said before there is anything to refund.
 */
export function purchaseRailLine(
  funding: PurchaseFunding,
  eventKind: "class" | "webinar" | "individual",
): string {
  if (funding.kind === "credits") {
    return "Any refund goes back to your referral credit balance, not to a card.";
  }
  if (funding.kind === "organization") {
    return `Any refund returns to ${
      funding.name || "your organisation"
    }'s balance — nothing is charged back to a card.`;
  }
  if (funding.kind === "split") {
    const refund =
      eventKind === "individual" ? "Any refund" : "Any refund for this seat";
    return `${refund} is split the way you paid: the part paid by card or UPI reaches your original payment method in 5–7 working days, and the part paid with credits goes back to your referral credit balance.`;
  }
  return eventKind === "individual"
    ? "Any refund reaches your original payment method in 5–7 working days."
    : "Any refund for this seat reaches your original payment method in 5–7 working days.";
}

export interface CancellationPolicyNoteProps {
  /** Which mechanism governs this purchase. */
  eventKind: "class" | "webinar" | "individual";
  /** The plan's own refund window, hours (webinar only). */
  eventWindowHours?: number | null;
  /** The seat's frozen snapshot, which wins over the plan's value. */
  eventWindowSnapshotHours?: number | null;
  /** Start of the next session — what the event window is measured back from. */
  eventStartsAt?: Date | string | null;
  /** What pays for this purchase, from the amounts priced on this page. */
  funding: PurchaseFunding;
  /** Named org, when one is paying, so the rail sentence can name it. */
  organizationName?: string | null;
  /** Terms override; defaults to the platform ladder the quote itself falls back to. */
  terms?: CancellationPolicyTerms;
  /** Resolved viewer zone, for the webinar's deadline. */
  viewerZone: ViewerZone;
  className?: string;
}

export interface CancellationCopy {
  heading: string;
  /** What the rows are counted from. */
  intro?: string;
  rows: CancellationRow[];
  lines: string[];
}

/**
 * Pure half: everything the note says, as strings. Exported so the copy can be
 * pinned without mounting a component.
 */
export function purchaseCancellationCopy(props: {
  eventKind: CancellationPolicyNoteProps["eventKind"];
  eventWindowHours?: number | null;
  eventWindowSnapshotHours?: number | null;
  eventStartsAt?: Date | string | null;
  funding: PurchaseFunding;
  organizationName?: string | null;
  terms?: CancellationPolicyTerms;
  /** The viewer's zone, for the webinar's deadline. */
  zone?: string;
  now?: number;
}): CancellationCopy {
  const terms = props.terms ?? PLATFORM_DEFAULT_TERMS;
  const now = props.now ?? Date.now();
  const start = props.eventStartsAt ? new Date(props.eventStartsAt) : null;
  const hoursUntil = start ? (start.getTime() - now) / 3_600_000 : null;

  if (props.eventKind === "individual") {
    const lines = [beforeAgreedLine(terms), CANCEL_FREEZE_LINE];
    // A 1:1 checkout can already carry a chosen slot (`?startsAt=`), and then
    // the ladder is also a figure: what this booking returns right now.
    if (hoursUntil !== null) {
      const nowPct = computeRefundPct(terms, hoursUntil, false);
      const next = nextTierBoundary(terms, hoursUntil);
      const current = `For the time you have picked, cancelling now returns ${pctPhrase(nowPct)}.`;
      lines.push(
        next
          ? `${current} Cancelling ${Math.ceil(next.hoursToWait)} h earlier instead would return ${pctPhrase(next.refundPct)}.`
          : current,
      );
    }
    // The one asymmetry the buyer cannot infer from a ladder of their own
    // cancellation: the expert changing the booking is always fully refunded.
    lines.push(
      "If your expert moves or ends the booking, you are refunded in full.",
    );
    return {
      heading: "If you cancel",
      intro: "After a time is agreed, by how much notice you give:",
      rows: ladderRows(terms),
      lines,
    };
  }

  if (props.eventKind === "class") {
    return {
      heading: "If you leave this class",
      intro:
        "Leave any time. For each session you have left, by how early you leave:",
      rows: ladderRows(terms),
      lines: ["Sessions already held are not refunded."],
    };
  }

  const heading = "If you cancel this seat";
  const windowHours = eventRefundWindowHours(
    props.eventWindowSnapshotHours,
    props.eventWindowHours,
  );
  if (!start || !props.zone) {
    const window = noticePhrase(windowHours);
    return {
      heading,
      rows: [
        { when: `${window} or more before it starts`, back: "All of it back" },
        { when: `Less than ${window} before it starts`, back: "Nothing back" },
      ],
      lines: [],
    };
  }
  const until = new Date(start.getTime() - windowHours * 3_600_000);
  // Labelled, so the deadline names its zone beside any other time.
  const deadline = formatInViewerZone(
    until,
    props.zone,
    "EEE d MMM, h:mm a zzz",
  );
  if (until.getTime() <= now) {
    return {
      heading,
      rows: [],
      lines: [
        `Free cancellation ended ${deadline}; a seat can no longer be refunded.`,
      ],
    };
  }
  return {
    heading,
    rows: [
      { when: `Until ${deadline}`, back: "All of it back" },
      { when: "After that", back: "Nothing back" },
    ],
    lines: [],
  };
}

/** The note itself: the rule as rows, then what else holds and where money returns. */
export function CancellationPolicyNote({
  eventKind,
  eventWindowHours,
  eventWindowSnapshotHours,
  eventStartsAt,
  funding,
  organizationName,
  terms,
  viewerZone,
  className,
}: Readonly<CancellationPolicyNoteProps>) {
  const copy = purchaseCancellationCopy({
    eventKind,
    eventWindowHours,
    eventWindowSnapshotHours,
    eventStartsAt,
    funding,
    organizationName,
    terms,
    zone: viewerZone.zone,
  });

  return (
    <div className={cn("grid gap-2 text-sm", className)}>
      <p className="text-base font-semibold text-foreground">{copy.heading}</p>
      {copy.intro && <p className="text-muted-foreground">{copy.intro}</p>}
      {copy.rows.length > 0 && (
        <dl className="grid gap-1">
          {copy.rows.map((row) => (
            <div key={row.when} className="flex justify-between gap-4">
              <dt className="text-muted-foreground">{row.when}</dt>
              <dd className="text-right">{row.back}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="text-muted-foreground">
        {[...copy.lines, purchaseRailLine(funding, eventKind)].map((line) => (
          <span key={line} className="block">
            {line}
          </span>
        ))}
      </p>
      {funding.kind === "organization" ? (
        <p className="text-muted-foreground">
          {(organizationName || "Your organisation") +
            "'s own cancellation policy applies to the bookings it funds."}
        </p>
      ) : null}
    </div>
  );
}

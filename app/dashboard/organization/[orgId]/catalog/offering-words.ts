/** Offerings in words: what each is, when it runs, and whether people can buy it. */
import type { Tone } from "@/lib/ui/tone";
import { counted } from "../billing/billing-words";
import type { Offering, OfferingKind, OfferingState } from "./offerings-api";

export const KIND_WORDS: Record<OfferingKind, { one: string; many: string }> = {
  webinar: { one: "Webinar", many: "Webinars" },
  class: { one: "Class", many: "Classes" },
  product: { one: "Product", many: "Products" },
  consultation: { one: "One-to-one call", many: "One-to-one calls" },
  mentorship: { one: "Mentorship", many: "Mentorships" },
};

export const STATE_WORDS: Record<OfferingState, { label: string; tone: Tone }> =
  {
    "on-sale": { label: "On sale", tone: "success" },
    untimed: { label: "Needs times", tone: "caution" },
    draft: { label: "Draft", tone: "caution" },
    closed: { label: "Sales closed", tone: "neutral" },
    over: { label: "Finished", tone: "neutral" },
    "off-sale": { label: "Off sale", tone: "neutral" },
    "taken-down": { label: "Taken down by us", tone: "critical" },
  };

/** On sale first, then what needs work, then what is over. */
const ORDER: OfferingState[] = [
  "on-sale",
  "untimed",
  "draft",
  "taken-down",
  "closed",
  "over",
  "off-sale",
];

export const inOrder = (offerings: Offering[]): Offering[] =>
  [...offerings].sort(
    (a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state),
  );

/** When a webinar or class next runs; null for everything else. */
export function whenItRuns(
  o: Offering,
  format: (at: string, pattern: string) => string,
): string | null {
  const { facts } = o;
  if (!facts || o.state === "over" || o.state === "off-sale") return null;
  if (!facts.nextAt || !facts.startsAt) return "no time yet";
  if (facts.groups > 1) {
    return `${facts.groups} groups, next on ${format(facts.nextAt, "d MMMM")}`;
  }
  if (o.kind === "webinar") return format(facts.nextAt, "EEE d MMMM, h:mm a");
  const sessions = o.sessions ? counted(o.sessions, "session") : "sessions";
  return facts.startsAt === facts.nextAt
    ? `${sessions} from ${format(facts.startsAt, "d MMMM")}`
    : `${sessions}, next on ${format(facts.nextAt, "d MMMM")}`;
}

/** The small line under the price: places taken, or buyers. */
export function howFull(o: Offering): string | null {
  if (o.product) return counted(o.product.buyers, "buyer");
  const runs = o.state === "on-sale" || o.state === "closed";
  if (!o.facts?.nextAt || !runs || o.facts.seats === null) return null;
  return `${o.facts.seatsTaken} of ${o.facts.seats} places`;
}

/** What taking it off sale does to the people who already have it. */
export function offSaleMeans(o: Offering): string {
  if (o.product) {
    return o.product.buyers > 0
      ? `Nobody new can buy it. ${o.product.buyers === 1 ? "The person who bought it keeps" : `The ${o.product.buyers} people who bought it keep`} their files.`
      : "Nobody can buy it. You can put it back at any time.";
  }
  const people = o.facts?.people ?? 0;
  if (people > 0) {
    return `Nobody new can join. ${people === 1 ? "The person already on it keeps" : `The ${people} people already on it keep`} their sessions.`;
  }
  return "Nobody can book it. Sessions already booked still happen, and you can put it back at any time.";
}

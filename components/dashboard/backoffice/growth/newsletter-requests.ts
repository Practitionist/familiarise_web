import { NewsletterMailingListMemberSource } from "@prisma/client";
import { z } from "zod";

import {
  BROADCAST_ROLES,
  type BroadcastAudience,
} from "@/lib/newsletter/broadcast-audience";
import { humanizeEnum } from "@/lib/ui/tone";

export const NEWSLETTER_API = "/api/admin/newsletter";

export type BroadcastRole = (typeof BROADCAST_ROLES)[number];

export const ROLE_LABELS: Record<BroadcastRole, string> = {
  LEARNER: "Learners",
  EXPERT: "Experts",
  NO_ACCOUNT: "People with no account",
};

/** `POST /api/admin/newsletter/broadcast` with `mode: "render"`. */
export const renderedMessageSchema = z.object({ html: z.string() });

const refusalSchema = z.object({ error: z.string() });

/** Posts to the broadcast route and parses its answer; a refusal throws with the route's copy. */
export async function postBroadcast<S extends z.ZodTypeAny>(
  body: unknown,
  schema: S,
): Promise<z.infer<S>> {
  const response = await fetch(`${NEWSLETTER_API}/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const refusal = refusalSchema.safeParse(payload);
    throw new Error(
      refusal.success
        ? refusal.data.error
        : "That didn’t go through. Try again.",
    );
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new Error("We could not read the answer.");
  return parsed.data;
}

/** The audience the compose controls describe; an unset control narrows nothing. */
export function toAudience(
  sources: NewsletterMailingListMemberSource[],
  tags: string,
  role: string,
): BroadcastAudience {
  const tagList = tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  const chosenRole = BROADCAST_ROLES.find((value) => value === role);
  return {
    ...(sources.length > 0 ? { sources } : {}),
    ...(tagList.length > 0 ? { tags: tagList } : {}),
    ...(chosenRole ? { role: chosenRole } : {}),
  };
}

/** The audience in words, e.g. "Experts, signed up through Footer, tagged beta or india". */
export function describeAudience(audience: BroadcastAudience): string {
  const parts: string[] = [];
  if (audience.role) parts.push(ROLE_LABELS[audience.role]);
  if (audience.sources?.length) {
    parts.push(
      `signed up through ${audience.sources.map(humanizeEnum).join(" or ")}`,
    );
  }
  if (audience.tags?.length) {
    parts.push(`tagged ${audience.tags.join(" or ")}`);
  }
  if (parts.length === 0) return "Every confirmed subscriber";
  const [first, ...rest] = parts;
  const lead = audience.role ? first : `Subscribers ${first}`;
  return [lead, ...rest].join(", ");
}

const count = (value: number) => value.toLocaleString("en-IN");

/** "1,240 confirmed, 86 pending, 31 unsubscribed", with the bounced count only when there is one. */
export function subscriberLine(stats: {
  SUBSCRIBED: number;
  PENDING: number;
  UNSUBSCRIBED: number;
  BOUNCED: number;
}): string {
  const parts = [
    `${count(stats.SUBSCRIBED)} confirmed`,
    `${count(stats.PENDING)} not confirmed yet`,
    `${count(stats.UNSUBSCRIBED)} unsubscribed`,
  ];
  if (stats.BOUNCED > 0) parts.push(`${count(stats.BOUNCED)} bounced`);
  return parts.join(", ");
}

/** "1 person" or "1,240 people". */
export const people = (n: number): string =>
  n === 1 ? "1 person" : `${count(n)} people`;

/** Why the email job skipped a recipient, in the screen's words; an unknown code shows as it is. */
export function skipReasonLabel(reason: string): string {
  if (reason.startsWith("suppressed:")) return "suppressed";
  const labels: Record<string, string> = {
    "not_subscribed:UNSUBSCRIBED": "unsubscribed",
    "not_subscribed:BOUNCED": "bounced",
    "not_subscribed:PENDING": "not confirmed",
    no_marketing_consent: "didn’t agree to marketing",
    "held:pre-launch": "held back by our email settings",
    "policy:newsletter_consent_withdrawn": "left the list",
    "policy:recipient_erased": "account erased",
  };
  return labels[reason] ?? reason;
}

/** "3 queued · 120 sent · 4 skipped (3 unsubscribed, 1 suppressed) · 1 failed", and "· 1 unconfirmed" when any. */
export function campaignCountsLine(campaign: {
  queued: number;
  sent: number;
  failed: number;
  unconfirmed: number;
  skipped: { reason: string; count: number }[];
}): string {
  const byLabel = new Map<string, number>();
  for (const { reason, count: n } of campaign.skipped) {
    const label = skipReasonLabel(reason);
    byLabel.set(label, (byLabel.get(label) ?? 0) + n);
  }
  const skipped = [...byLabel.values()].reduce((sum, n) => sum + n, 0);
  const reasons = [...byLabel]
    .map(([label, n]) => `${count(n)} ${label}`)
    .join(", ");
  return [
    `${count(campaign.queued)} waiting`,
    `${count(campaign.sent)} sent`,
    skipped > 0 ? `${count(skipped)} skipped (${reasons})` : "0 skipped",
    `${count(campaign.failed)} failed`,
    ...(campaign.unconfirmed
      ? [`${count(campaign.unconfirmed)} not known`]
      : []),
  ].join(" · ");
}

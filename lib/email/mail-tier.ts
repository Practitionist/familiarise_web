/**
 * Mail tiers and quota reserves. Every message falls into one of four tiers
 * by properties it already has, and a tier stops at its share of each Resend
 * quota window that has a limit, the least important first, so mail that
 * signs people in keeps the last of the quota.
 */
import type { Prisma } from "@prisma/client";
import {
  CAMPAIGN_EMAIL_TYPE,
  CAMPAIGN_REF_PREFIX,
} from "@/lib/newsletter/campaign-ref";
import { carriesCredential, CREDENTIAL_EMAIL_TYPES } from "./classify";

export const MAIL_TIERS = [
  "SIGN_IN",
  "REQUIRED",
  "OPTIONAL",
  "CAMPAIGN",
] as const;
export type MailTier = (typeof MAIL_TIERS)[number];

/** Percent of a window's quota at which a tier stops; a lower tier always stops first. */
export const TIER_LINE_PERCENT: Readonly<Record<MailTier, number>> = {
  CAMPAIGN: 50,
  OPTIONAL: 80,
  REQUIRED: 95,
  SIGN_IN: 100,
};

/** The first line of a window: crossing it is announced, once per window. */
export const FIRST_LINE_PERCENT = TIER_LINE_PERCENT.CAMPAIGN;

/** What decides a message's tier: a credential, a campaign, then whether the person can switch it off. */
export interface TierInput {
  emailType: string;
  deliveryCategory?: string | null;
  entityRef?: string | null;
}

export function mailTier(message: TierInput): MailTier {
  if (carriesCredential(message.emailType)) return "SIGN_IN";
  if (
    message.emailType === CAMPAIGN_EMAIL_TYPE ||
    message.entityRef?.startsWith(CAMPAIGN_REF_PREFIX)
  ) {
    return "CAMPAIGN";
  }
  return message.deliveryCategory ? "OPTIONAL" : "REQUIRED";
}

const notCredential = { emailType: { notIn: [...CREDENTIAL_EMAIL_TYPES] } };
const campaign: Prisma.EmailOutboxWhereInput = {
  OR: [
    { emailType: CAMPAIGN_EMAIL_TYPE },
    { entityRef: { startsWith: CAMPAIGN_REF_PREFIX } },
  ],
};
// Spelled out, not NOT(campaign): SQL's NOT drops a row whose entityRef is null.
const notCampaign: Prisma.EmailOutboxWhereInput = {
  emailType: { not: CAMPAIGN_EMAIL_TYPE },
  OR: [
    { entityRef: null },
    { NOT: { entityRef: { startsWith: CAMPAIGN_REF_PREFIX } } },
  ],
};

/** The outbox rows of a held tier, by the same rule as {@link mailTier}; credential mail is never held. */
export const HELD_TIER_WHERE: Readonly<
  Record<Exclude<MailTier, "SIGN_IN">, Prisma.EmailOutboxWhereInput>
> = {
  CAMPAIGN: { AND: [notCredential, campaign] },
  OPTIONAL: {
    AND: [notCredential, notCampaign, { deliveryCategory: { not: null } }],
  },
  REQUIRED: {
    AND: [notCredential, notCampaign, { deliveryCategory: null }],
  },
};

/** Held mail is released in tier order: each lower tier this much after the one above it. */
export const TIER_RELEASE_STAGGER_MS = 1_000;

const RELEASE_RANK: Readonly<Record<MailTier, number>> = {
  SIGN_IN: 0,
  REQUIRED: 0,
  OPTIONAL: 1,
  CAMPAIGN: 2,
};

/** When mail of `tier` held until `at` becomes due again. */
export function tierReleaseAt(tier: MailTier, at: Date): Date {
  return new Date(at.getTime() + RELEASE_RANK[tier] * TIER_RELEASE_STAGGER_MS);
}

export type QuotaWindowName = "daily" | "monthly";

/** A usage read's limits are in force this long after it; then the limits an admin set are. */
export const READ_LIMIT_CURRENT_MS = 24 * 60 * 60_000;

export interface QuotaWindow {
  used: number | null;
  /** Sign-in slots admitted requests hold; lower tiers count them as used, so none eats a held slot. */
  reserved?: number;
  limit: number | null;
  /** When the window resets; past it, its numbers hold nothing until they are read again. */
  resetsAt: Date | null;
}

export type QuotaUsage = Readonly<Record<QuotaWindowName, QuotaWindow>>;

export interface TierHold {
  tier: MailTier;
  window: QuotaWindowName;
  used: number;
  limit: number;
  /** When the binding window resets; null when its reset instant is not known yet. */
  until: Date | null;
}

/**
 * Whether `tier` is held now: by the window, among those with a limit and
 * still current, whose usage is at or past the tier's line and resets last; a
 * window whose reset is unknown counts as resetting last. `until` is never
 * before a known reset of any window that holds it. A window with no limit
 * holds nothing.
 */
export function tierHold(
  tier: MailTier,
  usage: QuotaUsage,
  now: Date,
): TierHold | null {
  let hold: TierHold | null = null;
  let latestKnown: Date | null = null;
  for (const window of ["daily", "monthly"] as const) {
    const { used, limit, resetsAt } = usage[window];
    if (used === null || limit === null) continue;
    if (resetsAt !== null && resetsAt <= now) continue;
    const counted =
      tier === "SIGN_IN" ? used : used + (usage[window].reserved ?? 0);
    if (counted * 100 < TIER_LINE_PERCENT[tier] * limit) continue;
    if (resetsAt !== null && (latestKnown === null || resetsAt > latestKnown)) {
      latestKnown = resetsAt;
    }
    const later =
      hold === null ||
      resetsAt === null ||
      (hold.until !== null && resetsAt > hold.until);
    if (later) hold = { tier, window, used, limit, until: resetsAt };
  }
  return hold && { ...hold, until: hold.until ?? latestKnown };
}

/** The tiers held now, most important first. */
export function heldTiers(usage: QuotaUsage, now: Date): MailTier[] {
  return MAIL_TIERS.filter((tier) => tierHold(tier, usage, now) !== null);
}

/**
 * Newsletter subscription service.
 *
 * Double opt-in: a signup lands as PENDING and only becomes SUBSCRIBED after
 * the confirm link is clicked. Nothing here throws on a bad email or a repeat
 * signup — the public route must stay enumeration-safe, so callers get a
 * result object and render the same copy either way.
 */

import * as Sentry from "@sentry/nextjs";
import {
  Prisma,
  NewsletterMailingListMemberSource,
  NewsletterMailingListMemberStatus,
} from "@prisma/client";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { UNSETTLED } from "@/lib/retry/provider-window";
import { canSignLinks } from "@/lib/auth/link-signing";
import {
  EMAIL_BUDGET_MS,
  prepareNewsletterWelcomeEmail,
  sendNewsletterConfirmEmail,
  stageNewsletterWelcomeEmail,
} from "@/lib/email";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  purposeCodeAliases,
  PURPOSE_CODES,
} from "@/lib/compliance/purpose-codes";
import type { BroadcastAudience } from "./broadcast-audience";
import { verifyConfirmToken, verifyUnsubscribeToken } from "./tokens";
import {
  hashIp,
  lockNewsletterRows,
  newsletterSubjectId,
  normalizeNewsletterEmail,
  recordNewsletterConsent,
  withdrawNewsletterConsent,
} from "./consent-link";

export type SubscribeInput = {
  email: string;
  name?: string | null;
  source?: NewsletterMailingListMemberSource;
  tags?: string[];
  /** The signed-in account; the row is linked only when it owns the submitted address. */
  sessionUser?: { id: string; email: string; emailVerified: boolean } | null;
  /** Raw request IP — hashed before it touches the database. */
  ip?: string | null;
  userAgent?: string | null;
};

export type SubscribeResult =
  | { outcome: "CONFIRMATION_SENT" }
  | { outcome: "ALREADY_SUBSCRIBED" }
  /** Row is on the list as PENDING but the confirmation could not be sent. */
  | { outcome: "CONFIRMATION_FAILED" };

/**
 * One confirmation mail per pending address per hour, the window of the
 * signup route's per-IP limiter; the link it carries lives for 48 hours.
 */
export const SIGNUP_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * Upsert the address into the list and send a confirmation.
 *
 * A previously unsubscribed address goes back to PENDING rather than straight
 * to SUBSCRIBED: re-consent has to be a fresh click, not a side effect of
 * someone re-entering an address.
 */
export async function subscribe(
  input: SubscribeInput,
): Promise<SubscribeResult> {
  const email = normalizeNewsletterEmail(input.email);
  const now = new Date();
  const owner = input.sessionUser;
  const userId =
    owner?.emailVerified && normalizeNewsletterEmail(owner.email) === email
      ? owner.id
      : null;

  // Checked before the membership lookup, deliberately. If this ran after the
  // ALREADY_SUBSCRIBED short-circuit, a signing outage would answer 200 for
  // subscribed addresses and fail for everyone else — letting a caller probe
  // membership by status code. Config health must not depend on the address.
  if (!canSignLinks()) {
    Sentry.captureMessage("newsletter signing key unavailable", {
      level: "error",
      tags: { subsystem: "newsletter" },
    });
    return { outcome: "CONFIRMATION_FAILED" };
  }

  const existing = await prisma.newsletterMailingListMember.findUnique({
    where: { email },
    select: { status: true },
  });

  if (existing?.status === NewsletterMailingListMemberStatus.SUBSCRIBED) {
    return { outcome: "ALREADY_SUBSCRIBED" };
  }

  const consent = {
    consentIpHash: hashIp(input.ip),
    consentUserAgent: input.userAgent?.slice(0, 500) ?? null,
  };

  await prisma.newsletterMailingListMember.upsert({
    where: { email },
    create: {
      email,
      name: input.name ?? null,
      status: NewsletterMailingListMemberStatus.PENDING,
      source: input.source ?? NewsletterMailingListMemberSource.FOOTER,
      tags: input.tags ?? [],
      userId,
      ...consent,
    },
    update: {
      status: NewsletterMailingListMemberStatus.PENDING,
      unsubscribedAt: null,
      confirmedAt: null,
      // A re-signup from a different surface retags the row; the original
      // source is not worth preserving once someone opts in again.
      ...(input.source ? { source: input.source } : {}),
      ...(input.name ? { name: input.name } : {}),
      ...(userId ? { userId } : {}),
      ...consent,
    },
  });

  // Only this compare-and-set writes the claim (confirming clears it), so concurrent signups mail once.
  const { count: claimed } =
    await prisma.newsletterMailingListMember.updateMany({
      where: {
        email,
        status: NewsletterMailingListMemberStatus.PENDING,
        OR: [
          { confirmationSentAt: null },
          {
            confirmationSentAt: {
              lte: new Date(now.getTime() - SIGNUP_COOLDOWN_MS),
            },
          },
        ],
      },
      data: { confirmationSentAt: now },
    });
  if (claimed === 0) return { outcome: "CONFIRMATION_SENT" };

  const sent = await sendNewsletterConfirmEmail({
    email,
    name: input.name ?? null,
    issuedAt: now.getTime(),
  });

  if (!sent.success) {
    // A confirmation still waiting in the outbox goes out through the relay, so it keeps the claim.
    const queued = await prisma.emailOutbox.count({
      where: {
        entityRef: `newsletter:${email}`,
        emailType: "NEWSLETTER_CONFIRM",
        status: UNSETTLED,
      },
    });
    if (queued > 0) return { outcome: "CONFIRMATION_SENT" };
    // No deliverable confirmation exists, so the next signup may send.
    await prisma.newsletterMailingListMember.updateMany({
      where: { email, confirmationSentAt: now },
      data: { confirmationSentAt: null },
    });
    // The row is written and the address is on the list; only the email
    // failed. Report it rather than claiming a confirmation went out — the
    // member is otherwise stuck at PENDING with no way to advance.
    // The reason is carried through so every failure isn't one flat warning;
    // neither the address nor the signed link is included.
    const reason = sent.error;
    if (reason instanceof Error) {
      Sentry.captureException(reason, {
        level: "warning",
        tags: { subsystem: "newsletter" },
      });
    } else {
      Sentry.captureMessage(
        `newsletter confirmation email failed to send: ${String(reason)}`,
        { level: "warning", tags: { subsystem: "newsletter" } },
      );
    }
    return { outcome: "CONFIRMATION_FAILED" };
  }

  return { outcome: "CONFIRMATION_SENT" };
}

export type ConfirmResult =
  | { outcome: "CONFIRMED" }
  | { outcome: "ALREADY_CONFIRMED" }
  | { outcome: "INVALID" };

/** What a confirm link would do, read without writing: the page a GET shows. */
export async function confirmLinkState(params: {
  email: string;
  token: string;
  issuedAt: number;
}): Promise<"VALID" | "ALREADY_CONFIRMED" | "INVALID"> {
  const email = normalizeNewsletterEmail(params.email);
  if (!verifyConfirmToken(email, params.token, params.issuedAt)) {
    return "INVALID";
  }
  const row = await prisma.newsletterMailingListMember.findUnique({
    where: { email },
    select: { status: true },
  });
  if (!row) return "INVALID";
  return row.status === NewsletterMailingListMemberStatus.SUBSCRIBED
    ? "ALREADY_CONFIRMED"
    : "VALID";
}

/**
 * Confirms a sign-up, records its `MARKETING_COMMS` consent and stages the
 * welcome in one transaction; a matching account is linked to the row and the artifact.
 */
export async function confirmSubscription(params: {
  email: string;
  token: string;
  issuedAt: number;
}): Promise<ConfirmResult> {
  const email = normalizeNewsletterEmail(params.email);

  if (!verifyConfirmToken(email, params.token, params.issuedAt)) {
    return { outcome: "INVALID" };
  }

  const member = await prisma.newsletterMailingListMember.findUnique({
    where: { email },
    select: { status: true, name: true },
  });
  if (!member) return { outcome: "INVALID" };
  if (member.status === NewsletterMailingListMemberStatus.SUBSCRIBED) {
    return { outcome: "ALREADY_CONFIRMED" };
  }
  const message = await prepareNewsletterWelcomeEmail({
    email,
    name: member.name,
  });

  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.newsletterMailingListMember.findUnique({
      where: { email },
      select: { status: true, consentSubjectId: true },
    });
    if (!existing) return { outcome: "INVALID" } as const;
    if (existing.status === NewsletterMailingListMemberStatus.SUBSCRIBED) {
      return { outcome: "ALREADY_CONFIRMED" } as const;
    }
    // Kept once written, so a later key rotation still finds the artifact.
    const subjectId = existing.consentSubjectId ?? newsletterSubjectId(email);
    // The account that owns the confirmed address, never a stored id that may not.
    const userId =
      (
        await tx.user.findUnique({
          where: { email },
          select: { id: true },
        })
      )?.id ?? null;
    const { count } = await tx.newsletterMailingListMember.updateMany({
      where: {
        email,
        status: { not: NewsletterMailingListMemberStatus.SUBSCRIBED },
      },
      data: {
        status: NewsletterMailingListMemberStatus.SUBSCRIBED,
        confirmedAt: now,
        unsubscribedAt: null,
        userId,
        consentSubjectId: subjectId,
        // Leaving PENDING ends the signup cooldown, so a later re-signup is mailed.
        confirmationSentAt: null,
      },
    });
    if (count === 0) return { outcome: "ALREADY_CONFIRMED" } as const;
    await recordNewsletterConsent(tx, { email, userId, subjectId, now });
    return {
      outcome: "CONFIRMED",
      welcome: message
        ? await stageNewsletterWelcomeEmail(tx, email, message)
        : null,
    } as const;
  });

  if (result.outcome !== "CONFIRMED") return result;
  if (result.welcome) {
    await flushNotificationsAfter(
      {
        emails: [
          {
            list: [result.welcome],
            emailType: result.welcome.emailType,
            budgetMs: EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER,
          },
        ],
      },
      "newsletter-welcome",
    );
  }
  return { outcome: "CONFIRMED" };
}

/**
 * Always reports success for a valid token. An unsubscribe endpoint that
 * distinguished "you were on the list" from "you were not" would leak
 * membership to anyone holding a valid token for a guessed address.
 * The status change and the consent withdrawal commit together.
 */
export async function unsubscribe(params: {
  email: string;
  token: string;
}): Promise<{ ok: boolean }> {
  const email = normalizeNewsletterEmail(params.email);

  if (!verifyUnsubscribeToken(email, params.token)) {
    return { ok: false };
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const [row] = await lockNewsletterRows(tx, { email }, now);
    await tx.newsletterMailingListMember.updateMany({
      where: {
        email,
        status: { not: NewsletterMailingListMemberStatus.UNSUBSCRIBED },
      },
      data: {
        status: NewsletterMailingListMemberStatus.UNSUBSCRIBED,
        unsubscribedAt: now,
      },
    });
    await withdrawNewsletterConsent(tx, {
      email,
      userId: row?.userId ?? null,
      subjectId: row?.consentSubjectId ?? null,
      now,
    });
  });
  return { ok: true };
}

export type MailingListMemberFilters = {
  status?: NewsletterMailingListMemberStatus;
  source?: NewsletterMailingListMemberSource;
  search?: string;
  page?: number;
  perPage?: number;
};

function buildWhere(
  filters: MailingListMemberFilters,
): Prisma.NewsletterMailingListMemberWhereInput {
  return {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.source ? { source: filters.source } : {}),
    ...(filters.search
      ? {
          OR: [
            {
              email: { contains: filters.search, mode: "insensitive" as const },
            },
            {
              name: { contains: filters.search, mode: "insensitive" as const },
            },
          ],
        }
      : {}),
  };
}

export async function listMailingListMembers(
  filters: MailingListMemberFilters,
) {
  const page = Math.max(1, filters.page ?? 1);
  const perPage = Math.min(100, Math.max(1, filters.perPage ?? 50));
  const where = buildWhere(filters);

  const [items, total, byStatus] = await prisma.$transaction([
    prisma.newsletterMailingListMember.findMany({
      where,
      // Newest first; the id breaks a tie so a page never repeats a row.
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * perPage,
      take: perPage,
      select: {
        id: true,
        email: true,
        name: true,
        status: true,
        source: true,
        tags: true,
        confirmedAt: true,
        unsubscribedAt: true,
        createdAt: true,
      },
    }),
    prisma.newsletterMailingListMember.count({ where }),
    prisma.newsletterMailingListMember.groupBy({
      by: ["status"],
      _count: { _all: true },
    }),
  ]);

  const stats = Object.fromEntries(
    Object.values(NewsletterMailingListMemberStatus).map((status) => [
      status,
      byStatus.find((row) => row.status === status)?._count._all ?? 0,
    ]),
  ) as Record<NewsletterMailingListMemberStatus, number>;

  return { items, total, page, perPage, stats };
}

function roleWhere(
  role: BroadcastAudience["role"],
): Prisma.NewsletterMailingListMemberWhereInput {
  switch (role) {
    case "EXPERT":
      return { user: { is: { expertProfile: { isNot: null } } } };
    case "LEARNER":
      return { user: { is: { expertProfile: { is: null } } } };
    case "NO_ACCOUNT":
      return { userId: null };
    default:
      return {};
  }
}

export function audienceWhere(
  audience: BroadcastAudience,
): Prisma.NewsletterMailingListMemberWhereInput {
  return {
    status: NewsletterMailingListMemberStatus.SUBSCRIBED,
    ...(audience.sources?.length ? { source: { in: audience.sources } } : {}),
    ...(audience.tags?.length ? { tags: { hasSome: audience.tags } } : {}),
    ...roleWhere(audience.role),
  };
}

/**
 * Members a broadcast audience may go to, in signup order (`stable`) or most
 * recently confirmed first (`recentFirst`, the warm-up); a campaign's own
 * recipients are left out.
 */
export function listSendableMailingListMembers(
  audience: BroadcastAudience,
  order: "stable" | "recentFirst",
  opts: { db?: PrismaLike; excludeCampaignId?: string } = {},
) {
  const db = opts.db ?? prisma;
  return db.newsletterMailingListMember.findMany({
    where: {
      ...audienceWhere(audience),
      ...(opts.excludeCampaignId
        ? {
            campaignRecipients: {
              none: { campaignId: opts.excludeCampaignId },
            },
          }
        : {}),
    },
    select: { id: true, email: true, userId: true, consentSubjectId: true },
    orderBy:
      order === "stable"
        ? [{ createdAt: "asc" }, { id: "asc" }]
        : [{ confirmedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
  });
}

/**
 * The members that still hold a live `MARKETING_COMMS` artifact, on the linked
 * account or on the row's pseudonymous subject; order is kept. One read for the batch.
 */
export async function withLiveMarketingConsent<
  T extends { userId: string | null; consentSubjectId: string | null },
>(rows: readonly T[], now: Date, db: PrismaLike = prisma): Promise<T[]> {
  const userIds = [
    ...new Set(rows.flatMap((r) => (r.userId ? [r.userId] : []))),
  ];
  const subjectIds = [
    ...new Set(
      rows.flatMap((r) => (r.consentSubjectId ? [r.consentSubjectId] : [])),
    ),
  ];
  if (userIds.length === 0 && subjectIds.length === 0) return [];
  const live = await db.consentArtifact.findMany({
    where: {
      OR: [
        { userId: { in: userIds } },
        { subjectPseudonymousId: { in: subjectIds } },
      ],
      purposeCodes: {
        hasSome: purposeCodeAliases(PURPOSE_CODES.MARKETING_COMMS),
      },
      withdrawnAt: null,
      auditRetainedUntil: { gt: now },
    },
    select: { userId: true, subjectPseudonymousId: true },
  });
  const liveUsers = new Set(live.map((a) => a.userId));
  const liveSubjects = new Set(live.map((a) => a.subjectPseudonymousId));
  return rows.filter(
    (r) =>
      (r.userId !== null && liveUsers.has(r.userId)) ||
      (r.consentSubjectId !== null && liveSubjects.has(r.consentSubjectId)),
  );
}

function csvCell(value: string | null | undefined = ""): string {
  const raw = value ?? "";
  // Guard against a leading =, +, - or @ being interpreted as a formula when
  // the export is opened in a spreadsheet.
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

export async function exportMailingListMembersCsv(
  filters: MailingListMemberFilters,
): Promise<string> {
  const rows = await prisma.newsletterMailingListMember.findMany({
    where: buildWhere(filters),
    orderBy: { createdAt: "desc" },
    select: {
      email: true,
      name: true,
      status: true,
      source: true,
      tags: true,
      confirmedAt: true,
      unsubscribedAt: true,
      createdAt: true,
    },
  });

  const header = [
    "email",
    "name",
    "status",
    "source",
    "tags",
    "confirmedAt",
    "unsubscribedAt",
    "createdAt",
  ].join(",");

  const body = rows.map((row) =>
    [
      csvCell(row.email),
      csvCell(row.name),
      csvCell(row.status),
      csvCell(row.source),
      csvCell(row.tags.join(" ")),
      csvCell(row.confirmedAt?.toISOString()),
      csvCell(row.unsubscribedAt?.toISOString()),
      csvCell(row.createdAt.toISOString()),
    ].join(","),
  );

  return [header, ...body].join("\n");
}

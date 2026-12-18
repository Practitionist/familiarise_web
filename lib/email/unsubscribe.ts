/**
 * Stateless unsubscribe links for lifecycle email, one per category.
 *
 * The token is an HMAC over the user id and the email's category under the
 * shared link key (`lib/auth/link-signing.ts`), bound to its own purpose so a
 * newsletter token cannot be replayed against an account, nor one category's
 * link against another. Timeless on purpose: a footer link in a year-old email
 * must still work, and RFC 8058 one-click depends on it.
 */

import * as Sentry from "@sentry/nextjs";
import { NotificationCategory, Prisma } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { canSignLinks, safeEquals, signToken } from "@/lib/auth/link-signing";
import { buildUnsubscribeUrl } from "@/lib/newsletter/tokens";
import type { PreferenceCategory } from "@/lib/novu/templates/types";
import type { EmailCategoryColumn } from "./preferences";

const PURPOSE = "email-unsubscribe";
const NOTIFICATION_UNSUBSCRIBE_RE =
  /(https?:\/\/[^\s"'<>]*\/api\/notifications\/unsubscribe\?u=([^&"'\s<>]+)&c=([^&"'\s<>]+)&t=([^&"'\s<>]+))/;

export function generateEmailUnsubscribeToken(
  userId: string,
  category: PreferenceCategory,
): string {
  return signToken(PURPOSE, `${userId}|${category}`, 0);
}

export function verifyEmailUnsubscribeToken(
  userId: string,
  category: PreferenceCategory,
  token: string,
): boolean {
  return safeEquals(token, () =>
    generateEmailUnsubscribeToken(userId, category),
  );
}

// The token is a hex HMAC-SHA256 digest; anything else fails before the signature check.
const SignedLinkSchema = z.object({
  u: z.string().min(1),
  c: z.nativeEnum(NotificationCategory),
  t: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface SignedLink {
  userId: string;
  category: PreferenceCategory;
  token: string;
}

/** The user and category a signed `?u=&c=&t=` link names, or null unless its token verifies. */
export function signedLink(params: URLSearchParams): SignedLink | null {
  const parsed = SignedLinkSchema.safeParse({
    u: params.get("u") ?? "",
    c: params.get("c") ?? "",
    t: params.get("t") ?? "",
  });
  if (!parsed.success) return null;
  const { u: userId, c: category, t: token } = parsed.data;
  return verifyEmailUnsubscribeToken(userId, category, token)
    ? { userId, category, token }
    : null;
}

/** A link from before links named a category: it switches nothing off. */
export function isUncategorisedLink(params: URLSearchParams): boolean {
  return params.has("u") && params.has("t") && !params.has("c");
}

/** The `u`, `c` and `t` query of a signed link, for the confirmation page and its forms. */
export function signedLinkQuery(link: SignedLink): string {
  return new URLSearchParams({
    u: link.userId,
    c: link.category,
    t: link.token,
  }).toString();
}

/**
 * Writes one email category switch for a signed link's user; false only on a
 * database failure. An unknown user (P2003) answers like a real one, so the link is no oracle.
 */
export async function setEmailCategory(
  userId: string,
  column: EmailCategoryColumn,
  enabled: boolean,
): Promise<boolean> {
  const flag: Partial<Record<EmailCategoryColumn, boolean>> = {
    [column]: enabled,
  };
  try {
    await prisma.notificationPreference.upsert({
      where: { userId },
      update: flag,
      create: { userId, ...flag },
    });
    return true;
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2003"
    ) {
      return true;
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "notifications" } },
    );
    console.error("[notifications/unsubscribe]", error);
    return false;
  }
}

/** The confirmation page, carrying `query` (e.g. `done=1&u=…&c=…&t=…`). */
export function unsubscribePageUrl(query: string): string {
  return `${getAppUrl()}/email/unsubscribe?${query}`;
}

/** The one URL both the footer link (GET) and the one-click POST hit. */
export function buildEmailUnsubscribeUrl(
  userId: string,
  category: PreferenceCategory,
): string {
  const token = generateEmailUnsubscribeToken(userId, category);
  return `${getAppUrl()}/api/notifications/unsubscribe?u=${encodeURIComponent(
    userId,
  )}&c=${category}&t=${token}`;
}

/**
 * RFC 8058 headers, the same shape the newsletter broadcast sends: Gmail and
 * Yahoo render their own unsubscribe button and POST to the URL without a
 * click-through.
 */
export function listUnsubscribeHeaders(url: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<${url}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/**
 * Reconstructs RFC 8058 one-click headers from a persisted `EmailOutbox` row's
 * body links when HMAC signing is available; returns `undefined` for mandatory
 * notices (`category === null`) that carry no unsubscribe link.
 */
export function reconstructUnsubscribeHeaders(row: {
  htmlBody: string;
  textBody: string | null;
  recipient: string;
}): Record<string, string> | undefined {
  if (!canSignLinks()) return undefined;
  const src = row.textBody ?? row.htmlBody;
  const notifMatch =
    NOTIFICATION_UNSUBSCRIBE_RE.exec(src) ??
    NOTIFICATION_UNSUBSCRIBE_RE.exec(row.htmlBody);
  if (notifMatch?.[1] && notifMatch[2] && notifMatch[3] && notifMatch[4]) {
    try {
      const link = signedLink(
        new URLSearchParams({
          u: decodeURIComponent(notifMatch[2]),
          c: decodeURIComponent(notifMatch[3]),
          t: decodeURIComponent(notifMatch[4]),
        }),
      );
      if (link) {
        return listUnsubscribeHeaders(notifMatch[1]);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (
    src.includes("/api/newsletter/unsubscribe") ||
    row.htmlBody.includes("/api/newsletter/unsubscribe")
  ) {
    return listUnsubscribeHeaders(buildUnsubscribeUrl(row.recipient));
  }
  return undefined;
}

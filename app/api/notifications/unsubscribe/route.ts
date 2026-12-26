/**
 * One-click unsubscribe from one category of optional email.
 *
 * GET  — a human clicked the footer link. Verifies the token and sends them to
 *        the confirmation page; flips nothing, because link scanners prefetch.
 * POST — RFC 8058 one-click from Gmail/Yahoo via List-Unsubscribe-Post, or the
 *        confirmation page's form. Turns off the link's own category column
 *        only, never `emailEnabled` or `allNotifications`.
 *
 * The token binds the user and the category and is the only guard; no session
 * and no rate limit. The response never says whether the user exists. A link
 * without a category switches nothing off. The undo is `../resubscribe`.
 */

import { NextRequest, NextResponse } from "next/server";
import { EMAIL_CATEGORY_COLUMN } from "@/lib/email/preferences";
import {
  isUncategorisedLink,
  setEmailCategory,
  signedLink,
  signedLinkQuery,
  unsubscribePageUrl,
} from "@/lib/email/unsubscribe";

export const dynamic = "force-dynamic";

function toPage(query: string): NextResponse {
  return NextResponse.redirect(unsubscribePageUrl(query), 303);
}

function refusal(params: URLSearchParams): string {
  return isUncategorisedLink(params) ? "old=1" : "error=1";
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const link = signedLink(searchParams);
  return toPage(link ? signedLinkQuery(link) : refusal(searchParams));
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const link = signedLink(searchParams);
  // The page's <form> wants to land back on the page; a mail client wants JSON.
  const wantsHtml =
    request.headers.get("accept")?.includes("text/html") ?? false;

  if (!link) {
    return wantsHtml
      ? toPage(refusal(searchParams))
      : NextResponse.json({ error: "invalid link" }, { status: 400 });
  }

  const column = EMAIL_CATEGORY_COLUMN[link.category];
  if (!(await setEmailCategory(link.userId, column, false))) {
    return wantsHtml
      ? toPage(`failed=off&${signedLinkQuery(link)}`)
      : NextResponse.json({ error: "unsubscribe failed" }, { status: 500 });
  }

  // The done page keeps the signed link so it can offer the undo.
  return wantsHtml
    ? toPage(`done=1&${signedLinkQuery(link)}`)
    : NextResponse.json({ ok: true });
}

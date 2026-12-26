/**
 * The unsubscribe page's undo: turns the link's own category back on through
 * the same signed link. POST only, from this site's own page (Origin checked),
 * so a prefetch or a cross-site form can never flip it.
 */

import { NextRequest, NextResponse } from "next/server";
import { isSameOriginRequest } from "@/lib/api/same-origin";
import { EMAIL_CATEGORY_COLUMN } from "@/lib/email/preferences";
import {
  setEmailCategory,
  signedLink,
  signedLinkQuery,
  unsubscribePageUrl,
} from "@/lib/email/unsubscribe";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "cross-site request" }, { status: 403 });
  }
  const { searchParams } = new URL(request.url);
  const link = signedLink(searchParams);
  if (!link) {
    return NextResponse.redirect(unsubscribePageUrl("error=1"), 303);
  }
  const column = EMAIL_CATEGORY_COLUMN[link.category];
  // Only this site's own form posts here, so a failure is a page too.
  const saved = await setEmailCategory(link.userId, column, true);
  const state = saved ? "resubscribed=1" : "failed=on";
  return NextResponse.redirect(
    unsubscribePageUrl(`${state}&${signedLinkQuery(link)}`),
    303,
  );
}

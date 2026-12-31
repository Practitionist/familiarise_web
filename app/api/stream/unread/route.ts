/**
 * The signed-in person's unread dot on Messages. GET reads it, POST records that
 * they opened Messages; both touch only their own row and neither calls Stream.
 */
import { NextResponse } from "next/server";

import { requireApiAuth } from "@/lib/auth-helpers";
import { hasUnreadChat, markMessagesSeen } from "@/lib/stream/chat/unread-dot";

export async function GET() {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  return NextResponse.json(
    { unread: await hasUnreadChat(auth.session.user.id) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function POST() {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  await markMessagesSeen(auth.session.user.id);
  return NextResponse.json({ unread: false });
}

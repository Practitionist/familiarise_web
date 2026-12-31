/**
 * The unread dot on Messages, kept in our own database so no page needs a chat
 * connection to show it. Never ask Stream's server for an unread count instead:
 * Stream bills that person as an active user.
 *
 * It shows while the newest unread message (`chatUnreadAt`) is later than the
 * last time the person opened Messages (`chatSeenAt`). Both only move forward,
 * so a reminder that arrives late or is replayed never re-lights what they saw.
 */
import prisma from "@/lib/prisma";

export async function recordUnreadChatMessage(
  userId: string,
  sentAt: Date,
): Promise<void> {
  await prisma.user.updateMany({
    where: {
      id: userId,
      erasedAt: null,
      OR: [{ chatUnreadAt: null }, { chatUnreadAt: { lt: sentAt } }],
    },
    data: { chatUnreadAt: sentAt },
  });
}

export async function markMessagesSeen(userId: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { chatSeenAt: new Date() },
    select: { id: true },
  });
}

export async function hasUnreadChat(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { chatUnreadAt: true, chatSeenAt: true },
  });
  if (!user?.chatUnreadAt) return false;
  return !user.chatSeenAt || user.chatUnreadAt > user.chatSeenAt;
}

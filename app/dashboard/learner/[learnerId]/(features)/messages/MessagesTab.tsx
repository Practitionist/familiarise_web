"use client";

import { ChatSurface } from "@/components/chat/ChatSurface";
import { useMarkMessagesSeen } from "@/hooks/useChatUnreadDot";

/**
 * Full-bleed chat surface: cancels PageScaffold padding and fills the
 * content column under the context bar (and above the mobile tab bar).
 */
export default function MessagesTab() {
  useMarkMessagesSeen();
  return (
    <div className="-m-4 h-dashboard-fill overflow-hidden border-border bg-card sm:-m-6 lg:-m-8">
      <h1 className="sr-only">Messages</h1>
      <ChatSurface />
    </div>
  );
}

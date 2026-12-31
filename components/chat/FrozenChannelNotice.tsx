"use client";

import { LockIcon } from "lucide-react";
import { z } from "zod";

const frozenReasonSchema = z.enum([
  "DORMANT",
  "EVENT_CANCELLED",
  "ORG_DEACTIVATED",
  "MEMBER_ERASED",
  "MAINTENANCE",
]);

type FrozenReason = z.infer<typeof frozenReasonSchema>;

const DIRECT_REASONS: Record<FrozenReason, string> = {
  DORMANT:
    "This conversation is read-only because it has been a while since your last session. It reopens when you book together again.",
  EVENT_CANCELLED: "This conversation is read-only.",
  ORG_DEACTIVATED:
    "This conversation is read-only because its organization was deactivated.",
  MEMBER_ERASED:
    "This conversation is read-only because the other person's account was closed.",
  MAINTENANCE:
    "This conversation is read-only during maintenance. It reopens when maintenance ends.",
};

const CHANNEL_REASONS: Record<FrozenReason, string> = {
  DORMANT:
    "This channel is read-only because its sessions have ended. It reopens when a new session is scheduled.",
  EVENT_CANCELLED: "This channel is read-only because its event was cancelled.",
  ORG_DEACTIVATED:
    "This channel is read-only because its organization was deactivated.",
  MEMBER_ERASED: "This channel is read-only.",
  MAINTENANCE:
    "This channel is read-only during maintenance. It reopens when maintenance ends.",
};

/**
 * Why there is no composer in a read-only conversation. Stream grants
 * `use-frozen-channel` to no role, so a send fails silently; the reason the
 * chat reconciler wrote as `frozen_reason` says which rule closed it.
 */
export const FrozenChannelNotice = ({
  channelType,
  reason,
}: {
  channelType: string;
  reason?: unknown;
}) => {
  const parsed = frozenReasonSchema.safeParse(reason);
  const reasons =
    channelType === "messaging" ? DIRECT_REASONS : CHANNEL_REASONS;
  const fallback =
    channelType === "messaging"
      ? "This conversation is read-only. It reopens when you book a session together again."
      : "This channel is read-only. Its session has ended.";
  return (
    <output className="flex items-center justify-center gap-2 border-t border-border bg-muted/50 px-4 py-3 text-sm text-muted-foreground">
      <LockIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{parsed.success ? reasons[parsed.data] : fallback}</span>
    </output>
  );
};

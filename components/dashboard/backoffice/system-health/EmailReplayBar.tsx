"use client";

import { useState } from "react";
import { z } from "zod";

import { BulkBar } from "@/components/dashboard/BulkBar";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { EMAIL_REPLAY_MAX } from "@/lib/email/replay-policy";

const replayedSchema = z.object({ requeued: z.number().int().nonnegative() });
const refusedSchema = z.object({
  error: z.string(),
  /** The one email that stopped the request, when the route names it. */
  failedEmailId: z.string().optional(),
});

/** The replay route refused the whole request, perhaps because of one email. */
class ReplayRefused extends Error {
  constructor(
    message: string,
    readonly blockedId: string | undefined,
  ) {
    super(message);
  }
}

/** Puts the given emails back in line in one audited request; all of them or none. */
async function replayEmails(ids: string[], reason: string): Promise<number> {
  const res = await fetchWithReauth("/api/admin/failed-emails", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids, reason }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const refused = refusedSchema.safeParse(body);
    throw new ReplayRefused(
      refused.success ? refused.data.error : "The emails were not sent again.",
      refused.success ? refused.data.failedEmailId : undefined,
    );
  }
  const replayed = replayedSchema.safeParse(body);
  return replayed.success ? replayed.data.requeued : ids.length;
}

const emails = (n: number) => (n === 1 ? "1 email" : `${n} emails`);

/**
 * The bar under the failed-emails queue while rows are ticked: sends them
 * again in one request. The route sends all or none, so the email that blocks
 * a request is unticked and the rest can be confirmed again.
 */
export function EmailReplayBar({
  selectedIds,
  onClear,
  onBlocked,
  onReplayed,
}: Readonly<{
  selectedIds: string[];
  onClear: () => void;
  /** The email the route named as the reason it sent none. */
  onBlocked: (id: string) => void;
  onReplayed: (count: number) => void;
}>) {
  const [asking, setAsking] = useState(false);
  const ids = selectedIds.slice(0, EMAIL_REPLAY_MAX);

  const replay = async (reason: string) => {
    try {
      onReplayed(await replayEmails(ids, reason));
    } catch (error) {
      const blockedId =
        error instanceof ReplayRefused ? error.blockedId : undefined;
      const why = error instanceof Error ? error.message : "";
      // Unticking the only email would close this dialog with its reason unread.
      if (blockedId && ids.length > 1) {
        onBlocked(blockedId);
        throw new Error(
          `None were sent again. ${why} That email (${blockedId}) is now unticked; confirm again to send the others.`,
        );
      }
      throw new Error(`None were sent again. ${why}`.trim());
    }
  };

  return (
    <BulkBar
      count={selectedIds.length}
      onClear={onClear}
      aria-label="Actions on the selected emails"
    >
      <Button
        size="sm"
        className="min-h-11 sm:min-h-8"
        onClick={() => setAsking(true)}
      >
        Replay selected
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Send ${emails(ids.length)} again?`}
        description="Each is sent again exactly as it was written. If one of them cannot be sent again, none are."
        confirmLabel="Replay"
        requireReason={{ label: "Reason (kept in the activity log)" }}
        onConfirm={({ reason }) => replay(reason ?? "")}
      />
    </BulkBar>
  );
}

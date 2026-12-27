"use client";

import { useState } from "react";
import { z } from "zod";

import { plural } from "@/components/dashboard/backoffice/money/money-parts";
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
      refused.success ? refused.data.error : "The emails were not sent.",
      refused.success ? refused.data.failedEmailId : undefined,
    );
  }
  const replayed = replayedSchema.safeParse(body);
  return replayed.success ? replayed.data.requeued : ids.length;
}

/**
 * Sends every given email again in one request. The route sends all or none, so
 * the email that blocks a request is left out and the rest can be sent.
 */
export function SendEmailsAgain({
  ids,
  onSent,
}: Readonly<{ ids: string[]; onSent: (count: number) => void }>) {
  const [asking, setAsking] = useState(false);
  const [blocked, setBlocked] = useState<readonly string[]>([]);
  const sending = ids
    .filter((id) => !blocked.includes(id))
    .slice(0, EMAIL_REPLAY_MAX);
  if (sending.length === 0) return null;

  const send = async (reason: string) => {
    try {
      onSent(await replayEmails(sending, reason));
    } catch (error) {
      const blockedId =
        error instanceof ReplayRefused ? error.blockedId : undefined;
      const why = error instanceof Error ? error.message : "";
      // Leaving out the only email would close this dialog with its reason unread.
      if (blockedId && sending.length > 1) {
        setBlocked((left) => [...left, blockedId]);
        throw new Error(
          `None went. ${why} That one (${blockedId}) is left out now, so press it again to send the others.`,
        );
      }
      throw new Error(`None went. ${why}`.trim());
    }
  };

  return (
    <>
      <Button
        variant="outline"
        className="min-h-10"
        onClick={() => setAsking(true)}
      >
        Send all again
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Send ${plural(sending.length, "email")} again?`}
        description="Each one goes again exactly as it was written. If one of them can’t go, none do."
        confirmLabel="Send them"
        requireReason={{}}
        onConfirm={({ reason }) => send(reason ?? "")}
      />
    </>
  );
}

"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { TWO_FACTOR_RECOVERY_REQUEST_PATH } from "@/lib/auth/two-factor-recovery-contract";
import {
  UNREACHABLE,
  humanizeAuthError,
  normalizeAuthErrorCode,
} from "@/lib/labels/auth-errors";

/** The same words for every account, so the answer reveals nothing. */
const SENT =
  "If this account can use email recovery, a link is on its way. It works once, for 15 minutes. Staff: ask an administrator.";

/**
 * "Can't use your authenticator or backup codes?": an ADMIN asks for a
 * one-time emailed link. The server answers every account alike.
 */
export function RecoveryPanel({
  onChallengeEnded,
}: Readonly<{ onChallengeEnded: () => void }>) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);

  const request = async () => {
    setBusy(true);
    setAnswer(null);
    try {
      const { error } = await authClient.$fetch(
        TWO_FACTOR_RECOVERY_REQUEST_PATH,
        { method: "POST" },
      );
      if (!error) {
        setAnswer(SENT);
        return;
      }
      const code =
        "code" in error && typeof error.code === "string" ? error.code : null;
      if (normalizeAuthErrorCode(code) === "INVALID_TWO_FACTOR_COOKIE") {
        onChallengeEnded();
      }
      const copy = humanizeAuthError("signin", error);
      setAnswer(`${copy.title}. ${copy.description}`);
    } catch {
      setAnswer(`${UNREACHABLE.title}. ${UNREACHABLE.description}`);
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        className="font-medium text-zinc-300 underline-offset-4 hover:text-white hover:underline"
        onClick={() => setOpen(true)}
      >
        Can&apos;t use your authenticator or backup codes?
      </button>
    );
  }
  return (
    <div className="w-full space-y-3 rounded-md border border-zinc-800 p-4 text-zinc-300">
      <p>
        Administrators can get a one-time recovery link by email. It removes
        your authenticator, backup codes and passkeys and signs you out
        everywhere; you keep your password and set up a new authenticator.
      </p>
      <p>Staff: ask an administrator to reset your two-factor.</p>
      <Button
        type="button"
        className="w-full bg-white text-black hover:bg-white/90"
        disabled={busy}
        onClick={() => void request()}
      >
        {busy ? "Sending…" : "Email me a recovery link"}
      </Button>
      {answer ? (
        <p role="status" className="text-zinc-200">
          {answer}
        </p>
      ) : null}
    </div>
  );
}

"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { AuthNotice } from "@/components/auth/AuthNotice";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import { AUTH_PRIMARY } from "@/components/auth/auth-styles";
import { authClient } from "@/lib/auth-client";
import { TWO_FACTOR_RECOVERY_CONFIRM_PATH } from "@/lib/auth/two-factor-recovery-contract";
import {
  AUTH_ERROR_COPY,
  UNREACHABLE,
  humanizeAuthError,
  type AuthErrorCopy,
} from "@/lib/labels/auth-errors";
import { cn } from "@/utils/tailwind";

/**
 * Mail scanners open links, so opening this page sends nothing: the button
 * posts the token. Once the server has decided, the token leaves the address.
 */
export function RecoverSecondFactor() {
  const searchParams = useSearchParams();
  const [token] = useState(() => searchParams.get("token"));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  // True once the server has decided on the link (or there is no token): no retry helps then.
  const [answered, setAnswered] = useState(!token);
  const [error, setError] = useState<AuthErrorCopy | null>(
    token ? null : AUTH_ERROR_COPY.RECOVERY_LINK_INVALID,
  );

  const confirm = async () => {
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      const { error: failure } = await authClient.$fetch(
        TWO_FACTOR_RECOVERY_CONFIRM_PATH,
        { method: "POST", body: { token } },
      );
      if (failure) setError(humanizeAuthError("signin", failure));
      // A limit or a server error decided nothing about the link: the button stays.
      if (failure && (failure.status === 429 || failure.status >= 500)) return;
      window.history.replaceState(null, "", window.location.pathname);
      setAnswered(true);
      setDone(!failure);
    } catch {
      setError(UNREACHABLE);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthTaskPage
      title={done ? "Two-factor is reset" : "Reset two-factor sign-in"}
      lead={
        done
          ? "Sign in with your password to set up a new authenticator."
          : !answered &&
            "Only press this if you have lost your authenticator app and your backup codes."
      }
      know={
        answered
          ? undefined
          : [
              [
                "What is removed",
                "Your authenticator, backup codes and passkeys. You are signed out everywhere.",
              ],
              [
                "What stays",
                "Your password. You set up a new authenticator at your next sign-in.",
              ],
            ]
      }
    >
      {error ? (
        <AuthNotice title={error.title}>{error.description}</AuthNotice>
      ) : null}
      {answered ? (
        <Link href="/auth/signin" className={cn(AUTH_PRIMARY, "sm:w-auto")}>
          Sign in
        </Link>
      ) : (
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          disabled={busy}
          onClick={() => void confirm()}
        >
          {busy ? "Resetting…" : "Reset my second factor"}
        </button>
      )}
    </AuthTaskPage>
  );
}

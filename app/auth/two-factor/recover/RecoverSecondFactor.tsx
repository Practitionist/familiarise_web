"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { GlobeIcon } from "@/components/auth/auth-icons";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { TWO_FACTOR_RECOVERY_CONFIRM_PATH } from "@/lib/auth/two-factor-recovery-contract";
import {
  AUTH_ERROR_COPY,
  UNREACHABLE,
  humanizeAuthError,
  type AuthErrorCopy,
} from "@/lib/labels/auth-errors";

const sentence = (copy: AuthErrorCopy) => `${copy.title}. ${copy.description}`;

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
  const [error, setError] = useState<string | null>(
    token ? null : sentence(AUTH_ERROR_COPY.RECOVERY_LINK_INVALID),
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
      if (failure) setError(sentence(humanizeAuthError("signin", failure)));
      // A limit or a server error decided nothing about the link: the button stays.
      if (failure && (failure.status === 429 || failure.status >= 500)) return;
      window.history.replaceState(null, "", window.location.pathname);
      setAnswered(true);
      setDone(!failure);
    } catch {
      setError(sentence(UNREACHABLE));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-neutral-950 p-6 text-white">
      <div className="mx-auto flex w-full max-w-md flex-col text-center">
        <GlobeIcon className="mx-auto h-10 w-auto text-white" />
        <h2 className="mt-6 text-fluid-3xl font-semibold tracking-tight">
          Reset two-factor sign-in
        </h2>
        {answered ? null : (
          <p className="mt-2 text-sm text-zinc-400 md:text-base">
            This removes your authenticator, backup codes and passkeys and signs
            you out everywhere. You keep your password and set up a new
            authenticator at your next sign-in.
          </p>
        )}
        {done ? (
          <p role="status" className="mt-6 text-zinc-200">
            Two-factor is reset. Sign in with your password to set up a new
            authenticator.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="mt-6 text-sm text-red-400">
            {error}
          </p>
        ) : null}
        {answered ? (
          <Button
            asChild
            className="mt-8 w-full bg-white text-black hover:bg-white/90"
          >
            <Link href="/auth/signin">Sign in</Link>
          </Button>
        ) : (
          <Button
            type="button"
            className="mt-8 w-full bg-white text-black hover:bg-white/90"
            disabled={busy}
            onClick={() => void confirm()}
          >
            {busy ? "Resetting…" : "Reset my second factor"}
          </Button>
        )}
      </div>
    </div>
  );
}

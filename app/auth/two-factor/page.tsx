"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";

import { AuthCardSkeleton } from "@/app/auth/AuthCardSkeleton";
import { RecoveryPanel } from "@/app/auth/two-factor/RecoveryPanel";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import {
  AUTH_CODE_FIELD,
  AUTH_FIELD,
  AUTH_FIELD_ERROR,
  AUTH_LABEL,
  AUTH_LINK,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import { useRetryAfterCapture } from "@/components/auth/useRetryAfterCapture";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { invalidProps } from "@/components/ui/field-error";
import { authClient } from "@/lib/auth-client";
import {
  humanizeAuthError,
  normalizeAuthErrorCode,
} from "@/lib/labels/auth-errors";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { cn } from "@/utils/tailwind";

/** Codes after which this challenge can never succeed; only a new sign-in helps. */
const CHALLENGE_ENDED_CODES: ReadonlySet<string> = new Set([
  "INVALID_TWO_FACTOR_COOKIE",
  "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE",
]);

const ERROR_ID = "two-factor-error";

/**
 * The second step of an operator sign-in. `/sign-in/email` answered
 * `twoFactorRedirect` and set the short-lived two-factor cookie; this page
 * trades an authenticator code (or one backup code) for the real session.
 *
 * No "trust this device" option: operators are challenged on every sign-in,
 * and lib/auth.ts refuses `trustDevice` on these endpoints anyway.
 */
export default function TwoFactorChallengePage() {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <TwoFactorChallenge />
    </Suspense>
  );
}

function TwoFactorChallenge() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const callbackUrl = safeSameOriginPath(searchParams.get("callbackUrl"));
  const destination = callbackUrl || "/dashboard";
  const signInHref = callbackUrl
    ? `/auth/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`
    : "/auth/signin";
  const retryAfter = useRetryAfterCapture();
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challengeEnded, setChallengeEnded] = useState(false);

  // The two-factor cookie is one per browser: another tab may already have
  // finished this challenge, in which case the session exists and the code is moot.
  const redirectIfSignedIn = useCallback(async (): Promise<boolean> => {
    try {
      const { data } = await authClient.getSession();
      if (!data?.user) return false;
      router.replace(destination);
      return true;
    } catch {
      return false;
    }
  }, [router, destination]);

  useEffect(() => {
    void redirectIfSignedIn();
  }, [redirectIfSignedIn]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    retryAfter.clear();
    try {
      const { error: failure } = useBackupCode
        ? await authClient.twoFactor.verifyBackupCode({
            code: code.trim(),
            fetchOptions: retryAfter.fetchOptions,
          })
        : await authClient.twoFactor.verifyTotp({
            code,
            fetchOptions: retryAfter.fetchOptions,
          });
      if (failure) {
        setCode("");
        const ended = CHALLENGE_ENDED_CODES.has(
          normalizeAuthErrorCode(failure.code) ?? "",
        );
        if (ended && (await redirectIfSignedIn())) return;
        const copy = humanizeAuthError("signin", failure, {
          retryAfterSeconds: retryAfter.take(),
        });
        setChallengeEnded(ended);
        setError(`${copy.title}. ${copy.description}`);
        return;
      }
      // A full navigation, so the server guards read the new session cookie.
      window.location.assign(destination);
    } catch (thrown) {
      const copy = humanizeAuthError("signin", {
        message: thrown instanceof Error ? thrown.message : String(thrown),
        status: 0,
      });
      setError(`${copy.title}. ${copy.description}`);
    } finally {
      setBusy(false);
    }
  };

  const endChallenge = () => {
    const copy = humanizeAuthError("signin", {
      code: "INVALID_TWO_FACTOR_COOKIE",
    });
    setChallengeEnded(true);
    setError(`${copy.title}. ${copy.description}`);
  };

  const ready = useBackupCode ? code.trim().length > 0 : code.length === 6;

  return (
    <AuthTaskPage
      title={useBackupCode ? "Enter a backup code" : "Enter your code"}
      lead={
        useBackupCode
          ? "Enter one of the backup codes you saved when you set up two-factor. Each code works once."
          : "Open your authenticator app and type the 6-digit code it shows."
      }
      know={[
        ["This is for staff accounts", "We ask for it at every sign-in."],
        [
          "The code changes every 30 seconds",
          "If one doesn’t work, wait for the next.",
        ],
      ]}
    >
      <form className="grid gap-5" onSubmit={submit}>
        <div className="grid gap-1.5">
          <Label htmlFor="two-factor-code" className={AUTH_LABEL}>
            {useBackupCode ? "Backup code" : "Authenticator code"}
          </Label>
          <Input
            id="two-factor-code"
            autoFocus
            autoComplete={useBackupCode ? "off" : "one-time-code"}
            autoCapitalize="none"
            spellCheck={false}
            inputMode={useBackupCode ? "text" : "numeric"}
            maxLength={useBackupCode ? 32 : 6}
            placeholder={useBackupCode ? "xxxxx-xxxxx" : "000000"}
            className={cn(AUTH_FIELD, AUTH_CODE_FIELD)}
            value={code}
            onChange={(e) =>
              setCode(
                useBackupCode
                  ? e.target.value
                  : e.target.value.replace(/\D/g, ""),
              )
            }
            disabled={busy || challengeEnded}
            {...invalidProps(error, ERROR_ID)}
          />
          {error ? (
            <p id={ERROR_ID} role="alert" className={AUTH_FIELD_ERROR}>
              {error}
            </p>
          ) : null}
        </div>
        {challengeEnded ? (
          <Link href={signInHref} className={AUTH_PRIMARY}>
            Sign in again
          </Link>
        ) : (
          <button
            type="submit"
            className={AUTH_PRIMARY}
            disabled={busy || !ready}
          >
            {busy ? "Verifying…" : "Verify"}
          </button>
        )}
      </form>
      {challengeEnded ? null : (
        <div className="flex flex-col items-start gap-1 border-t border-zinc-200 pt-3">
          <button
            type="button"
            className={AUTH_LINK}
            onClick={() => {
              setUseBackupCode((value) => !value);
              setCode("");
              setError(null);
            }}
          >
            {useBackupCode
              ? "Use my authenticator app instead"
              : "Use a backup code"}
          </button>
          <RecoveryPanel onChallengeEnded={endChallenge} />
          <Link href={signInHref} className={AUTH_LINK}>
            Start over
          </Link>
        </div>
      )}
    </AuthTaskPage>
  );
}

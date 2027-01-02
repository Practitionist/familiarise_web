"use client";

import { SUPPORT_EMAIL } from "@/lib/company";
import * as Sentry from "@sentry/nextjs";
import { PasswordInput } from "@/components/auth/PasswordInput";
import { Label } from "@/components/ui/label";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import {
  humanizeAuthError,
  type AuthErrorAction,
  type AuthErrorCopy,
} from "@/lib/labels/auth-errors";
import {
  AuthErrorAffordance,
  type AuthActionTarget,
} from "@/components/auth/AuthErrorAffordance";
import { useRetryAfterCapture } from "@/components/auth/useRetryAfterCapture";
import { RECIPIENT_DAILY_CAP } from "@/lib/email/recipient-cap-policy";
import { AuthNotice, failureSentence } from "@/components/auth/AuthNotice";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import {
  AUTH_FIELD_ERROR,
  AUTH_HINT,
  AUTH_LABEL,
  AUTH_LINK,
  AUTH_OUTLINE,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import { authClient } from "@/lib/auth-client";
import {
  PASSWORD_LENGTH_HINT,
  PASSWORD_MIN_LENGTH,
  passwordTooLong,
} from "@/lib/auth/password-rules";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, Suspense } from "react";
import { authHref } from "@/lib/navigation/auth-return";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { cn } from "@/utils/tailwind";
import { AuthCardSkeleton } from "../AuthCardSkeleton";

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <ResetPasswordContent />
    </Suspense>
  );
}

function ResetPasswordContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get("token");
  const callbackUrl = safeSameOriginPath(searchParams.get("callbackUrl"));
  const signInUrl = authHref("signin", callbackUrl);
  const forgotPasswordUrl = authHref("forgot-password", callbackUrl);
  // Better Auth redirects here with `?error=` when the link's token is bad.
  const linkError = searchParams.get("error");

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<AuthErrorCopy | null>(null);
  const [mismatch, setMismatch] = useState(false);
  const retryAfter = useRetryAfterCapture();

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setFailure(null);
    setMismatch(false);
    if (password !== confirmPassword) {
      setMismatch(true);
      return;
    }
    if (password.length < PASSWORD_MIN_LENGTH || passwordTooLong(password)) {
      setFailure(
        humanizeAuthError("reset", {
          code: passwordTooLong(password)
            ? "PASSWORD_TOO_LONG"
            : "PASSWORD_TOO_SHORT",
        }),
      );
      return;
    }

    setIsLoading(true);
    retryAfter.clear();

    try {
      const { error: resetError } = await authClient.resetPassword({
        newPassword: password,
        token,
        fetchOptions: retryAfter.fetchOptions,
      });
      if (resetError) {
        setFailure(
          humanizeAuthError("reset", resetError, {
            retryAfterSeconds: retryAfter.take(),
          }),
        );
      } else {
        setDone(true);
        // Replace so the single-use token URL leaves history.
        setTimeout(() => router.replace(signInUrl), 3000);
      }
    } catch (err: unknown) {
      Sentry.captureException(
        err instanceof Error ? err : new Error(String(err)),
        { tags: { subsystem: "auth" } },
      );
      console.error("Reset password error:", err);
      setFailure(humanizeAuthError("reset", { status: 0 }));
    } finally {
      setIsLoading(false);
    }
  };

  const actionTargets: Partial<Record<AuthErrorAction, AuthActionTarget>> = {
    "request-new-link": { kind: "link", href: forgotPasswordUrl },
    "sign-in": { kind: "link", href: signInUrl },
    "contact-support": { kind: "link", href: `mailto:${SUPPORT_EMAIL}` },
  };
  const affordance = failure?.action ? (
    <AuthErrorAffordance
      action={failure.action}
      target={actionTargets[failure.action]}
    />
  ) : null;

  // A link that cannot work waits for the person to read why.
  if (!token || linkError) {
    const copy = humanizeAuthError("reset", {
      code: linkError ?? "INVALID_TOKEN",
    });
    return (
      <AuthTaskPage
        title={copy.title}
        lead={copy.description}
        know={[
          ["Links work once", "Each one lasts 30 minutes."],
          [
            `You can ask for ${RECIPIENT_DAILY_CAP} links a day`,
            "Look in your spam folder too.",
          ],
        ]}
      >
        <div className="flex flex-col gap-3 sm:flex-row">
          <Link
            href={forgotPasswordUrl}
            className={cn(AUTH_PRIMARY, "sm:w-auto")}
          >
            Get a new link
          </Link>
          <Link href={signInUrl} className={cn(AUTH_OUTLINE, "sm:w-auto")}>
            Back to sign in
          </Link>
        </div>
      </AuthTaskPage>
    );
  }

  if (done) {
    return (
      <AuthTaskPage
        title="Your password is changed"
        lead="Sign in with your new password."
      >
        <Link href={signInUrl} className={cn(AUTH_PRIMARY, "sm:w-auto")}>
          Sign in
        </Link>
      </AuthTaskPage>
    );
  }

  const passwordError =
    failure?.field === "password" || failure?.field === "newPassword"
      ? failureSentence(failure)
      : undefined;
  const confirmError = mismatch ? "The two passwords don’t match." : undefined;

  return (
    <AuthTaskPage
      title="Choose a new password"
      lead="Pick one you don’t use anywhere else."
      know={[
        [
          `At least ${PASSWORD_MIN_LENGTH} characters`,
          "A few words you can remember work well.",
        ],
        [
          "Not too long",
          "Up to about 72 letters or numbers. Emoji and some scripts count as more.",
        ],
      ]}
    >
      {failure && !passwordError && (
        <AuthNotice title={failure.title} action={affordance}>
          {failure.description}
        </AuthNotice>
      )}
      <form className="grid gap-5" onSubmit={handleResetPassword}>
        <div className="grid gap-1.5">
          <Label htmlFor="password" className={AUTH_LABEL}>
            New password
          </Label>
          <PasswordInput
            id="password"
            name="password"
            autoComplete="new-password"
            required
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setFailure(null);
              setMismatch(false);
            }}
            disabled={isLoading}
            aria-invalid={passwordError ? true : undefined}
            aria-describedby={
              passwordError ? "password-error password-hint" : "password-hint"
            }
          />
          <FieldError
            id="password-error"
            message={passwordError}
            className={AUTH_FIELD_ERROR}
          />
          <p id="password-hint" className={AUTH_HINT}>
            {PASSWORD_LENGTH_HINT}
          </p>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="confirm-password" className={AUTH_LABEL}>
            Type it again
          </Label>
          <PasswordInput
            id="confirm-password"
            name="confirm-password"
            autoComplete="new-password"
            required
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value);
              setMismatch(false);
            }}
            disabled={isLoading}
            {...invalidProps(confirmError, "confirm-error")}
          />
          <FieldError
            id="confirm-error"
            message={confirmError}
            className={AUTH_FIELD_ERROR}
          />
        </div>

        <button type="submit" className={AUTH_PRIMARY} disabled={isLoading}>
          {isLoading ? "Saving…" : "Save new password"}
        </button>
      </form>
      <Link href={signInUrl} className={AUTH_LINK}>
        Back to sign in
      </Link>
    </AuthTaskPage>
  );
}

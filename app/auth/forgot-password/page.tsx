"use client";

import { SUPPORT_EMAIL } from "@/lib/company";
import * as Sentry from "@sentry/nextjs";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import {
  TurnstileWidget,
  awaitingCaptcha,
  captchaHeaders,
  useTurnstile,
} from "@/components/auth/Turnstile";
import { AuthNotice } from "@/components/auth/AuthNotice";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import {
  AUTH_FIELD,
  AUTH_LABEL,
  AUTH_LINK,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import { authClient, useSession } from "@/lib/auth-client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState, useEffect, useRef } from "react";
import { authHref } from "@/lib/navigation/auth-return";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { cn } from "@/utils/tailwind";
import { AuthCardSkeleton } from "../AuthCardSkeleton";

export default function ForgotPasswordPage() {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <ForgotPassword />
    </Suspense>
  );
}

function ForgotPassword() {
  const router = useRouter();
  const callbackUrl = safeSameOriginPath(useSearchParams().get("callbackUrl"));
  const signInUrl = authHref("signin", callbackUrl);
  const { data: session, isPending } = useSession();
  const [email, setEmail] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  // The address a link was asked for; the answer never says if it has an account.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [failure, setFailure] = useState<AuthErrorCopy | null>(null);
  const retryAfter = useRetryAfterCapture();
  const captcha = useTurnstile();

  // Redirect authenticated users away from forgot-password. `replace` (not
  // push) so /auth/* never lands in history — Back from the dashboard used to
  // remount this page and bounce forward again. Idempotency ref keeps
  // duplicate session-store emissions from queueing repeat navigations.
  const navigatedRef = useRef(false);
  useEffect(() => {
    if (!isPending && session?.user?.id && !navigatedRef.current) {
      navigatedRef.current = true;
      router.replace(callbackUrl || "/dashboard");
    }
  }, [isPending, session, router, callbackUrl]);

  const handleRequestReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setFailure(null);
    if (awaitingCaptcha(captcha)) {
      setFailure(humanizeAuthError("forgot", { code: "MISSING_RESPONSE" }));
      return;
    }
    setIsLoading(true);
    retryAfter.clear();

    try {
      const { error } = await authClient.requestPasswordReset({
        email,
        redirectTo: authHref("reset-password", callbackUrl),
        // Reads `Retry-After` off the 429 (components/auth/useRetryAfterCapture.ts).
        fetchOptions: {
          ...retryAfter.fetchOptions,
          headers: captchaHeaders(captcha),
        },
      });
      if (error) {
        setFailure(
          humanizeAuthError("forgot", error, {
            retryAfterSeconds: retryAfter.take(),
          }),
        );
      } else {
        // The server answers the same way whether or not the address exists.
        setSentTo(email);
      }
    } catch (error: unknown) {
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        { tags: { subsystem: "auth" } },
      );
      console.error("Forgot password error:", error);
      setFailure(humanizeAuthError("forgot", { status: 0 }));
    } finally {
      captcha.reset();
      setIsLoading(false);
    }
  };

  /**
   * Which catalog actions this page can service.
   *
   * Only `contact-support`: the two other actions that can arise here
   * (`retry`, `request-new-link`) are answered by the form itself — the
   * submit button is the retry, and *this page* is the new-link request.
   * Rendering either would be a control that navigates to the page you are
   * already on.
   */
  const actionTargets: Partial<Record<AuthErrorAction, AuthActionTarget>> = {
    "contact-support": { kind: "link", href: `mailto:${SUPPORT_EMAIL}` },
  };

  const know = [
    ["The link lasts 30 minutes", "It works once."],
    [
      `You can ask for ${RECIPIENT_DAILY_CAP} links a day`,
      "Look in your spam folder before you ask again.",
    ],
    [
      "Signed up with Google or LinkedIn?",
      "You may not have a password. Use that button on the sign-in page.",
    ],
  ] as const;

  if (sentTo !== null) {
    return (
      <AuthTaskPage
        title="Check your email"
        lead={
          <>
            If an account exists for <span className="font-bold">{sentTo}</span>
            , we’ve sent a reset link to choose a new password.
          </>
        }
        know={know}
      >
        <Link href={signInUrl} className={cn(AUTH_PRIMARY, "sm:w-auto")}>
          Back to sign in
        </Link>
        <p>
          Wrong email?{" "}
          <button
            type="button"
            onClick={() => setSentTo(null)}
            className={AUTH_LINK}
          >
            Try another one
          </button>
        </p>
      </AuthTaskPage>
    );
  }

  return (
    <AuthTaskPage
      title="Forgot your password?"
      lead="Enter your email and we’ll send you a link to choose a new one."
      know={know}
    >
      {failure && (
        <AuthNotice
          title={failure.title}
          action={
            <AuthErrorAffordance
              action={failure.action}
              target={failure.action && actionTargets[failure.action]}
            />
          }
        >
          {failure.description}
        </AuthNotice>
      )}
      <form className="grid gap-5" onSubmit={handleRequestReset}>
        <div className="grid gap-1.5">
          <Label htmlFor="email" className={AUTH_LABEL}>
            Email
          </Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            placeholder="name@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={isLoading}
            className={AUTH_FIELD}
          />
        </div>

        <TurnstileWidget handle={captcha} />

        <button type="submit" className={AUTH_PRIMARY} disabled={isLoading}>
          {isLoading ? "Sending…" : "Send the link"}
        </button>
      </form>
      <p>
        Remembered it?{" "}
        <Link href={signInUrl} className={AUTH_LINK}>
          Sign in
        </Link>
      </p>
    </AuthTaskPage>
  );
}

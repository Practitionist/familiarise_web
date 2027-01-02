"use client";

import { SUPPORT_EMAIL } from "@/lib/company";
import * as Sentry from "@sentry/nextjs";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import { PasswordInput } from "@/components/auth/PasswordInput";
import { AuthEmailField } from "../AuthEmailField";
import {
  humanizeAuthError,
  isPasskeyCancellation,
  type AuthErrorAction,
  type AuthErrorCopy,
} from "@/lib/labels/auth-errors";
import { signIn, useSession } from "@/lib/auth-client";
import { authHref, pickedTimeReturn } from "@/lib/navigation/auth-return";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import {
  EmailDivider,
  SocialLoginButtons,
} from "@/components/auth/social-login-buttons";
import { useConfiguredSocialProviders } from "@/components/auth/social-providers-context";
import { AuthNotice, failureSentence } from "@/components/auth/AuthNotice";
import {
  AUTH_FIELD_ERROR,
  AUTH_H1,
  AUTH_INLINE_LINK,
  AUTH_LABEL,
  AUTH_LINK,
  AUTH_OUTLINE,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import {
  AuthErrorAffordance,
  type AuthActionTarget,
} from "@/components/auth/AuthErrorAffordance";
import { useRetryAfterCapture } from "@/components/auth/useRetryAfterCapture";
import { markExpectedUnreachable } from "@/lib/auth/expected-auth-failures";
import { Building2, ChevronDown, KeyRound } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect, useMemo, useCallback, Suspense } from "react";
import { useSignedInRedirect } from "../useSignedInRedirect";
import { stashPendingVerification } from "../pending-verification";
import { AuthFormColumnSkeleton } from "../AuthFormSkeleton";
import { PickedTimeNotice } from "../PickedTimeNotice";

export function SignInForm() {
  return (
    <Suspense fallback={<AuthFormColumnSkeleton />}>
      <SignInContent />
    </Suspense>
  );
}

function SignInContent() {
  const router = useRouter();
  const { toast } = useToast();
  const searchParams = useSearchParams();
  const { data: session, isPending, refetch: refetchSession } = useSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [ssoCheck, setSsoCheck] = useState<{
    enforceSSO: boolean;
    organizationName: string;
    ssoBody: {
      providerId: string;
      domain: string;
      callbackURL: string;
      errorCallbackURL: string;
    };
  } | null>(null);
  const [ssoChecking, setSsoChecking] = useState(false);
  // The last refusal, shown under its field or in a box until the next try.
  const [failure, setFailure] = useState<AuthErrorCopy | null>(null);
  const socialProviders = useConfiguredSocialProviders();
  const retryAfter = useRetryAfterCapture();

  const callbackUrl = useMemo(
    () => safeSameOriginPath(searchParams.get("callbackUrl")),
    [searchParams],
  );

  const picked = useMemo(
    () => pickedTimeReturn(searchParams.get("returnTo")),
    [searchParams],
  );

  // A fixed marker set by the revoked-session redirect; it carries no data.
  const wasRevokedElsewhere = searchParams.get("reason") === "session-revoked";
  // The same, from the account settings once the person has changed their email.
  const changedEmail = searchParams.get("reason") === "email-changed";

  // A refused OAuth/SSO callback lands here as `?error=<code>`; the catalog
  // answers unknown codes with the generic sign-in copy, never the raw code.
  const callbackError = searchParams.get("error");
  useEffect(() => {
    if (!callbackError) return;
    const copy = humanizeAuthError("signin", { code: callbackError });
    setFailure({ ...copy, field: undefined });
  }, [callbackError]);

  // Reassurance copy only, derived from the validated callbackUrl.
  const isPurchaseReturn = useMemo(
    () => callbackUrl?.startsWith("/checkout/") ?? false,
    [callbackUrl],
  );

  const onboardingUrl = callbackUrl
    ? `/form/onboarding?callbackUrl=${encodeURIComponent(callbackUrl)}`
    : "/form/onboarding";
  const signUpUrl = authHref("signup", callbackUrl, picked?.href);
  const signInUrl = authHref("signin", callbackUrl, picked?.href);
  const forgotPasswordUrl = authHref("forgot-password", callbackUrl);

  const signedInTarget = useCallback(
    (user: { onboardingCompleted?: boolean | null }) =>
      user.onboardingCompleted ? callbackUrl || "/dashboard" : onboardingUrl,
    [callbackUrl, onboardingUrl],
  );
  useSignedInRedirect(session?.user, refetchSession, signedInTarget);

  if (isPending) {
    return <AuthFormColumnSkeleton />;
  }

  if (session?.user) {
    return (
      <>
        <h1 className={AUTH_H1}>You’re signed in</h1>
        <p role="status">Redirecting…</p>
      </>
    );
  }

  const handleEmailBlur = async () => {
    if (!email || !email.includes("@")) return;
    setSsoChecking(true);
    try {
      const res = await fetch(
        `/api/auth/sso/domain-check?email=${encodeURIComponent(email)}`,
      );
      if (res.ok) {
        const data = await res.json();
        setSsoCheck(
          data.ssoBody
            ? {
                enforceSSO: data.enforceSSO === true,
                organizationName: data.organizationName,
                ssoBody: data.ssoBody,
              }
            : null,
        );
      }
    } catch {
      // ignore — fall through to normal login
    } finally {
      setSsoChecking(false);
    }
  };

  const startSsoSignIn = async (ssoBody: {
    providerId: string;
    domain: string;
    callbackURL: string;
    errorCallbackURL: string;
  }) => {
    setFailure(null);
    try {
      const res = await signIn.sso(ssoBody);
      if (res?.error) {
        const copy = humanizeAuthError("signin", res.error);
        setFailure({ ...copy, field: undefined });
      }
    } catch {
      setFailure(humanizeAuthError("signin", { status: 0 }));
    }
  };

  const handleSSOSignIn = async () => {
    if (!ssoCheck) return;
    await startSsoSignIn(ssoCheck.ssoBody);
  };

  // Manual SSO trigger for IT admins testing their setup before enforcement
  // is turned on. Same domain-check logic as the email blur handler, but
  // immediately fires the redirect if a provider is found.
  const handleManualSSOClick = async () => {
    if (!email || !email.includes("@")) {
      setFailure({
        title: "",
        description:
          "Type your work email here first, then use the company button.",
        field: "email",
      });
      return;
    }
    setSsoChecking(true);
    setFailure(null);
    try {
      const res = await fetch(
        `/api/auth/sso/domain-check?email=${encodeURIComponent(email)}`,
      );
      if (!res.ok) throw new Error("check failed");
      const data = await res.json();
      if (data.ssoBody) {
        setSsoCheck({
          enforceSSO: data.enforceSSO === true,
          organizationName: data.organizationName,
          ssoBody: data.ssoBody,
        });
        await startSsoSignIn(data.ssoBody);
      } else {
        setFailure({
          title: "No company sign-in for this email",
          description:
            "Your company hasn’t set one up here. Sign in another way, or ask your IT admin.",
        });
      }
    } catch {
      setFailure({
        title: "We couldn’t check for a company sign-in",
        description: "Please try again.",
      });
    } finally {
      setSsoChecking(false);
    }
  };

  const handleEmailSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setFailure(null);
    retryAfter.clear();
    setIsLoading(true);

    /** Everything that depends on the *result* of `signIn.email`. */
    const applyResult = (data: object | null | undefined, error: unknown) => {
      if (error) {
        const copy = humanizeAuthError("signin", error, {
          retryAfterSeconds: retryAfter.take(),
        });
        // The server emails a fresh code alongside EMAIL_NOT_VERIFIED.
        if (copy.needsVerification) {
          toast({ title: copy.title, description: copy.description });
          stashPendingVerification(email, password);
          router.push(
            callbackUrl
              ? `/auth/verify-email?callbackUrl=${encodeURIComponent(callbackUrl)}`
              : "/auth/verify-email",
          );
          return;
        }
        setFailure(copy);
        return;
      }
      if (!data) return;
      // An enrolled operator has no session until the authenticator code is
      // verified on the challenge page.
      if ("twoFactorRedirect" in data && data.twoFactorRedirect) {
        toast({ title: "Enter your authenticator code" });
        router.push(
          callbackUrl
            ? `/auth/two-factor?callbackUrl=${encodeURIComponent(callbackUrl)}`
            : "/auth/two-factor",
        );
        return;
      }
      toast({
        title: "Sign In Successful",
        description: callbackUrl
          ? "Redirecting to your destination..."
          : "Redirecting to dashboard...",
      });
      // The session effect above redirects, honouring onboarding status.
    };

    try {
      const { data, error } = await signIn.email({
        email,
        password,
        // `onResponse` here is how the `Retry-After` header is read.
        fetchOptions: retryAfter.fetchOptions,
      });
      applyResult(data, error);
    } catch (error) {
      // A throw means the request never completed. Only transport failures are
      // marked expected; anything else keeps error level.
      const { error: reported, marked } = markExpectedUnreachable(error);
      Sentry.captureException(reported, {
        tags: {
          subsystem: "auth",
          ...(marked ? {} : { auth_unreachable: "false" }),
        },
      });
      console.error("Sign in error:", error);
      setFailure(humanizeAuthError("signin", { status: 0 }));
    } finally {
      setIsLoading(false);
    }
  };

  // A passkey sign-in updates the session store, so the signed-in redirect
  // effect above takes over exactly as after a password sign-in.
  const handlePasskeySignIn = async () => {
    setFailure(null);
    retryAfter.clear();
    setPasskeyBusy(true);
    try {
      const { error } = await signIn.passkey({
        fetchOptions: retryAfter.fetchOptions,
      });
      if (!error) {
        toast({ title: "Sign In Successful" });
        return;
      }
      if (isPasskeyCancellation("code" in error ? error.code : null)) return;
      const copy = humanizeAuthError("signin", error, {
        retryAfterSeconds: retryAfter.take(),
      });
      setFailure({ ...copy, field: undefined });
    } catch {
      setFailure(humanizeAuthError("signin", { status: 0 }));
    } finally {
      setPasskeyBusy(false);
    }
  };

  // Rebuilt per render: the callbacks close over this render's email/ssoCheck.
  // `sign-in` is omitted because the visitor is already here.
  const actionTargets: Partial<Record<AuthErrorAction, AuthActionTarget>> = {
    "forgot-password": { kind: "link", href: forgotPasswordUrl },
    "request-new-link": { kind: "link", href: forgotPasswordUrl },
    "sign-up": { kind: "link", href: signUpUrl },
    "switch-to-sso": {
      kind: "callback",
      onClick: () => void handleManualSSOClick(),
      disabled: ssoChecking,
    },
    "contact-support": { kind: "link", href: `mailto:${SUPPORT_EMAIL}` },
  };

  const enforced = ssoCheck?.enforceSSO === true;
  const fieldShown =
    failure?.field === "email" || (!enforced && failure?.field === "password")
      ? failure.field
      : null;
  const emailError =
    failure && fieldShown === "email" ? failureSentence(failure) : undefined;
  const passwordError =
    failure && fieldShown === "password" ? failureSentence(failure) : undefined;
  // "Forgot password?" already sits beside the password field.
  const affordance =
    failure?.action &&
    !(fieldShown === "password" && failure.action === "forgot-password") ? (
      <AuthErrorAffordance
        action={failure.action}
        target={actionTargets[failure.action]}
      />
    ) : null;
  const clearField = (field: "email" | "password") =>
    setFailure((f) => (f?.field === field ? null : f));

  return (
    <>
      <h1 className={AUTH_H1}>Sign in</h1>
      {/* A guest bounced from checkout must see their selection survived. */}
      {picked && <PickedTimeNotice picked={picked} />}
      {isPurchaseReturn && !picked && (
        <AuthNotice tone="good" title="You’re almost there">
          Your selection is saved. Sign in and it carries on where you left off.
        </AuthNotice>
      )}
      {changedEmail && (
        <AuthNotice tone="good" title="Your email is changed">
          Every device was signed out. Sign in with your new address.
        </AuthNotice>
      )}
      {wasRevokedElsewhere && (
        <AuthNotice tone="info" title="You were signed out">
          It happened on this device or another one. Sign in again to continue.
        </AuthNotice>
      )}
      {failure && !fieldShown && (
        <AuthNotice title={failure.title} action={affordance}>
          {failure.description}
        </AuthNotice>
      )}
      {!enforced && socialProviders.length > 0 && (
        <>
          <SocialLoginButtons
            callbackURL={callbackUrl || "/dashboard"}
            newUserCallbackURL={onboardingUrl}
            errorCallbackURL={signInUrl}
            isLoading={isLoading}
            onFailure={setFailure}
          />
          <EmailDivider />
        </>
      )}
      <form onSubmit={handleEmailSignIn} className="flex flex-col gap-5">
        <AuthEmailField
          value={email}
          onChange={(v) => {
            setEmail(v);
            clearField("email");
          }}
          onBlur={handleEmailBlur}
          disabled={isLoading || ssoChecking}
          error={emailError}
          action={fieldShown === "email" ? affordance : null}
        />
        {!enforced && (
          <div className="grid gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <Label htmlFor="password" className={AUTH_LABEL}>
                Password
              </Label>
              <Link href={forgotPasswordUrl} className={AUTH_LINK}>
                Forgot password?
              </Link>
            </div>
            <PasswordInput
              id="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                clearField("password");
              }}
              required
              disabled={isLoading}
              {...invalidProps(passwordError, "password-error")}
            />
            <FieldError
              id="password-error"
              message={passwordError}
              className={AUTH_FIELD_ERROR}
            />
            {fieldShown === "password" ? affordance : null}
          </div>
        )}
        {ssoCheck?.enforceSSO ? (
          <>
            <AuthNotice
              tone="info"
              title={`${ssoCheck.organizationName} uses its own sign-in`}
            >
              Use the button below. Password, Google and LinkedIn sign-in are
              turned off for this email.
            </AuthNotice>
            <button
              type="button"
              className={AUTH_PRIMARY}
              onClick={handleSSOSignIn}
            >
              Sign in with {ssoCheck.organizationName}
            </button>
          </>
        ) : (
          <button
            type="submit"
            className={AUTH_PRIMARY}
            disabled={isLoading || passkeyBusy}
          >
            {isLoading ? "Signing in…" : "Sign in"}
          </button>
        )}
        {ssoCheck && !ssoCheck.enforceSSO && (
          <button
            type="button"
            className={AUTH_OUTLINE}
            onClick={handleSSOSignIn}
            disabled={isLoading}
          >
            Sign in with {ssoCheck.organizationName}
          </button>
        )}
      </form>
      {!enforced && (
        <details className="group border-t border-zinc-200">
          <summary className="flex min-h-[3.25rem] cursor-pointer list-none items-center justify-between gap-3 font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-zinc-950 [&::-webkit-details-marker]:hidden">
            Work or staff sign-in
            <ChevronDown
              aria-hidden="true"
              className="h-5 w-5 shrink-0 transition-transform group-open:rotate-180"
            />
          </summary>
          <div className="space-y-3 py-2">
            <button
              type="button"
              className={AUTH_OUTLINE}
              onClick={() => void handleManualSSOClick()}
              disabled={isLoading || ssoChecking}
            >
              <Building2 aria-hidden="true" className="h-5 w-5" />
              {ssoChecking ? "Checking…" : "Sign in with your company"}
            </button>
            <button
              type="button"
              className={AUTH_OUTLINE}
              onClick={() => void handlePasskeySignIn()}
              disabled={isLoading || passkeyBusy}
            >
              <KeyRound aria-hidden="true" className="h-5 w-5" />
              {passkeyBusy
                ? "Waiting for your passkey…"
                : "Staff: use a passkey"}
            </button>
          </div>
        </details>
      )}
      <div className="space-y-2 border-t border-zinc-200 pt-3">
        <p>
          New here?{" "}
          <Link href={signUpUrl} className={AUTH_LINK}>
            Create a free account
          </Link>
        </p>
        <p className="text-[0.9375rem] text-zinc-600">
          By signing in, you agree to our{" "}
          <Link
            href="/terms"
            target="_blank"
            rel="noopener noreferrer"
            className={AUTH_INLINE_LINK}
          >
            Terms of Service
          </Link>{" "}
          and{" "}
          <Link
            href="/privacy"
            target="_blank"
            rel="noopener noreferrer"
            className={AUTH_INLINE_LINK}
          >
            Privacy Policy
          </Link>
          .
        </p>
      </div>
    </>
  );
}

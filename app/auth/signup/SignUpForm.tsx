"use client";

import { SUPPORT_EMAIL } from "@/lib/company";
import * as Sentry from "@sentry/nextjs";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { signIn, signUp, useSession } from "@/lib/auth-client";
import { authHref, pickedTimeReturn } from "@/lib/navigation/auth-return";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import { setPendingReferral } from "@/lib/pending-referral";
import { DisplayNameSchema } from "@/schemas/auth";
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_LENGTH_HINT,
  passwordTooLong,
} from "@/lib/auth/password-rules";
import { ReferralCodeField } from "./ReferralCodeField";
import {
  referralCheckText,
  useReferralCodeCheck,
} from "./useReferralCodeCheck";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import { PasswordInput } from "@/components/auth/PasswordInput";
import { AuthEmailField } from "../AuthEmailField";
import {
  humanizeAuthError,
  type AuthErrorAction,
  type AuthErrorCopy,
} from "@/lib/labels/auth-errors";
import {
  EmailDivider,
  SocialLoginButtons,
} from "@/components/auth/social-login-buttons";
import { AuthNotice, failureSentence } from "@/components/auth/AuthNotice";
import {
  AUTH_FIELD,
  AUTH_FIELD_ERROR,
  AUTH_H1,
  AUTH_HINT,
  AUTH_INLINE_LINK,
  AUTH_LABEL,
  AUTH_LINK,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import { useConfiguredSocialProviders } from "@/components/auth/social-providers-context";
import {
  AuthErrorAffordance,
  type AuthActionTarget,
} from "@/components/auth/AuthErrorAffordance";
import { useRetryAfterCapture } from "@/components/auth/useRetryAfterCapture";
import {
  TurnstileWidget,
  awaitingCaptcha,
  captchaHeaders,
  useTurnstile,
} from "@/components/auth/Turnstile";
import { markExpectedUnreachable } from "@/lib/auth/expected-auth-failures";
import { cn } from "@/utils/tailwind";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useSignedInRedirect } from "../useSignedInRedirect";
import { stashPendingVerification } from "../pending-verification";
import { AuthFormColumnSkeleton } from "../AuthFormSkeleton";
import { PickedTimeNotice } from "../PickedTimeNotice";

/**
 * A thrown Better Auth `APIError` keeps `{ code, message }` in `body`; the
 * message is read only so the catalog can pick a field, never shown.
 */
function thrownAuthError(error: unknown): {
  code?: string;
  status?: number;
  message?: string;
} {
  if (!error || typeof error !== "object") return {};
  const e = error as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
    body?: unknown;
    response?: unknown;
  };
  const body =
    e.body && typeof e.body === "object"
      ? (e.body as { code?: unknown; message?: unknown })
      : {};
  return {
    ...(typeof e.code === "string" ? { code: e.code } : {}),
    ...(typeof body.code === "string" ? { code: body.code } : {}),
    ...(typeof e.status === "number" ? { status: e.status } : {}),
    ...(typeof body.message === "string" ? { message: body.message } : {}),
  };
}

export function SignUpForm() {
  return (
    <Suspense fallback={<AuthFormColumnSkeleton />}>
      <SignUpContent />
    </Suspense>
  );
}

function SignUpContent() {
  const { toast } = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const referralCode = searchParams.get("ref");
  const callbackUrl = searchParams.get("callbackUrl");
  const { data: session, isPending, refetch: refetchSession } = useSession();
  const socialProviders = useConfiguredSocialProviders();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [refCode, setRefCode] = useState(referralCode || "");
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
  const retryAfter = useRetryAfterCapture();
  const captcha = useTurnstile();
  const refParamCheck = useReferralCodeCheck(
    referralCode ?? "",
    !!referralCode,
  );

  const safeCallbackUrl = safeSameOriginPath(callbackUrl);
  const callbackQuery = safeCallbackUrl
    ? `callbackUrl=${encodeURIComponent(safeCallbackUrl)}`
    : "";
  const onboardingUrl = callbackQuery
    ? `/form/onboarding?${callbackQuery}`
    : "/form/onboarding";
  const picked = pickedTimeReturn(searchParams.get("returnTo"));
  const signInUrl = authHref("signin", safeCallbackUrl, picked?.href);
  const signUpUrl = authHref("signup", safeCallbackUrl, picked?.href);

  // Replace, never push: /auth/* in history makes Back bounce forward again.
  const signedInTarget = useCallback(
    (user: { onboardingCompleted?: boolean | null }) =>
      user.onboardingCompleted
        ? safeCallbackUrl || "/dashboard"
        : onboardingUrl,
    [safeCallbackUrl, onboardingUrl],
  );
  useSignedInRedirect(session?.user, refetchSession, signedInTarget);

  // Stashed at first touch so it survives OAuth and verification; applied on
  // the onboarding landing. No code here never wipes an earlier stash.
  useEffect(() => {
    if (refCode) setPendingReferral(refCode);
  }, [refCode]);

  // A refused OAuth callback lands here as `?error=<code>`; unknown codes get
  // the generic sign-up copy, never the raw code.
  const callbackError = searchParams.get("error");
  useEffect(() => {
    if (!callbackError) return;
    const copy = humanizeAuthError("signup", { code: callbackError });
    setFailure({ ...copy, field: undefined });
  }, [callbackError]);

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
          data.enforceSSO
            ? {
                enforceSSO: true,
                organizationName: data.organizationName,
                ssoBody: data.ssoBody,
              }
            : null,
        );
      }
    } catch {
      // ignore — fall through to normal signup
    } finally {
      setSsoChecking(false);
    }
  };

  const handleSSOSignIn = async () => {
    if (!ssoCheck) return;
    setFailure(null);
    try {
      const res = await signIn.sso(ssoCheck.ssoBody);
      if (res?.error) {
        const copy = humanizeAuthError("signup", res.error);
        setFailure({ ...copy, field: undefined });
      }
    } catch {
      setFailure(humanizeAuthError("signup", { status: 0 }));
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setFailure(null);
    retryAfter.clear();
    const parsedName = DisplayNameSchema.safeParse(name);
    if (!parsedName.success) {
      setFailure({
        title: "",
        description: parsedName.error.issues[0]?.message ?? "Enter your name.",
        field: "name",
      });
      return;
    }
    if (passwordTooLong(password)) {
      setFailure(humanizeAuthError("signup", { code: "PASSWORD_TOO_LONG" }));
      return;
    }
    if (awaitingCaptcha(captcha)) {
      setFailure(humanizeAuthError("signup", { code: "MISSING_RESPONSE" }));
      return;
    }
    setIsLoading(true);

    /** Everything that depends on the *result* of `signUp.email`. */
    const applyResult = (error: unknown) => {
      if (error) {
        const copy = humanizeAuthError("signup", error, {
          retryAfterSeconds: retryAfter.take(),
        });
        setFailure(copy);
        return;
      }
      // New and existing emails answer identically; the code entry page is
      // the next step either way.
      toast({ title: "Check your email for a 6-digit code" });
      stashPendingVerification(email, password);
      router.push(
        callbackQuery
          ? `/auth/verify-email?${callbackQuery}`
          : "/auth/verify-email",
      );
    };

    try {
      const { error } = await signUp.email({
        name: parsedName.data,
        email,
        password,
        // `onResponse` here is how the `Retry-After` header is read.
        fetchOptions: {
          ...retryAfter.fetchOptions,
          headers: captchaHeaders(captcha),
        },
      });
      applyResult(error);
    } catch (error: unknown) {
      // Only transport failures are marked expected; anything else keeps
      // error level.
      const { error: reported, marked } = markExpectedUnreachable(error);
      Sentry.captureException(reported, {
        tags: {
          subsystem: "auth",
          ...(marked ? {} : { auth_unreachable: "false" }),
        },
      });
      console.error("Sign up error:", error);
      const thrown = thrownAuthError(error);
      const copy = humanizeAuthError(
        "signup",
        // No status means the request never completed: "couldn't reach".
        { ...thrown, status: thrown.status ?? 0 },
        { retryAfterSeconds: retryAfter.take() },
      );
      setFailure(copy);
    } finally {
      captcha.reset();
      setIsLoading(false);
    }
  };

  // Rebuilt per render: the SSO callback closes over this render's ssoCheck.
  const actionTargets: Partial<Record<AuthErrorAction, AuthActionTarget>> = {
    "sign-in": { kind: "link", href: signInUrl },
    "switch-to-sso": {
      kind: "callback",
      onClick: () => void handleSSOSignIn(),
    },
    "contact-support": { kind: "link", href: `mailto:${SUPPORT_EMAIL}` },
  };

  const enforced = ssoCheck?.enforceSSO === true;
  // An unrecognised `?ref=` falls back to the editable field.
  const showReferralField = !referralCode || refParamCheck.state === "invalid";
  const fieldShown =
    failure?.field === "name" ||
    failure?.field === "email" ||
    (!enforced && failure?.field === "password")
      ? failure.field
      : null;
  const errorFor = (field: "name" | "email" | "password") =>
    failure && fieldShown === field ? failureSentence(failure) : undefined;
  const nameError = errorFor("name");
  const passwordError = errorFor("password");
  const affordance = failure?.action ? (
    <AuthErrorAffordance
      action={failure.action}
      target={actionTargets[failure.action]}
    />
  ) : null;
  const clearField = (field: "name" | "email" | "password") =>
    setFailure((f) => (f?.field === field ? null : f));

  return (
    <>
      <h1 className={AUTH_H1}>Create your account</h1>
      {picked && <PickedTimeNotice picked={picked} />}
      {failure && !fieldShown && (
        <AuthNotice title={failure.title} action={affordance}>
          {failure.description}
        </AuthNotice>
      )}
      {!enforced && socialProviders.length > 0 && (
        <>
          <SocialLoginButtons
            callbackURL={safeCallbackUrl || "/dashboard"}
            newUserCallbackURL={onboardingUrl}
            errorCallbackURL={signUpUrl}
            isLoading={isLoading}
            onFailure={setFailure}
          />
          <EmailDivider />
        </>
      )}
      <form onSubmit={handleSignUp} className="flex flex-col gap-5">
        <div className="grid gap-1.5">
          <Label htmlFor="name" className={AUTH_LABEL}>
            Your name
          </Label>
          <Input
            id="name"
            name="name"
            autoComplete="name"
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clearField("name");
            }}
            required
            disabled={isLoading}
            className={AUTH_FIELD}
            {...invalidProps(nameError, "name-error")}
          />
          <FieldError
            id="name-error"
            message={nameError}
            className={AUTH_FIELD_ERROR}
          />
        </div>
        <AuthEmailField
          value={email}
          onChange={(v) => {
            setEmail(v);
            clearField("email");
          }}
          onBlur={handleEmailBlur}
          disabled={isLoading || ssoChecking}
          error={errorFor("email")}
          action={fieldShown === "email" ? affordance : null}
        />
        {!enforced && (
          <div className="grid gap-1.5">
            <Label htmlFor="password" className={AUTH_LABEL}>
              Password
            </Label>
            <PasswordInput
              id="password"
              name="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                clearField("password");
              }}
              required
              minLength={PASSWORD_MIN_LENGTH}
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
            {fieldShown === "password" ? affordance : null}
          </div>
        )}
        {showReferralField && !enforced && (
          <ReferralCodeField
            value={refCode}
            onChange={setRefCode}
            disabled={isLoading}
          />
        )}
        {!showReferralField && !enforced && (
          <output
            className={cn(
              "block rounded-2xl border p-4 text-[0.9375rem]",
              refParamCheck.state === "valid"
                ? "border-emerald-300 bg-emerald-50 text-emerald-950"
                : "border-zinc-300 bg-zinc-50",
            )}
          >
            Referral code <span className="font-bold">{referralCode}</span>
            {refParamCheck.state === "idle"
              ? " will be checked when your account is set up."
              : `: ${referralCheckText(refParamCheck)}`}
          </output>
        )}
        {!enforced && <TurnstileWidget handle={captcha} />}
        {!enforced && (
          <button type="submit" className={AUTH_PRIMARY} disabled={isLoading}>
            {isLoading ? "Creating your account…" : "Create account"}
          </button>
        )}
      </form>

      {ssoCheck?.enforceSSO && (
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
      )}

      <div className="space-y-2 border-t border-zinc-200 pt-3">
        <p>
          Already have an account?{" "}
          <Link href={signInUrl} className={AUTH_LINK}>
            Sign in
          </Link>
        </p>
        <p className="text-[0.9375rem] text-zinc-600">
          By creating an account, you agree to our{" "}
          <Link
            href="/terms"
            target="_blank"
            rel="noopener noreferrer"
            className={AUTH_INLINE_LINK}
          >
            Terms of Service
          </Link>
          . Our{" "}
          <Link
            href="/privacy"
            target="_blank"
            rel="noopener noreferrer"
            className={AUTH_INLINE_LINK}
          >
            Privacy Policy
          </Link>{" "}
          says how we use your data. We ask for your consent when you set up
          your account.
        </p>
      </div>
    </>
  );
}

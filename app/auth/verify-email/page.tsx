"use client";

import { SUPPORT_EMAIL } from "@/lib/company";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/auth/PasswordInput";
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
import {
  TurnstileWidget,
  awaitingCaptcha,
  captchaHeaders,
  useTurnstile,
} from "@/components/auth/Turnstile";
import { AuthNotice, failureSentence } from "@/components/auth/AuthNotice";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import {
  AUTH_CODE_FIELD,
  AUTH_FIELD,
  AUTH_FIELD_ERROR,
  AUTH_LABEL,
  AUTH_LINK,
  AUTH_OUTLINE,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import { emailOtp, useSession } from "@/lib/auth-client";
import {
  clearPendingVerification,
  readPendingVerificationEmail,
  readPendingVerificationPassword,
} from "../pending-verification";
import { safeSameOriginPath } from "@/lib/navigation/safe-path";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { z } from "zod";
import { AuthCardSkeleton } from "../AuthCardSkeleton";
import { cn } from "@/utils/tailwind";

const CODE_LENGTH = 6;
const RESEND_COOLDOWN_SECONDS = 60;
const EmailSchema = z.string().trim().email();
// The verify response's user carries the additional fields untyped.
const OnboardedSchema = z.object({ onboardingCompleted: z.literal(true) });

export default function VerifyEmail() {
  return (
    <Suspense fallback={<AuthCardSkeleton />}>
      <VerifyEmailContent />
    </Suspense>
  );
}

function VerifyEmailContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session, isPending } = useSession();
  const callbackUrl = safeSameOriginPath(searchParams.get("callbackUrl"));
  const onboardingUrl = callbackUrl
    ? `/form/onboarding?callbackUrl=${encodeURIComponent(callbackUrl)}`
    : "/form/onboarding";
  const signInUrl = callbackUrl
    ? `/auth/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`
    : "/auth/signin";
  // Sign-up and sign-in send a code, then stash the address for this tab.
  const [presetEmail, setPresetEmail] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [askPassword, setAskPassword] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [errorCopy, setErrorCopy] = useState<AuthErrorCopy | null>(null);
  const verifyRetryAfter = useRetryAfterCapture();
  const resendRetryAfter = useRetryAfterCapture();
  const captcha = useTurnstile();

  useEffect(() => {
    const kept = readPendingVerificationPassword();
    setPassword(kept);
    setAskPassword(!kept);
    const stashed = EmailSchema.safeParse(readPendingVerificationEmail() ?? "");
    if (!stashed.success) return;
    setPresetEmail(stashed.data);
    setEmail(stashed.data);
    setCooldown(RESEND_COOLDOWN_SECONDS);
  }, []);

  const sessionUser = session?.user;
  useEffect(() => {
    if (verified || !sessionUser?.emailVerified) return;
    router.replace(
      sessionUser.onboardingCompleted
        ? callbackUrl || "/dashboard"
        : onboardingUrl,
    );
  }, [verified, sessionUser, router, callbackUrl, onboardingUrl]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const parsedEmail = (): string | null => {
    const parsed = EmailSchema.safeParse(email);
    if (parsed.success) return parsed.data;
    setErrorCopy(humanizeAuthError("verify", { code: "INVALID_EMAIL" }));
    return null;
  };

  const handleResend = async () => {
    if (cooldown > 0 || resending) return;
    const target = parsedEmail();
    if (!target) return;
    if (awaitingCaptcha(captcha)) {
      setErrorCopy(humanizeAuthError("verify", { code: "MISSING_RESPONSE" }));
      return;
    }
    setResending(true);
    setErrorCopy(null);
    setSentTo(null);
    resendRetryAfter.clear();
    try {
      const { error } = await emailOtp.sendVerificationOtp({
        email: target,
        type: "email-verification",
        fetchOptions: {
          ...resendRetryAfter.fetchOptions,
          headers: captchaHeaders(captcha),
        },
      });
      if (error) {
        const wait = resendRetryAfter.take();
        if (wait) setCooldown(wait);
        setErrorCopy(
          humanizeAuthError("verify", error, { retryAfterSeconds: wait }),
        );
        return;
      }
      setCode("");
      setCooldown(RESEND_COOLDOWN_SECONDS);
      setSentTo(target);
    } catch {
      setErrorCopy(humanizeAuthError("verify", { status: 0 }));
    } finally {
      captcha.reset();
      setResending(false);
    }
  };

  const handleVerify = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (code.length !== CODE_LENGTH || verifying) return;
    const target = parsedEmail();
    if (!target) return;
    setVerifying(true);
    setErrorCopy(null);
    setSentTo(null);
    verifyRetryAfter.clear();
    try {
      // The client's type does not know the password our server also requires.
      const proof = { email: target, otp: code, password };
      const { data, error } = await emailOtp.verifyEmail({
        ...proof,
        fetchOptions: verifyRetryAfter.fetchOptions,
      });
      if (error) {
        const copy = humanizeAuthError("verify", error, {
          retryAfterSeconds: verifyRetryAfter.take(),
        });
        setErrorCopy(copy);
        if (copy.field === "code") setCode("");
        if (copy.field === "password") {
          setPassword("");
          setAskPassword(true);
        }
        return;
      }
      setVerified(true);
      clearPendingVerification();
      const onboarded = OnboardedSchema.safeParse(data.user);
      router.replace(
        onboarded.success ? callbackUrl || "/dashboard" : onboardingUrl,
      );
    } catch {
      setErrorCopy(humanizeAuthError("verify", { status: 0 }));
    } finally {
      setVerifying(false);
    }
  };

  // The permanent resend button services `resend-verification`.
  const actionTargets: Partial<Record<AuthErrorAction, AuthActionTarget>> = {
    "sign-in": { kind: "link", href: signInUrl },
    "forgot-password": { kind: "link", href: "/auth/forgot-password" },
    "contact-support": { kind: "link", href: `mailto:${SUPPORT_EMAIL}` },
  };
  const errorTarget = errorCopy?.action
    ? actionTargets[errorCopy.action]
    : undefined;
  const codeError =
    errorCopy?.field === "code" ? failureSentence(errorCopy) : undefined;
  const emailError =
    !presetEmail && errorCopy?.field === "email"
      ? failureSentence(errorCopy)
      : undefined;
  const passwordError =
    askPassword && errorCopy?.field === "password"
      ? failureSentence(errorCopy)
      : undefined;
  const formError =
    errorCopy && !codeError && !emailError && !passwordError ? errorCopy : null;

  if (isPending || verified || sessionUser?.emailVerified) {
    return <AuthCardSkeleton />;
  }

  const affordance = (
    <AuthErrorAffordance action={errorCopy?.action} target={errorTarget} />
  );
  let resendLabel = "Send a new code";
  if (resending) resendLabel = "Sending…";
  else if (cooldown > 0) resendLabel = `Send a new code in ${cooldown}s`;

  return (
    <AuthTaskPage
      title="Check your email"
      lead={
        presetEmail ? (
          <>
            We emailed a 6-digit code to{" "}
            <span className="font-bold">{presetEmail}</span>. It expires in 10
            minutes.
          </>
        ) : (
          "Enter your email and the 6-digit code we sent you. Codes expire in 10 minutes."
        )
      }
      know={[
        ["The code lasts 10 minutes", "After that, send a new one."],
        [
          "Can’t see it?",
          "Look in your spam or promotions folder. It can take a minute.",
        ],
        [
          `You can ask for ${RECIPIENT_DAILY_CAP} codes a day`,
          "Wait 60 seconds between them.",
        ],
      ]}
    >
      {sentTo && (
        <AuthNotice tone="good" title="Code sent">
          {/* Always shown: the cap is enforced after the response, and naming
              it only when hit would reveal that the address has an account. */}
          If {sentTo} can receive mail and is waiting to be verified, a new code
          is on its way. It expires in 10 minutes. You can request at most{" "}
          {RECIPIENT_DAILY_CAP} codes a day.
        </AuthNotice>
      )}
      {formError && (
        <AuthNotice title={formError.title} action={affordance}>
          {formError.description}
        </AuthNotice>
      )}

      <form onSubmit={handleVerify} className="grid gap-5">
        {!presetEmail && (
          <div className="grid gap-1.5">
            <Label htmlFor="email" className={AUTH_LABEL}>
              Email
            </Label>
            <Input
              id="email"
              type="email"
              name="email"
              placeholder="name@example.com"
              autoCapitalize="none"
              autoComplete="email"
              autoCorrect="off"
              autoFocus
              required
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setErrorCopy(null);
              }}
              disabled={verifying}
              className={AUTH_FIELD}
              {...invalidProps(emailError, "email-error")}
            />
            <FieldError
              id="email-error"
              message={emailError}
              className={AUTH_FIELD_ERROR}
            />
          </div>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="code" className={AUTH_LABEL}>
            6-digit code
          </Label>
          <Input
            id="code"
            name="code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={CODE_LENGTH}
            autoFocus={!!presetEmail}
            required
            placeholder="000000"
            className={cn(AUTH_FIELD, AUTH_CODE_FIELD)}
            value={code}
            onChange={(e) => {
              setCode(e.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH));
              setErrorCopy(null);
            }}
            disabled={verifying}
            {...invalidProps(codeError, "code-error")}
          />
          <FieldError
            id="code-error"
            message={codeError}
            className={AUTH_FIELD_ERROR}
          />
          {codeError ? affordance : null}
        </div>
        {askPassword && (
          <SignUpPasswordField
            value={password}
            onChange={(value) => {
              setPassword(value);
              setErrorCopy(null);
            }}
            disabled={verifying}
            error={passwordError}
            affordance={affordance}
          />
        )}
        <button
          type="submit"
          className={AUTH_PRIMARY}
          disabled={verifying || code.length !== CODE_LENGTH || !password}
        >
          {verifying ? "Verifying…" : "Verify email"}
        </button>
      </form>

      <TurnstileWidget handle={captcha} />

      <button
        type="button"
        className={AUTH_OUTLINE}
        onClick={() => void handleResend()}
        disabled={resending || cooldown > 0}
      >
        {resendLabel}
      </button>

      <p>
        Already verified?{" "}
        <Link href={signInUrl} className={AUTH_LINK}>
          Sign in
        </Link>
      </p>
    </AuthTaskPage>
  );
}

/** Shown when this tab no longer holds the password typed at sign-up. */
function SignUpPasswordField({
  value,
  onChange,
  disabled,
  error,
  affordance,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  error: string | undefined;
  affordance: React.ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor="password" className={AUTH_LABEL}>
        Password you signed up with
      </Label>
      <PasswordInput
        id="password"
        name="password"
        autoComplete="current-password"
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        {...invalidProps(error, "password-error")}
      />
      <FieldError
        id="password-error"
        message={error}
        className={AUTH_FIELD_ERROR}
      />
      {error ? affordance : null}
    </div>
  );
}

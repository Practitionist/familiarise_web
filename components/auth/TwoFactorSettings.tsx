/**
 * Two-factor enrolment and backup-code management for operators.
 *
 * Mounted on /auth/two-factor/setup (the only page an unenrolled operator can
 * open, see `requireOperatorAwaitingTwoFactor` in lib/auth-guard.ts) and on
 * the back-office settings page once enrolled.
 *
 * ## The one thing that must not regress
 *
 * `twoFactorEnabled` is set to `true` only after a successful TOTP
 * verification (the plugin's own `verifyTotp`, not `skipVerificationOnEnable`),
 * so this component must show the "enter the code from your app" step and only
 * then report success. Setting the flag without a working authenticator would
 * satisfy the gate with a factor nobody can produce.
 *
 * There is no "turn off": 2FA is mandatory for operators and lib/auth.ts
 * refuses `/two-factor/disable` for them. A lost authenticator is recovered
 * with a backup code or an admin reset from the Team page.
 */

"use client";

import { useCallback, useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

import { AUTH_LINK } from "@/components/auth/auth-styles";
import { PasskeyList } from "@/components/auth/PasskeyList";
import { invalidProps } from "@/components/ui/field-error";
import { toast } from "@/components/ui/use-toast";
import { authClient } from "@/lib/auth-client";
import { withReauth } from "@/lib/auth/reauth-client";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import { AUTH_ERROR_COPY, humanizeAuthError } from "@/lib/labels/auth-errors";
import { cn } from "@/utils/tailwind";

type Phase = "loading" | "idle" | "enrolling";

interface TotpSetup {
  totpURI: string;
  secret: string;
  backupCodes: string[];
}

const ERROR_ID = "tfa-error";
const QR_LABEL = "QR code to scan with your authenticator app";

const inputClass =
  "h-12 w-full max-w-sm rounded-xl border border-zinc-300 bg-white px-3 text-base text-zinc-950 aria-[invalid=true]:border-red-600";
const buttonClass =
  "inline-flex min-h-11 items-center justify-center rounded-xl border-2 px-4 py-2 font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-zinc-950 disabled:cursor-not-allowed disabled:opacity-60";
const primaryButton = `${buttonClass} border-zinc-950 bg-zinc-950 text-white`;
const secondaryButton = `${buttonClass} border-zinc-300 bg-white text-zinc-950 hover:bg-zinc-50`;

/** The setup page shows all three, so a person sees how much is left. */
const STEPS = [
  "Confirm your password",
  "Scan this with your app",
  "Save your backup codes",
] as const;

/** One block of this component: a numbered step on the setup page, a section in Settings. */
function Block({
  step,
  title,
  children,
}: Readonly<{ step?: number; title: string; children: React.ReactNode }>) {
  if (!step) {
    return (
      <section className="rounded-2xl border border-zinc-200 bg-white p-5 text-zinc-950 md:p-6">
        <h2 className="text-lg font-semibold">{title}</h2>
        {children}
      </section>
    );
  }
  return (
    <ol className="min-w-0 space-y-4">
      {STEPS.map((name, index) => {
        const number = index + 1;
        const current = number === step;
        return (
          <li
            key={name}
            aria-current={current ? "step" : undefined}
            className={cn(
              "rounded-2xl border border-zinc-200 p-5 md:p-6",
              !current && "bg-zinc-50",
            )}
          >
            <div className="flex items-center gap-3.5">
              <span
                aria-hidden="true"
                className={cn(
                  "flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-zinc-950 font-bold",
                  current && "bg-zinc-950 text-white",
                )}
              >
                {number}
              </span>
              <h2 className="text-lg font-semibold">
                {name}
                {number < step && (
                  <span className="font-normal text-zinc-600"> Done</span>
                )}
              </h2>
            </div>
            {current ? <div className="mt-4">{children}</div> : null}
          </li>
        );
      })}
    </ol>
  );
}

/** The base32 secret inside the otpauth:// URI, for manual entry. */
function secretOf(totpURI: string): string {
  try {
    return new URL(totpURI).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
}

/** Groups of four, which authenticator apps accept with the spaces. */
function chunkSecret(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}

function backupCodesText(codes: readonly string[]): string {
  return [
    "Familiarise backup codes",
    "Each code signs you in once if you lose your authenticator app.",
    "",
    ...codes,
    "",
  ].join("\n");
}

export function SetupSignOutButton() {
  const [signingOut, setSigningOut] = useState(false);

  return (
    <button
      type="button"
      disabled={signingOut}
      onClick={() => {
        setSigningOut(true);
        void signOutEverywhere();
      }}
      className={AUTH_LINK}
    >
      {signingOut ? "Signing out…" : "Sign out"}
    </button>
  );
}

function BackupCodes({
  codes,
  continueHref,
}: Readonly<{ codes: readonly string[]; continueHref?: string }>) {
  const [acknowledged, setAcknowledged] = useState(false);

  async function copyCodes() {
    try {
      await navigator.clipboard.writeText(backupCodesText(codes));
      toast({ title: "Backup codes copied" });
    } catch {
      toast({
        title: "Couldn't copy the codes",
        description: "Select them and copy them by hand, or download them.",
        variant: "destructive",
      });
    }
  }

  function downloadCodes() {
    const url = URL.createObjectURL(
      new Blob([backupCodesText(codes)], { type: "text/plain;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "familiarise-backup-codes.txt";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return (
    <div className="mt-4 space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950">
      <p className="font-bold">
        Save these backup codes now — they are shown once. Each one signs you in
        once if you lose your authenticator.
      </p>
      <p className="text-sm">
        Leaving or reloading this page loses these codes. You can generate new
        ones later from Settings using your password.
      </p>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1 break-all font-mono text-base">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void copyCodes()}
          className={secondaryButton}
        >
          Copy codes
        </button>
        <button
          type="button"
          onClick={downloadCodes}
          className={secondaryButton}
        >
          Download .txt
        </button>
      </div>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 font-semibold">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          className="h-5 w-5 shrink-0 accent-zinc-950"
        />
        <span>I have saved my backup codes</span>
      </label>
      {continueHref ? (
        <button
          type="button"
          disabled={!acknowledged}
          onClick={() => window.location.assign(continueHref)}
          className={primaryButton}
        >
          I&apos;ve saved these codes — continue
        </button>
      ) : null}
    </div>
  );
}

export function TwoFactorSettings({
  continueHref,
}: Readonly<{
  /** Where "I've saved these codes" goes after enrolment (the setup page). */
  continueHref?: string;
}>) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [enabled, setEnabled] = useState(false);
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const { data } = await authClient.getSession();
      setEnabled(data?.user?.twoFactorEnabled === true);
    } catch {
      // A session that cannot be read is the `SESSION_LOOKUP_FAILED` case,
      // which the page guard has already refused on. Nothing to add here.
    } finally {
      setPhase("idle");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(
    work: () => Promise<{ error: { message?: string; code?: string } | null }>,
  ) {
    setBusy(true);
    setError(null);
    try {
      const { error: failure } = await work();
      if (failure) {
        const copy = humanizeAuthError("signin", failure);
        setError(`${copy.title}. ${copy.description}`);
        return false;
      }
      return true;
    } catch (thrown) {
      const copy = humanizeAuthError("signin", {
        message: thrown instanceof Error ? thrown.message : String(thrown),
        status: 0,
      });
      setError(`${copy.title}. ${copy.description}`);
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** Step 1: prove the password before issuing a TOTP secret. */
  async function beginEnrolment(event: React.FormEvent) {
    event.preventDefault();
    if (!password) {
      setError(AUTH_ERROR_COPY.INVALID_PASSWORD.description);
      return;
    }
    await run(async () => {
      const result = await authClient.twoFactor.enable({
        password,
        method: "totp",
      });
      // 1.7 discriminates on `method`; only the TOTP branch carries the
      // secret URI and backup codes.
      if (result.data?.method === "totp") {
        setSetup({
          totpURI: result.data.totpURI,
          secret: secretOf(result.data.totpURI),
          backupCodes: result.data.backupCodes,
        });
        setPhase("enrolling");
      }
      return { error: result.error };
    });
    setPassword("");
  }

  /**
   * Step 2: verify the first code. This is the call that flips
   * `twoFactorEnabled`, and it re-issues the session cookie.
   */
  async function confirmEnrolment(event: React.FormEvent) {
    event.preventDefault();
    if (!setup || code.length !== 6) return;
    const ok = await run(async () => {
      const result = await authClient.twoFactor.verifyTotp({ code });
      return { error: result.error };
    });
    if (!ok) return;
    setCode("");
    setSetup(null);
    setBackupCodes(setup.backupCodes);
    setEnabled(true);
    setPhase("idle");
    toast({ title: "Two-factor authentication is on" });
  }

  async function regenerateBackupCodes(event: React.FormEvent) {
    event.preventDefault();
    if (!password) {
      setError(AUTH_ERROR_COPY.INVALID_PASSWORD.description);
      return;
    }
    const ok = await run(async () => {
      const result = await withReauth(() =>
        authClient.twoFactor.generateBackupCodes({ password }),
      );
      if (result.data?.backupCodes) setBackupCodes(result.data.backupCodes);
      return { error: result.error };
    });
    if (ok) setPassword("");
  }

  const errorLine = error ? (
    <p
      id={ERROR_ID}
      role="alert"
      className="mt-3 text-sm font-medium text-red-700"
    >
      {error}
    </p>
  ) : null;
  const describedByError = invalidProps(error, ERROR_ID);

  const stepped = continueHref !== undefined;

  if (phase === "loading") {
    return (
      <section
        aria-busy="true"
        className="rounded-2xl border border-zinc-200 p-6"
      >
        <p className="text-zinc-600">Loading security settings…</p>
      </section>
    );
  }

  if (setup) {
    return (
      <Block
        step={stepped ? 2 : undefined}
        title="Scan this, then enter the code"
      >
        <p className="mt-2">
          Scan the code with an authenticator app (1Password, Google
          Authenticator, Authy…), then type the six-digit code it shows.
        </p>
        <div className="mt-4 inline-block rounded-xl border border-zinc-200 bg-white p-3">
          <QRCodeSVG
            value={setup.totpURI}
            size={176}
            title={QR_LABEL}
            role="img"
            aria-label={QR_LABEL}
          />
        </div>
        {setup.secret ? (
          <p className="mt-3">
            Can&apos;t scan? Enter this key manually:{" "}
            <code className="break-all font-mono font-bold">
              {chunkSecret(setup.secret)}
            </code>
          </p>
        ) : null}
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => void confirmEnrolment(event)}
        >
          <label className="block font-bold" htmlFor="tfa-code">
            6-digit code from the app
          </label>
          <input
            id="tfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            className={cn(inputClass, "text-center tracking-[0.3em]")}
            {...describedByError}
          />
          <div className="flex flex-wrap gap-3">
            <button
              type="submit"
              disabled={busy || code.length !== 6}
              className={primaryButton}
            >
              {busy ? "Verifying…" : "Verify"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setSetup(null);
                setCode("");
                setError(null);
                setPhase("idle");
              }}
              className={secondaryButton}
            >
              Cancel
            </button>
          </div>
        </form>
        {errorLine}
      </Block>
    );
  }

  if (!enabled) {
    return (
      <Block
        step={stepped ? 1 : undefined}
        title="Set up two-factor authentication"
      >
        <p className="mt-2">
          Staff accounts need an authenticator app. Until it is set up, the back
          office stays closed to you.
        </p>
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => void beginEnrolment(event)}
        >
          <label className="block font-bold" htmlFor="tfa-enable-password">
            Confirm your password to continue
          </label>
          <input
            id="tfa-enable-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={cn(inputClass, "block")}
            {...describedByError}
          />
          <button type="submit" disabled={busy} className={primaryButton}>
            {busy ? "Working…" : "Set up two-factor"}
          </button>
        </form>
        {errorLine}
      </Block>
    );
  }

  return (
    <Block step={stepped ? 3 : undefined} title="Two-factor authentication">
      <p className="mt-1 font-medium text-emerald-800">
        On — every sign-in asks for a code from your authenticator app.
      </p>
      <p className="mt-2">
        Lost your authenticator? Use a backup code, or ask an admin to reset
        your two-factor authentication from the Team page.
      </p>

      {backupCodes ? (
        <BackupCodes codes={backupCodes} continueHref={continueHref} />
      ) : null}

      {continueHref ? null : (
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => void regenerateBackupCodes(event)}
        >
          <label className="block" htmlFor="tfa-password">
            Confirm your password to replace your backup codes
          </label>
          <input
            id="tfa-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={cn(inputClass, "block")}
            {...describedByError}
          />
          <button
            type="submit"
            disabled={busy || !password}
            className={secondaryButton}
          >
            New backup codes
          </button>
        </form>
      )}
      {errorLine}
      {continueHref ? null : <PasskeyList />}
    </Block>
  );
}

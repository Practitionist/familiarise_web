"use client";

import { useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";

import { AuthNotice } from "@/components/auth/AuthNotice";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import {
  AUTH_FIELD,
  AUTH_LABEL,
  AUTH_PRIMARY,
} from "@/components/auth/auth-styles";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  EMAIL_CHANGE_UNDO_PATH,
  EMAIL_CHANGE_UNDO_REQUEST_PATH,
  ERASURE_UNDER_WAY,
  emailChangeUndoneSchema,
} from "@/lib/auth/email-change-contract";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { UNREACHABLE } from "@/lib/labels/auth-errors";
import { cn } from "@/utils/tailwind";

const KNOW = [
  [
    "What changes",
    "Your old address is the account's email again. Every device is signed out, and the password and connected sign-ins are removed.",
  ],
  ["What stays", "Your bookings, messages and payments."],
] as const;

type Failure = { error: string; retry: boolean };

/** The refusal's sentence, or what the door answered; `retry` when it decided nothing. */
async function send(
  path: string,
  body: object,
): Promise<{ failure: Failure } | { failure: null; body: unknown }> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer: unknown = await res.json().catch(() => null);
    if (res.ok) return { failure: null, body: answer };
    return {
      failure: {
        error: errorMessageFromBody(answer, UNREACHABLE.description),
        retry: res.status === 429 || res.status >= 500,
      },
    };
  } catch {
    return { failure: { error: UNREACHABLE.description, retry: true } };
  }
}

/** Asks for the old address and mails it a link: whoever undoes the change must still read that mailbox. */
function AskForLink() {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { failure } = await send(EMAIL_CHANGE_UNDO_REQUEST_PATH, { email });
    if (failure) setError(failure.error);
    else setSentTo(email.trim());
    setBusy(false);
  };

  if (sentTo !== null) {
    return (
      <AuthTaskPage
        title="Check your email"
        lead={
          <>
            If an account left <span className="font-bold">{sentTo}</span> in
            the last 7 days, we’ve sent a link there. It works once, until 7
            days after the change.
          </>
        }
      />
    );
  }

  return (
    <AuthTaskPage
      title="Undo a change of email"
      lead="Enter the address your account had before. We’ll send a link there to make sure it’s you."
      know={KNOW}
    >
      {error ? <AuthNotice>{error}</AuthNotice> : null}
      <form className="grid gap-5" onSubmit={submit}>
        <div className="grid gap-1.5">
          <Label htmlFor="old-email" className={AUTH_LABEL}>
            Old email
          </Label>
          <Input
            id="old-email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            className={AUTH_FIELD}
          />
        </div>
        <button type="submit" className={AUTH_PRIMARY} disabled={busy}>
          {busy ? "Sending…" : "Send the link"}
        </button>
      </form>
    </AuthTaskPage>
  );
}

/**
 * Mail scanners open links, so opening this page changes nothing: the button
 * posts the token. Once the server has decided, the token leaves the address.
 */
function UseLink({
  token,
  onAskAgain,
}: Readonly<{ token: string; onAskAgain: () => void }>) {
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<"open" | "refused" | "done">("open");
  const [error, setError] = useState<string | null>(null);

  const undo = async () => {
    setBusy(true);
    setError(null);
    const sent = await send(EMAIL_CHANGE_UNDO_PATH, { token });
    const { failure } = sent;
    setBusy(false);
    if (failure) setError(failure.error);
    else {
      const done = emailChangeUndoneSchema.safeParse(sent.body);
      if (done.data?.erasureUnderWay) setError(ERASURE_UNDER_WAY);
    }
    if (failure?.retry) return;
    window.history.replaceState(null, "", window.location.pathname);
    setState(failure ? "refused" : "done");
  };

  if (state === "done") {
    return (
      <AuthTaskPage
        title="Your email is back"
        lead="Every device is signed out. Choose a new password to get into your account."
      >
        {error ? <AuthNotice>{error}</AuthNotice> : null}
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          // The reset page turns away a visitor signed in to any account, so this browser signs out first.
          onClick={() => void signOutEverywhere("/auth/forgot-password")}
        >
          Choose a new password
        </button>
      </AuthTaskPage>
    );
  }

  return (
    <AuthTaskPage
      title="Undo the change of your email"
      lead={
        state === "open" &&
        "Only press this if you did not change your email yourself."
      }
      know={state === "open" ? KNOW : undefined}
    >
      {error ? <AuthNotice>{error}</AuthNotice> : null}
      {state === "refused" ? (
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          onClick={onAskAgain}
        >
          Ask for a new link
        </button>
      ) : (
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          disabled={busy}
          onClick={() => void undo()}
        >
          {busy ? "Undoing…" : "Undo the change"}
        </button>
      )}
    </AuthTaskPage>
  );
}

export function UndoEmailChange() {
  const searchParams = useSearchParams();
  const [token, setToken] = useState(() => searchParams.get("token"));
  return token ? (
    <UseLink token={token} onAskAgain={() => setToken(null)} />
  ) : (
    <AskForLink />
  );
}

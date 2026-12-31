"use client";

import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  EMAIL_CHANGE_CONFIRM_PATH,
  EMAIL_CHANGE_PATH,
} from "@/lib/auth/email-change-contract";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { leaveEndedSession } from "@/lib/auth/sign-out";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

const FAILED = "We couldn't do that. Please try again.";

/** Null when the door accepted, else the sentence to show. */
async function send(path: string, body: object): Promise<string | null> {
  try {
    const res = await fetchWithReauth(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    return errorMessageFromBody(await res.json().catch(() => null), FAILED);
  } catch {
    return FAILED;
  }
}

/** Changes the account's email: the new address first, then the code mailed to it. */
export function EmailSection() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const failure =
      sentTo === null
        ? await send(EMAIL_CHANGE_PATH, { email })
        : await send(EMAIL_CHANGE_CONFIRM_PATH, { code });
    if (failure) {
      setError(failure);
    } else if (sentTo === null) {
      setSentTo(email.trim());
    } else {
      // Every session ended with the change, this one included.
      await leaveEndedSession("/auth/signin?reason=email-changed");
      return;
    }
    setBusy(false);
  };

  const startAgain = () => {
    setSentTo(null);
    setCode("");
    setError(null);
  };

  if (sentTo === null) {
    return (
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted-foreground">
          We send a code to the new address. When you enter it, every device is
          signed out and you sign in with the new address. We also tell your
          current address, which can undo the change for 7 days.
        </p>
        <div className="space-y-2">
          <Label htmlFor="new-email">New email</Label>
          <Input
            id="new-email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            {...invalidProps(error, "new-email-error")}
          />
          <FieldError id="new-email-error" message={error} />
        </div>
        <Button type="submit" className="h-11" disabled={busy}>
          {busy ? "Sending…" : "Send the code"}
        </Button>
      </form>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <p role="status" className="break-words text-sm">
        We sent a 6-digit code to <strong>{sentTo}</strong>. It works for 10
        minutes. No code? Look in your spam folder. An address that already has
        an account gets none.
      </p>
      <div className="space-y-2">
        <Label htmlFor="email-code">Code</Label>
        <Input
          id="email-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value)}
          disabled={busy}
          {...invalidProps(error, "email-code-error")}
        />
        <FieldError id="email-code-error" message={error} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="h-11" disabled={busy}>
          {busy ? "Changing…" : "Change my email"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="h-11"
          disabled={busy}
          onClick={startAgain}
        >
          Send a new code or use another address
        </Button>
      </div>
    </form>
  );
}

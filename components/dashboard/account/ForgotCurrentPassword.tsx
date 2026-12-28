"use client";

import { useState } from "react";

import {
  awaitingCaptcha,
  captchaHeaders,
  TurnstileWidget,
  useTurnstile,
} from "@/components/auth/Turnstile";
import { Button } from "@/components/ui/button";
import { authClient, useSession } from "@/lib/auth-client";
import { humanizeAuthError } from "@/lib/labels/auth-errors";

/**
 * Emails the signed-in person a reset link. The sign-in "forgot password" page
 * turns signed-in visitors away, so the request is made from here.
 */
export function ForgotCurrentPassword() {
  const email = useSession().data?.user.email;
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const captcha = useTurnstile();
  if (!email) return null;

  const send = async (address: string) => {
    setFailure(null);
    if (awaitingCaptcha(captcha)) {
      setFailure(
        humanizeAuthError("forgot", { code: "MISSING_RESPONSE" }).description,
      );
      return;
    }
    setSending(true);
    try {
      const { error } = await authClient.requestPasswordReset({
        email: address,
        redirectTo: "/auth/reset-password",
        fetchOptions: { headers: captchaHeaders(captcha) },
      });
      if (error) setFailure(humanizeAuthError("forgot", error).description);
      else setSent(true);
    } catch {
      setFailure(humanizeAuthError("forgot", { status: 0 }).description);
    } finally {
      captcha.reset();
      setSending(false);
    }
  };

  if (sent) {
    return (
      <p role="status" className="text-sm">
        We sent a link to {email}. It works once, for 30 minutes.
      </p>
    );
  }
  return (
    <div>
      <Button
        type="button"
        variant="link"
        className="h-11 px-0 underline"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        I don’t remember it
      </Button>
      {open && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">
            We’ll email {email} a link to set a new one.
          </p>
          <TurnstileWidget handle={captcha} />
          <Button
            type="button"
            variant="outline"
            disabled={sending}
            onClick={() => void send(email)}
          >
            {sending ? "Sending…" : "Email me the link"}
          </Button>
          {failure && (
            <p role="alert" className="text-sm text-destructive">
              {failure}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

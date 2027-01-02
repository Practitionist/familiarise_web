"use client";

import { useState } from "react";

import { AuthCardSkeleton } from "@/app/auth/AuthCardSkeleton";
import { useLinkToken } from "@/app/auth/use-link-token";
import { AuthNotice } from "@/components/auth/AuthNotice";
import { AuthTaskPage } from "@/components/auth/AuthPage";
import { AUTH_PRIMARY } from "@/components/auth/auth-styles";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { UNREACHABLE } from "@/lib/labels/auth-errors";
import { cn } from "@/utils/tailwind";

const NO_LINK =
  "This page works only from the link in our email. Reply to that email if the link does not open.";

const ACCOUNT = {
  url: "/api/privacy/keep-account",
  title: "Keep your account",
  lead: "Our support team opened a request to delete your Familiarise account. Press the button to stop it.",
  button: "Keep my account",
  busy: "Stopping the request…",
  done: "Your account stays open",
  doneLead: "Nothing was deleted. We sent a confirmation to your email.",
};
const ADDRESS: typeof ACCOUNT = {
  url: "/api/privacy/keep-address",
  title: "Keep your email address",
  lead: "Our support team was asked to move your Familiarise account to another email address. Press the button to stop it.",
  button: "Stop the move",
  busy: "Stopping the move…",
  done: "Your account stays where it is",
  doneLead: "Nothing was changed. Our support team sees that you stopped it.",
};

/** One button that stops what an email told the account's holder about, without a sign-in. */
export function KeepAccountByLink({
  what,
}: Readonly<{ what: "account" | "address" }>) {
  const copy = what === "account" ? ACCOUNT : ADDRESS;
  const token = useLinkToken();
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<"open" | "over" | "kept">("open");
  const [error, setError] = useState<string | null>(null);

  const keep = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(copy.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.ok) {
        setState("kept");
        return;
      }
      setError(
        errorMessageFromBody(
          await res.json().catch(() => null),
          UNREACHABLE.description,
        ),
      );
      if (res.status === 400) setState("over");
    } catch {
      setError(UNREACHABLE.description);
    } finally {
      setBusy(false);
    }
  };

  if (token === undefined) return <AuthCardSkeleton />;
  if (state === "kept") {
    return <AuthTaskPage title={copy.done} lead={copy.doneLead} />;
  }
  const shown = token ? error : NO_LINK;
  return (
    <AuthTaskPage
      title={copy.title}
      lead={token && state === "open" && copy.lead}
    >
      {shown ? <AuthNotice>{shown}</AuthNotice> : null}
      {token && state === "open" && (
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          disabled={busy}
          onClick={() => void keep()}
        >
          {busy ? copy.busy : copy.button}
        </button>
      )}
    </AuthTaskPage>
  );
}

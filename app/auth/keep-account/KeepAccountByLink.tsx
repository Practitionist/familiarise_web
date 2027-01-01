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

export function KeepAccountByLink() {
  const token = useLinkToken();
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<"open" | "over" | "kept">("open");
  const [error, setError] = useState<string | null>(null);

  const keep = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/privacy/keep-account", {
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
    return (
      <AuthTaskPage
        title="Your account stays open"
        lead="Nothing was deleted. We sent a confirmation to your email."
      />
    );
  }
  const shown = token ? error : NO_LINK;
  return (
    <AuthTaskPage
      title="Keep your account"
      lead={
        token &&
        state === "open" &&
        "Our support team opened a request to delete your Familiarise account. Press the button to stop it."
      }
    >
      {shown ? <AuthNotice>{shown}</AuthNotice> : null}
      {token && state === "open" && (
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          disabled={busy}
          onClick={() => void keep()}
        >
          {busy ? "Stopping the request…" : "Keep my account"}
        </button>
      )}
    </AuthTaskPage>
  );
}

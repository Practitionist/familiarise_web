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
  "This page works only from the link in our email. Ask support to send a new one.";

function save(file: Blob) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = "familiarise-data.json";
  link.click();
  URL.revokeObjectURL(url);
}

/** Mail scanners open links, so only the button spends the token. */
export function DownloadData() {
  const token = useLinkToken();
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<"open" | "over" | "done">("open");
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/privacy/export-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.ok) {
        save(await res.blob());
        setState("done");
      } else {
        setError(
          errorMessageFromBody(
            await res.json().catch(() => null),
            UNREACHABLE.description,
          ),
        );
        if (res.status !== 429) setState("over");
      }
    } catch {
      setError(UNREACHABLE.description);
    } finally {
      setBusy(false);
    }
  };

  if (token === undefined) return <AuthCardSkeleton />;
  const canDownload = !!token && state === "open";
  const shown = token ? error : NO_LINK;
  return (
    <AuthTaskPage
      title={
        state === "done" ? "Your file is downloading" : "Download your data"
      }
      lead={
        state === "done"
          ? "Keep it somewhere safe: it holds your personal details."
          : canDownload &&
            "One file with your profile, bookings, payments and the other data we hold about you."
      }
      know={
        canDownload
          ? [["The link works once", "Download it on a device only you use."]]
          : undefined
      }
    >
      {shown ? <AuthNotice>{shown}</AuthNotice> : null}
      {canDownload && (
        <button
          type="button"
          className={cn(AUTH_PRIMARY, "sm:w-auto")}
          disabled={busy}
          onClick={() => void download()}
        >
          {busy ? "Preparing…" : "Download my data"}
        </button>
      )}
    </AuthTaskPage>
  );
}

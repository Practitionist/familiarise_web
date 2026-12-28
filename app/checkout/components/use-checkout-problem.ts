"use client";

import { useCallback, useState, type ReactNode } from "react";

import { useSession } from "@/lib/auth-client";
import { dataConsentHref } from "@/lib/dashboard/account-href";

import type { Notify } from "@/app/checkout/plans/utils";
import type { NoticeTone } from "./CheckoutSplit";

/** Why the last press did not pay, shown beside the button until the next one. */
export interface CheckoutProblem {
  title: ReactNode;
  description: ReactNode;
  tone: NoticeTone;
  action?: { label: string; run?: () => void; href?: string };
}

export function useCheckoutProblem() {
  const [problem, setProblem] = useState<CheckoutProblem | null>(null);
  const { data: session } = useSession();
  const consentHref = session?.user ? dataConsentHref(session.user) : null;

  /** Takes what a toast would have said. The only toast action is the consent settings. */
  const report = useCallback<Notify>(
    (notice) => {
      setProblem({
        title: notice.title,
        description: notice.description,
        tone: notice.variant === "destructive" ? "bad" : "warn",
        ...(notice.action && consentHref
          ? { action: { label: "Open settings", href: consentHref } }
          : {}),
      });
    },
    [consentHref],
  );
  const clear = useCallback(() => setProblem(null), []);

  return { problem, setProblem, report, clear };
}

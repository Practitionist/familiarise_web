"use client";

import { useMemo } from "react";

import { useSession } from "@/lib/auth-client";
import { dataConsentHref } from "@/lib/dashboard/account-href";

import { createHandleApiError, type Notify } from "./utils";

/** The checkout API error toaster, with the viewer's own consent link. */
export function useHandleApiError(toast: Notify) {
  const { data: session } = useSession();
  const consentHref = session?.user ? dataConsentHref(session.user) : null;
  return useMemo(
    () => createHandleApiError(toast, consentHref),
    [toast, consentHref],
  );
}

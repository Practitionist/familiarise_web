"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";

import {
  VIEW_CASE_PARAM,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import { newId } from "@/lib/ids/new-id";

/** The support case this page was opened for, from its address. */
export const useViewCase = (): string | null =>
  useSearchParams()?.get(VIEW_CASE_PARAM) ?? null;

/** This open of a screen that shows payments, and the case it was opened for; the same until the screen closes. */
export function usePaymentView(): PaymentViewRequest {
  const [viewId] = useState(newId);
  return { viewId, caseId: useViewCase() };
}

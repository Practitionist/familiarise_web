"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";

import {
  VIEW_CASE_PARAM,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import { newId } from "@/lib/ids/new-id";

/** This open of a screen that shows payments, and the case it was opened for; the same until the screen closes. */
export function usePaymentView(): PaymentViewRequest {
  const [viewId] = useState(newId);
  const caseId = useSearchParams()?.get(VIEW_CASE_PARAM) ?? null;
  return { viewId, caseId };
}

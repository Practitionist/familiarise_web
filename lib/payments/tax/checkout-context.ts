import prisma from "@/lib/prisma";
import { currentGstRegime } from "./gst-regime";

export interface CheckoutTaxContext {
  /** False while PLATFORM_GSTIN is unset: checkout charges no GST, so the preview shows none. */
  gstRegistered: boolean;
  /** The buyer's remembered GST billing state (2-digit numeric), which pre-fills the picker; null for none yet. */
  billingStateCode: string | null;
}

export async function resolveCheckoutTaxContext(params: {
  userId: string;
}): Promise<CheckoutTaxContext> {
  const gstRegistered = currentGstRegime() === "REGISTERED";
  const learner = await prisma.learnerProfile.findUnique({
    where: { userId: params.userId },
    select: { billingStateCode: true },
  });

  return {
    gstRegistered,
    billingStateCode: learner?.billingStateCode ?? null,
  };
}

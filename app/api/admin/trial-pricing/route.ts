/**
 * The platform trial-price floor (PlatformPricingConfig singleton).
 *
 * GET   — the current minTrialPricePaise, gated on `trialPricing.manage`.
 * PATCH — an audited door (`trialPricing.update`, reason required) that sets
 *         it, CAS on the floor it read; an unchanged value is a 409 with no
 *         audit row. 0 keeps free trials allowed.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  getMinTrialPriceInPaise,
  PRICING_CONFIG_ID,
} from "@/lib/trials/pricing-config";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET() {
  const auth = await requireBackofficeSurface("trialPricing.manage");
  if (auth.error) return auth.error;

  try {
    const minTrialPricePaise = await getMinTrialPriceInPaise();
    return NextResponse.json(withAmountCurrency({ minTrialPricePaise }));
  } catch (error) {
    Sentry.captureException(error);
    return NextResponse.json(
      { error: "Failed to read trial pricing config" },
      { status: 500 },
    );
  }
}

export const PATCH = withOpsAction(
  "trialPricing.manage",
  "trialPricing.update",
  { minTrialPricePaise: z.number().int().min(0) },
  {
    mode: "tx",
    run: async (tx, { body }) => {
      const before = await getMinTrialPriceInPaise(tx);
      const next = body.minTrialPricePaise;
      // No change, no audit row: the refusal rolls the transaction back.
      if (next === before) {
        throw new OpsRefusal(
          "FLOOR_UNCHANGED",
          "The trial-price floor is already this value.",
          409,
          { minTrialPricePaise: before },
        );
      }
      const { count } = await tx.platformPricingConfig.updateMany({
        where: { id: PRICING_CONFIG_ID, minTrialPricePaise: before },
        data: { minTrialPricePaise: next },
      });
      if (count === 0) {
        throw new OpsRefusal(
          "FLOOR_CHANGED",
          "The trial-price floor changed while you were editing — reload and try again.",
          409,
        );
      }
      return {
        target: { kind: "PlatformPricingConfig", id: PRICING_CONFIG_ID },
        before: { minTrialPricePaise: before },
        after: { minTrialPricePaise: next },
        response: { minTrialPricePaise: next },
      };
    },
  },
);

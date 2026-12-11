/**
 * The fee schedule's worked example: what one session costs the buyer in tax
 * and the expert in platform fee, priced by the functions checkout and
 * settlement use.
 */

import { deriveCheckoutAmount } from "@/lib/payments/pricing/derive-checkout-amount";
import { platformFeePaise } from "@/lib/payments/pricing/platform-fee";
import type { GstRegime } from "@/lib/payments/tax/gst-regime";

/** The list price the example prices: ₹1,000. */
export const EXAMPLE_SESSION_PAISE = 100_000;

interface ExampleRail {
  platformFeePaise: number;
  /** The list price less the platform fee, the pool settlement pays the expert from. */
  expertReceivesPaise: number;
}

export interface FeeScheduleExample {
  sessionPaise: number;
  /** The GST checkout adds for a buyer in India; 0 while the platform is unregistered. */
  gstPaise: number;
  marketplace: ExampleRail;
  ownLink: ExampleRail;
}

/** One ₹1,000 session with no discount, bought from India, at `rates`. */
export async function feeScheduleExample(
  rates: { marketplaceBps: number; ownLinkBps: number },
  gstRegime: GstRegime,
): Promise<FeeScheduleExample> {
  const priced = await deriveCheckoutAmount({
    basePaise: EXAMPLE_SESSION_PAISE,
    buyerCountry: "IN",
    gstRegime,
  });
  const rail = (bps: number): ExampleRail => {
    const fee = platformFeePaise(priced.originalAmount, bps);
    return {
      platformFeePaise: fee,
      expertReceivesPaise: priced.originalAmount - fee,
    };
  };
  return {
    sessionPaise: priced.originalAmount,
    gstPaise: priced.taxAmount,
    marketplace: rail(rates.marketplaceBps),
    ownLink: rail(rates.ownLinkBps),
  };
}

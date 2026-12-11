import {
  deriveCheckoutAmount,
  type DerivedCheckoutAmount,
} from "@/lib/payments/pricing/derive-checkout-amount";
import { currentGstRegime } from "@/lib/payments/tax/gst-regime";

/** What a buyer is charged for one digital product sale; the product page and the purchase route share it. */
export async function deriveDigitalProductCharge(
  pricePaise: number,
): Promise<DerivedCheckoutAmount> {
  return deriveCheckoutAmount({
    basePaise: pricePaise,
    gstRegime: currentGstRegime(),
  });
}

export interface DigitalProductQuote {
  basePaise: number;
  taxPaise: number;
  totalPaise: number;
}

/**
 * The amount the purchase route would charge next. The route resumes an
 * unfinished order only at this same amount, so the quote is always fresh.
 */
export async function quoteDigitalProduct(
  pricePaise: number,
): Promise<DigitalProductQuote> {
  const derived = await deriveDigitalProductCharge(pricePaise);
  return {
    basePaise: derived.originalAmount,
    taxPaise: derived.taxAmount,
    totalPaise: derived.amount,
  };
}

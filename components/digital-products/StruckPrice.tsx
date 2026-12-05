import { PRIOR_PRICE_LOOKBACK_DAYS } from "@/lib/digital-products/constants";
import { productPriceLabel } from "@/lib/digital-products/price-label";

/** Under the product page's price, while an earlier price is struck through. */
export const EARLIER_PRICE_NOTE = `Lowest price in the ${PRIOR_PRICE_LOOKBACK_DAYS} days before this reduction.`;

/** The current price, after the recorded earlier price struck through when there is one. */
export function PriceWithEarlier({
  current,
  earlier,
}: Readonly<{ current: string; earlier: string | null }>) {
  if (earlier === null) return <>{current}</>;
  return (
    <>
      <span className="sr-only">Earlier price: </span>
      <s className="mr-1.5 font-normal text-muted-foreground">{earlier}</s>
      <span className="sr-only">Current price: </span>
      {current}
    </>
  );
}

/** A product card's price; the earlier one uses the same label, so both include or exclude GST alike. */
export function ProductCardPrice({
  pricePaise,
  struckPricePaise,
  gstRegistered,
}: Readonly<{
  pricePaise: number;
  struckPricePaise: number | null;
  gstRegistered: boolean;
}>) {
  return (
    <PriceWithEarlier
      current={productPriceLabel(pricePaise, gstRegistered)}
      earlier={
        struckPricePaise
          ? productPriceLabel(struckPricePaise, gstRegistered)
          : null
      }
    />
  );
}

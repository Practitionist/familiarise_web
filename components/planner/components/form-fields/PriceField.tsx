"use client";

import { usePathname } from "next/navigation";
import {
  Control,
  FieldPath,
  FieldValues,
  useController,
} from "react-hook-form";
import { Input } from "@/components/ui/input";
import {
  FormItem,
  FormLabel,
  FormMessage,
  FormDescription,
  RequiredMark,
} from "@/components/ui/form";
import { cn } from "@/utils/tailwind";

interface PriceFieldProps<T extends FieldValues = FieldValues> {
  control: Control<T>;
  priceName: string;
  label?: string;
  description?: string;
  className?: string;
  /** Required to publish — appends `*` to the label. */
  required?: boolean;
  feeSchedule?: {
    marketplaceBps: number;
    ownLinkBps: number;
  };
}

export function PriceField<T extends FieldValues = FieldValues>({
  control,
  priceName,
  label = "Price (₹)",
  description,
  className,
  required,
  feeSchedule,
}: Readonly<PriceFieldProps<T>>) {
  const pathname = usePathname();
  const isOrgCatalog =
    pathname?.startsWith("/dashboard/organization/") ?? false;
  const {
    field: priceField,
    fieldState: { error: priceError },
  } = useController({
    name: priceName as FieldPath<T>,
    control,
    defaultValue: 0 as T[string],
  });

  const error = priceError;
  const numericPrice = Number(priceField.value);

  return (
    <FormItem className={className}>
      <FormLabel>
        {label}
        {required && <RequiredMark />}
      </FormLabel>

      <div className="flex gap-2">
        <Input
          type="number"
          aria-label={label}
          min="0"
          max={99999999}
          placeholder="0"
          className={cn("flex-1", error && "border-destructive")}
          value={priceField.value}
          onChange={(e) => {
            const value = e.target.value;
            priceField.onChange(value === "" ? 0 : Number.parseFloat(value));
          }}
        />
      </div>

      {description && <FormDescription>{description}</FormDescription>}

      <p className="text-xs text-muted-foreground">
        Your price excl. GST. Buyers see the all-in price once Familiarise is
        GST-registered.
      </p>

      {!isOrgCatalog && (
        <p className="text-xs text-muted-foreground">
          {formatFeeHint(feeSchedule, numericPrice)}
        </p>
      )}

      {error && <FormMessage>{error.message}</FormMessage>}
    </FormItem>
  );
}

function formatBpsPercent(bps: number): string {
  const pct = bps / 100;
  return pct.toFixed(bps % 100 === 0 ? 0 : 2);
}

function formatFeeHint(
  feeSchedule:
    { marketplaceBps: number; ownLinkBps: number } | null | undefined,
  numericPrice: number,
): string {
  if (!feeSchedule) {
    return "Platform fee follows the active schedule (reduced own-link rate when a buyer first discovers you via ?via=, before TDS).";
  }
  if (numericPrice > 0) {
    const mktKeep = formatProceeds(
      (numericPrice * (10_000 - feeSchedule.marketplaceBps)) / 10_000,
    );
    const ownKeep = formatProceeds(
      (numericPrice * (10_000 - feeSchedule.ownLinkBps)) / 10_000,
    );
    return `You keep ${mktKeep} on Marketplace · ${ownKeep} via your personal link (?via=, before TDS)`;
  }
  const mktRate = formatBpsPercent(feeSchedule.marketplaceBps);
  const ownRate = formatBpsPercent(feeSchedule.ownLinkBps);
  return `Marketplace fee ${mktRate}% · Personal link (?via=) fee ${ownRate}% (before TDS)`;
}

function formatProceeds(amountMajor: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(Math.round(amountMajor));
}

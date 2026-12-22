"use client";

import { useId } from "react";

import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { REFUND_PURPOSE_COPY } from "@/lib/booking/refund-purpose-choice";
import {
  refundPurposeSchema,
  type RefundPurposeChoice,
} from "@/schemas/refund-purpose";

/** What an amount refunded on a plan is for. Nothing is chosen until the operator chooses. */
export function RefundPurposeField({
  value,
  onChange,
  disabled,
}: Readonly<{
  value: RefundPurposeChoice | null;
  onChange: (purpose: RefundPurposeChoice) => void;
  disabled?: boolean;
}>) {
  const id = useId();
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">What is this refund for?</legend>
      <RadioGroup
        value={value ?? ""}
        onValueChange={(next) => onChange(refundPurposeSchema.parse(next))}
        disabled={disabled}
        aria-label="What is this refund for?"
      >
        {refundPurposeSchema.options.map((purpose) => (
          <div key={purpose} className="flex items-start gap-2">
            <RadioGroupItem
              id={`${id}-${purpose}`}
              value={purpose}
              className="mt-0.5"
              aria-describedby={`${id}-${purpose}-hint`}
            />
            <div>
              <Label htmlFor={`${id}-${purpose}`}>
                {REFUND_PURPOSE_COPY[purpose].label}
              </Label>
              <p
                id={`${id}-${purpose}-hint`}
                className="text-xs text-muted-foreground"
              >
                {REFUND_PURPOSE_COPY[purpose].hint}
              </p>
            </div>
          </div>
        ))}
      </RadioGroup>
    </fieldset>
  );
}

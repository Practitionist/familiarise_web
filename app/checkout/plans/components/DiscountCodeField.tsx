"use client";

import { useCallback, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { ErrorTypes } from "@/lib/errors/classification/payment-error-classification";
import type { CheckoutInput } from "@/schemas/checkout";
import type { AppliedDiscount } from "@/types/checkout";

import { appliedDiscountLabel } from "../math";

const ERROR_ID = "discount-code-error";

/** Error type or code strings a refused discount code arrives as at pay time. */
const DISCOUNT_REFUSALS: ReadonlySet<string> = new Set([
  ErrorTypes.DISCOUNT_CODE_INVALID,
  ErrorTypes.DISCOUNT_EXHAUSTED,
  ErrorTypes.DISCOUNT_NOT_APPLICABLE,
  ErrorTypes.DISCOUNT_CURRENCY_MISMATCH,
  "DISCOUNT_EXHAUSTED",
  "DISCOUNT_NOT_APPLICABLE",
  "DISCOUNT_CODE_INVALID",
]);

/** True when a checkout refusal is about the discount code rather than the payment. */
export function isDiscountRefusal(refusal: {
  errorType?: string;
  code?: string;
}): boolean {
  return (
    (refusal.errorType !== undefined &&
      DISCOUNT_REFUSALS.has(refusal.errorType)) ||
    (refusal.code !== undefined && DISCOUNT_REFUSALS.has(refusal.code))
  );
}

interface ValidateResponse {
  valid?: boolean;
  code?: string;
  discountType?: AppliedDiscount["discountType"];
  percentBps?: number | null;
  amountPaise?: number | null;
  discountAmount?: number;
  message?: string;
}

/** The applied code a valid answer describes, or null when the code was refused. */
function appliedFrom(data: ValidateResponse): AppliedDiscount | null {
  if (!data.valid || !data.code || !data.discountType) return null;
  return {
    code: data.code,
    discountType: data.discountType,
    percentBps: data.percentBps ?? null,
    amountPaise: data.amountPaise ?? null,
    discountAmount: data.discountAmount,
  };
}

/** The discount code state of one checkout page: the input, the applied code and its inline error. */
export function useDiscountCode(params: {
  amountPaise: number;
  expertProfileId: string | undefined;
  /** The item being bought; the buyer's own open order for it does not use up the code. */
  checkout?: CheckoutInput | null;
}) {
  const {
    amountPaise,
    expertProfileId: consultantProfileId,
    checkout,
  } = params;
  const [input, setInputValue] = useState("");
  const [applied, setApplied] = useState<AppliedDiscount | null>(null);
  const [isApplying, setIsApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the newest read of a code may set it: an older answer priced another amount.
  const latestRead = useRef(0);

  // An error stays until the buyer edits the code.
  const setInput = useCallback((value: string) => {
    setInputValue(value.toUpperCase());
    setError(null);
  }, []);

  /** Asks what `code` takes off this order now. */
  const validate = useCallback(
    async (code: string): Promise<ValidateResponse> => {
      const response = await fetch("/api/payments/discounts/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          amount: amountPaise,
          expertProfileId: consultantProfileId,
          ...(checkout ? { checkout } : {}),
        }),
      });
      return response.json();
    },
    [amountPaise, consultantProfileId, checkout],
  );

  const apply = useCallback(async () => {
    if (!input.trim()) {
      setError("Please enter a discount code");
      return;
    }
    const read = ++latestRead.current;
    setIsApplying(true);
    setError(null);
    try {
      const data = await validate(input);
      if (read !== latestRead.current) return;
      const accepted = appliedFrom(data);
      if (accepted) {
        setApplied(accepted);
        setInputValue("");
      } else {
        setError(data.message || "Invalid discount code");
      }
    } catch {
      if (read === latestRead.current) {
        setError("Failed to validate discount code");
      }
    } finally {
      if (read === latestRead.current) setIsApplying(false);
    }
  }, [input, validate]);

  const appliedCode = applied?.code;
  /**
   * Re-reads what the applied code takes off, after checkout found it re-valued; a code
   * refused now is dropped with the reason.
   */
  const requote = useCallback(async () => {
    if (!appliedCode) return;
    const read = ++latestRead.current;
    setIsApplying(true);
    try {
      const data = await validate(appliedCode);
      if (read !== latestRead.current) return;
      const accepted = appliedFrom(data);
      setApplied(accepted);
      if (!accepted) {
        setInputValue(appliedCode);
        setError(data.message || "Invalid discount code");
      }
    } catch {
      // The applied figures stay as shown; checkout prices the order again at the confirm.
    } finally {
      if (read === latestRead.current) setIsApplying(false);
    }
  }, [appliedCode, validate]);

  const remove = useCallback(() => {
    latestRead.current += 1;
    setIsApplying(false);
    setApplied(null);
    setError(null);
  }, []);

  /** A code checkout refused at pay time: drop it and say why, in the field. */
  const refuse = useCallback((message: string, code?: string) => {
    latestRead.current += 1;
    setIsApplying(false);
    setApplied(null);
    if (code) setInputValue(code);
    setError(message);
  }, []);

  return {
    input,
    setInput,
    applied,
    isApplying,
    error,
    apply,
    remove,
    refuse,
    requote,
  };
}

export type DiscountCodeState = ReturnType<typeof useDiscountCode>;

/** The discount code input, its Apply button, the applied chip and the inline error. */
export function DiscountCodeField({
  discount,
  formatPrice,
  listPricePaise,
  onBuyerEdit,
}: Readonly<{
  discount: DiscountCodeState;
  formatPrice: (paise: number) => string;
  /** The list price, so a percentage code capped below its face value says so. */
  listPricePaise?: number;
  /** Runs when the buyer applies or removes a code themselves, before it takes effect. */
  onBuyerEdit?: () => void;
}>) {
  const { applied, error } = discount;
  const label = applied
    ? appliedDiscountLabel(applied, formatPrice, listPricePaise)
    : null;
  return (
    <div className="grid gap-4">
      <label htmlFor="discount-code-input" className="font-semibold">
        Discount Codes
      </label>
      <div className="flex items-center gap-2">
        <Input
          id="discount-code-input"
          type="text"
          placeholder="Enter discount code"
          className="flex-1"
          value={discount.input}
          onChange={(e) => discount.setInput(e.target.value)}
          disabled={discount.isApplying || applied !== null}
          {...invalidProps(error, ERROR_ID)}
        />
        <Button
          variant="outline"
          onClick={() => {
            onBuyerEdit?.();
            void discount.apply();
          }}
          disabled={
            discount.isApplying || applied !== null || !discount.input.trim()
          }
        >
          {discount.isApplying ? "Applying..." : "Apply"}
        </Button>
      </div>
      <FieldError id={ERROR_ID} message={error} />
      {applied && label && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-green-200 bg-green-50 p-3">
          <div className="min-w-0">
            <div className="truncate font-medium text-green-700">
              {applied.code}
            </div>
            <div className="text-sm text-green-600">
              {label.label}
              {label.limited && (
                <span className="block text-xs">
                  Limited to the most this booking allows.
                </span>
              )}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-green-700 hover:text-green-800"
            onClick={() => {
              onBuyerEdit?.();
              discount.remove();
            }}
            disabled={discount.isApplying}
          >
            Remove
          </Button>
        </div>
      )}
    </div>
  );
}

"use client";

import { useState } from "react";

import { Choice, TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import {
  discountTermsLocked,
  type DiscountCodeRow,
  type DiscountKind,
} from "@/lib/backoffice/discount-codes";

import {
  createDiscountBody,
  discountFormValues,
  editDiscountBody,
  type DiscountFormValues,
} from "./discount-code-form";

export const DISCOUNT_CODES_ENDPOINT = "/api/admin/discount-codes";
export const DISCOUNT_CODES_QUERY_KEY = ["admin-discount-codes"] as const;

type TextKey = Exclude<keyof DiscountFormValues, "discountType" | "reason">;

/**
 * The one form for a new discount code and for an edit. A used code shows its
 * code, type and value read-only; an edit submits only what changed.
 */
export function DiscountCodeForm({
  code,
  onClose,
}: Readonly<{
  /** The code being edited; null for a new one. */
  code: DiscountCodeRow | null;
  onClose: () => void;
}>) {
  const door = useDoor([DISCOUNT_CODES_QUERY_KEY]);
  const [values, setValues] = useState(() => discountFormValues(code));
  const locked = code !== null && discountTermsLocked(code);
  const percentage = values.discountType === "PERCENTAGE";
  const set = (key: TextKey) => (value: string) =>
    setValues((prev) => ({ ...prev, [key]: value }));

  const save = async (reason: string) => {
    const typed = { ...values, reason };
    const now = new Date();
    const body = code
      ? editDiscountBody(code, typed, now)
      : createDiscountBody(typed, now);
    if (typeof body === "string") throw new Error(body);
    if (code)
      await door(
        `${DISCOUNT_CODES_ENDPOINT}/${code.id}`,
        body,
        "Code saved",
        "PATCH",
      );
    else await door(DISCOUNT_CODES_ENDPOINT, body, "Code made");
  };

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={code ? `Change ${code.code}` : "Make a discount code"}
      description={
        locked
          ? "Someone has used it, so what it gives can’t change any more. You can still change its limits."
          : "It works at checkout as soon as you save it. We pay for what it takes off."
      }
      confirmLabel={code ? "Save it" : "Make the code"}
      requireReason={{
        placeholder: code ? "Why it is changing" : "Why it is needed",
      }}
      onConfirm={({ reason }) => save(reason ?? "")}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="discount-code"
          label="Code"
          value={values.code}
          onChange={set("code")}
          disabled={locked}
          autoComplete="off"
        />
        <TextField
          id="discount-description"
          label="What it is for"
          value={values.description}
          onChange={set("description")}
        />
      </div>
      {!locked && (
        <Choice<DiscountKind>
          hideLegend
          legend="What it takes off"
          value={values.discountType}
          onChange={(discountType) =>
            setValues((prev) => ({ ...prev, discountType }))
          }
          options={[
            { value: "PERCENTAGE", title: "A share of the price" },
            { value: "FIXED_AMOUNT", title: "The same amount each time" },
          ]}
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="discount-value"
          label={percentage ? "Percent off" : "Amount off (₹)"}
          inputMode="decimal"
          value={values.value}
          onChange={set("value")}
          disabled={locked}
        />
        {percentage && (
          <TextField
            id="discount-cap"
            label="Most it takes off (₹)"
            inputMode="decimal"
            value={values.cap}
            onChange={set("cap")}
            hint="Leave it empty for no top limit."
          />
        )}
        <TextField
          id="discount-max-uses"
          label="How many times it works"
          inputMode="numeric"
          value={values.maxUses}
          onChange={set("maxUses")}
          hint="Leave it empty for no limit."
        />
        <TextField
          id="discount-expires"
          label="Ends (India time)"
          type="datetime-local"
          value={values.expiresAt}
          onChange={set("expiresAt")}
          hint="Leave it empty to keep it."
        />
      </div>
    </ConfirmDialog>
  );
}

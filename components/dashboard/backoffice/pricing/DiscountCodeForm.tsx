"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  discountTermsLocked,
  type DiscountCodeRow,
} from "@/lib/backoffice/discount-codes";

import {
  createDiscountBody,
  discountFormValues,
  editDiscountBody,
  type DiscountFormValues,
} from "./discount-code-form";

export const DISCOUNT_CODES_ENDPOINT = "/api/admin/discount-codes";
export const DISCOUNT_CODES_QUERY_KEY = ["admin-discount-codes"] as const;

type TextKey = Exclude<keyof DiscountFormValues, "discountType">;

function TextField({
  id,
  label,
  value,
  onChange,
  disabled,
  placeholder,
  type,
}: Readonly<{
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  type?: "datetime-local";
}>) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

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
  const queryClient = useQueryClient();
  const [values, setValues] = useState(() => discountFormValues(code));
  const [error, setError] = useState<string | null>(null);
  const locked = code !== null && discountTermsLocked(code);
  const percentage = values.discountType === "PERCENTAGE";
  const set = (key: TextKey) => (value: string) =>
    setValues((prev) => ({ ...prev, [key]: value }));

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      code
        ? callOpsDoor(`${DISCOUNT_CODES_ENDPOINT}/${code.id}`, body, "PATCH")
        : callOpsDoor(DISCOUNT_CODES_ENDPOINT, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: [...DISCOUNT_CODES_QUERY_KEY],
      });
      onClose();
    },
    onError: (err: Error) => setError(err.message),
  });

  const handleSave = () => {
    setError(null);
    const now = new Date();
    const body = code
      ? editDiscountBody(code, values, now)
      : createDiscountBody(values, now);
    if (typeof body === "string") {
      setError(body);
      return;
    }
    save.mutate(body);
  };

  return (
    <ResponsiveModal open onOpenChange={(open) => !open && onClose()}>
      <ResponsiveModalContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>
            {code ? `Edit ${code.code}` : "New discount code"}
          </ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          {locked && (
            <p className="text-sm text-muted-foreground">
              This code has been used, so its code, type and value can no longer
              change.
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField
              id="discount-code"
              label="Code *"
              value={values.code}
              onChange={set("code")}
              disabled={locked}
              placeholder="WELCOME10"
            />
            <TextField
              id="discount-description"
              label="What it is for"
              value={values.description}
              onChange={set("description")}
            />
            <div className="space-y-1.5">
              <Label htmlFor="discount-type">Type *</Label>
              <Select
                value={values.discountType}
                disabled={locked}
                onValueChange={(next) => {
                  if (next === "PERCENTAGE" || next === "FIXED_AMOUNT") {
                    setValues((prev) => ({ ...prev, discountType: next }));
                  }
                }}
              >
                <SelectTrigger id="discount-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="PERCENTAGE">Percentage</SelectItem>
                  <SelectItem value="FIXED_AMOUNT">Fixed amount</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <TextField
              id="discount-value"
              label={percentage ? "Percent off *" : "Amount off (₹) *"}
              value={values.value}
              onChange={set("value")}
              disabled={locked}
            />
            {percentage && (
              <TextField
                id="discount-cap"
                label="Most it takes off (₹)"
                value={values.cap}
                onChange={set("cap")}
                placeholder="No cap"
              />
            )}
            <TextField
              id="discount-max-uses"
              label="Use limit"
              value={values.maxUses}
              onChange={set("maxUses")}
              placeholder="No limit"
            />
            <TextField
              id="discount-expires"
              label="Expires (IST)"
              type="datetime-local"
              value={values.expiresAt}
              onChange={set("expiresAt")}
            />
          </div>
          <TextField
            id="discount-reason"
            label="Reason *"
            value={values.reason}
            onChange={set("reason")}
            placeholder={
              code ? "Why the code is changing" : "Why the code is needed"
            }
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={save.isPending}>
            {save.isPending && (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            )}
            {code ? "Save changes" : "Create code"}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

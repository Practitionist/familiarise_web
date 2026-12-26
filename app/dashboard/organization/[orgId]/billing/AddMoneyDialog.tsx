"use client";

/** How much to add; the payment itself is in Razorpay's window. */
import { useState } from "react";

import { TextField } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  refusalText,
  RefusalError,
} from "@/lib/dashboard/org-commerce/request";
import { useAddMoney } from "./useAddMoney";
import { isAbortError } from "./wallet-api";

const MIN_RUPEES = 100;

export function AddMoneyDialog({
  orgId,
  open,
  onOpenChange,
  onAnnounced,
}: Readonly<{
  orgId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAnnounced: (topUpId: string) => void;
}>) {
  const [amount, setAmount] = useState("1000");
  const add = useAddMoney({
    orgId,
    open,
    onDone: () => onOpenChange(false),
    onAnnounced,
  });
  const paise = Math.round(Number(amount) * 100);
  const enough = Number.isFinite(paise) && paise >= MIN_RUPEES * 100;
  const { error } = add;

  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (enough && !add.isPending) add.mutate(paise);
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>Add money</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              At least ₹{MIN_RUPEES}. You pay on the next screen.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          <TextField
            label="Amount"
            type="number"
            prefix="₹"
            value={amount}
            onChange={setAmount}
          />
          {error && !isAbortError(error) && (
            <p role="alert" className="text-sm text-destructive">
              {error instanceof RefusalError
                ? refusalText(error)
                : error.message}
            </p>
          )}
          <ResponsiveModalFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={!enough || add.isPending}
            >
              {add.isPending ? "Opening…" : "Continue"}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

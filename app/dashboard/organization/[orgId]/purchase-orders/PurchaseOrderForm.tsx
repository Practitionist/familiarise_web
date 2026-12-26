"use client";

/** Adding or editing one purchase order. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { TextField, TwoFields } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { useToast } from "@/hooks/use-toast";
import { todayKey } from "@/lib/dashboard/org-commerce/days";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import {
  createPurchaseOrder,
  patchPurchaseOrder,
  purchaseOrdersKey,
  type PurchaseOrder,
} from "./po-api";

const paiseOf = (typed: string) =>
  Math.round(Number(typed.replaceAll(",", "")) * 100);
const rupeesOf = (paise: number) => String(paise / 100);

interface Typed {
  number: string;
  total: string;
  left: string;
  dated: string;
  until: string;
  link: string;
}

function problemWith(f: Typed, editing: boolean): string | null {
  if (!f.number.trim()) return "Enter the purchase order’s number.";
  const total = paiseOf(f.total);
  if (!Number.isFinite(total) || total <= 0) return "Enter the total amount.";
  if (editing) {
    const left = paiseOf(f.left);
    if (!Number.isFinite(left) || left < 0) return "Enter the amount left.";
    if (left > total) return "The amount left can’t be more than the total.";
  }
  if (!f.dated) return "Enter the date on the purchase order.";
  if (f.until && f.until <= f.dated) {
    return "“Good until” must be after the date on the purchase order.";
  }
  if (f.link.trim() && !f.link.trim().startsWith("https://")) {
    return "The link to the document must start with https://";
  }
  return null;
}

/** Only what was changed, so an invoice that draws on it meanwhile is not undone. */
export function changedFields(f: Typed, was: PurchaseOrder) {
  const total = paiseOf(f.total);
  const left = paiseOf(f.left);
  const until = f.until || null;
  const link = f.link.trim() || null;
  return {
    ...(total !== was.totalAmountPaise && { totalAmountPaise: total }),
    ...(left !== was.remainingAmountPaise && { remainingAmountPaise: left }),
    ...(until !== (was.validUntil?.slice(0, 10) ?? null) && {
      validUntil: until,
    }),
    ...(link !== was.uploadedDocUrl && { uploadedDocUrl: link }),
  };
}

export function PurchaseOrderForm({
  orgId,
  po,
  onClose,
}: Readonly<{
  orgId: string;
  /** The one being edited; null adds a new one. */
  po: PurchaseOrder | null;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState<Typed>({
    number: po?.poNumber ?? "",
    total: po ? rupeesOf(po.totalAmountPaise) : "",
    left: po ? rupeesOf(po.remainingAmountPaise) : "",
    dated: po ? po.poDate.slice(0, 10) : todayKey(),
    until: po?.validUntil?.slice(0, 10) ?? "",
    link: po?.uploadedDocUrl ?? "",
  });
  const [problem, setProblem] = useState<string | null>(null);
  const set = (key: keyof Typed) => (value: string) => {
    setProblem(null);
    setForm((f) => ({ ...f, [key]: value }));
  };
  const save = useMutation({
    mutationFn: async () => {
      if (!po) {
        return createPurchaseOrder(orgId, {
          poNumber: form.number.trim(),
          poDate: form.dated,
          validUntil: form.until || null,
          totalAmountPaise: paiseOf(form.total),
          uploadedDocUrl: form.link.trim() || null,
        });
      }
      const body = changedFields(form, po);
      return Object.keys(body).length > 0
        ? patchPurchaseOrder(orgId, po.id, body)
        : null;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: purchaseOrdersKey(orgId),
      });
      toast({ title: po ? "Saved" : `${form.number.trim()} is added` });
      onClose();
    },
    onError: (error) => setProblem(refusalText(error)),
  });
  // A closed or cancelled one keeps its amounts; only its document can change.
  const settled = po !== null && po.status !== "ACTIVE";

  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => !open && !save.isPending && onClose()}
    >
      <ResponsiveModalContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const wrong = problemWith(form, po !== null);
            setProblem(wrong);
            if (!wrong) save.mutate();
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>
              {po ? `Edit ${po.poNumber}` : "Add a purchase order"}
            </ResponsiveModalTitle>
            <ResponsiveModalDescription>
              {po
                ? "Invoices take from the amount left by themselves."
                : "Your finance team gives you the number."}
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          <TextField
            label="Number"
            value={form.number}
            onChange={set("number")}
            disabled={po !== null}
          />
          <TwoFields>
            <TextField
              label="Total amount"
              prefix="₹"
              type="number"
              value={form.total}
              onChange={set("total")}
              disabled={settled}
            />
            {po ? (
              <TextField
                label="Amount left"
                prefix="₹"
                type="number"
                value={form.left}
                onChange={set("left")}
                disabled={settled}
                hint="Change it only for spending outside Familiarise."
              />
            ) : (
              <TextField
                label="Dated"
                type="date"
                value={form.dated}
                onChange={set("dated")}
              />
            )}
          </TwoFields>
          <TwoFields>
            <TextField
              label="Good until"
              optional
              type="date"
              value={form.until}
              onChange={set("until")}
              disabled={settled}
            />
            <TextField
              label="Link to the document"
              optional
              placeholder="https://"
              value={form.link}
              onChange={set("link")}
            />
          </TwoFields>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          <ResponsiveModalFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              disabled={save.isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={save.isPending}
            >
              {save.isPending ? "Saving…" : po ? "Save changes" : "Add it"}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

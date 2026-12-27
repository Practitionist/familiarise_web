"use client";

import { ExternalLink } from "lucide-react";
import { useId, useState } from "react";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { RAZORPAYX_URL } from "@/lib/backoffice/razorpay-links";
import { OperatorTime } from "@/lib/time/operator-time";
import { gatewayPayoutIdSchema } from "@/schemas/backoffice/payout-accounts";

export interface StuckPayout {
  id: string;
  payee: string;
  amountPaise: number;
  startedAt: string | null;
}

type Finding = "paid" | "not-paid";

/** Each rail's door and the body it takes for a finding. */
const DOOR = {
  expert: (id: string, finding: Finding) => ({
    url: `/api/admin/payouts/${id}`,
    body: { action: `resolve-${finding}` },
  }),
  organisation: (id: string, finding: Finding) => ({
    url: `/api/admin/org-payouts/${id}/resolve`,
    body: { outcome: finding },
  }),
} as const;

/**
 * Settles a payout that may have been sent and got no answer, by what a person
 * read in Razorpay. Neither answer is taken on trust: the door asks Razorpay
 * again, and "paid" only links the two, so the payout is marked paid when
 * Razorpay says it is.
 */
export function SettlePayoutDialog({
  rail,
  payout,
  invalidate,
  onClose,
}: Readonly<{
  rail: keyof typeof DOOR;
  payout: StuckPayout;
  invalidate: readonly (readonly unknown[])[];
  onClose: () => void;
}>) {
  const id = useId();
  const door = useDoor(invalidate);
  const [finding, setFinding] = useState<Finding | null>(null);
  const [gatewayId, setGatewayId] = useState("");
  const amount = rupees(payout.amountPaise);
  const typedId = gatewayId.trim();
  const idReady = gatewayPayoutIdSchema.safeParse(typedId).success;
  const paid = finding === "paid";

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Did ${payout.payee} get ${amount}?`}
      description="We asked the bank to pay it and never got a clear answer. Look it up in Razorpay first."
      confirmLabel={
        finding === "not-paid" ? "It wasn’t paid" : "Link this payment"
      }
      canConfirm={finding === "not-paid" || (paid && idReady)}
      // The failure notice the payee gets carries this text.
      requireReason={{
        label:
          finding === "not-paid"
            ? `What you found. ${payout.payee} gets this in an email`
            : "What you found, and where",
      }}
      warning={
        finding === "not-paid"
          ? `If it was paid and Razorpay can’t show it yet, ${payout.payee} could be paid twice. Only say this when you are sure.`
          : undefined
      }
      onConfirm={async ({ reason }) => {
        if (!finding) return;
        const { url, body } = DOOR[rail](payout.id, finding);
        await door(
          url,
          {
            ...body,
            reason,
            ...(paid ? { gatewayPayoutId: typedId } : {}),
          },
          paid
            ? "Linked. It shows as paid once Razorpay confirms it"
            : `${amount} is waiting to be paid again`,
        );
      }}
    >
      <Facts
        items={[
          ["Asked for", <OperatorTime key="at" value={payout.startedAt} />],
          [
            "Our reference in Razorpay",
            <CopyId key="id" value={payout.id} label="payout number" />,
          ],
          [
            "Look it up",
            <a
              key="link"
              href={RAZORPAYX_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium underline underline-offset-4"
            >
              Open Razorpay
              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
            </a>,
          ],
        ]}
      />
      <Choice<Finding>
        hideLegend
        legend="What Razorpay shows"
        value={finding}
        onChange={setFinding}
        options={[
          {
            value: "paid",
            title: "It was paid, or is on its way",
            detail:
              "We check that the number, the amount and the account match, then wait for Razorpay to confirm it.",
            extra: (
              <TextField
                id={`${id}-gateway`}
                label="Payout number from Razorpay"
                placeholder="pout_…"
                value={gatewayId}
                onChange={setGatewayId}
                problem={
                  typedId !== "" && !idReady
                    ? "It starts with pout_ and has letters and numbers after it."
                    : null
                }
              />
            ),
          },
          {
            value: "not-paid",
            title: "It was never sent, or it failed",
            detail: `No money moves now. The ${amount} goes back to waiting and into a later payout. ${payout.payee} is told this one failed.`,
          },
        ]}
      />
    </ConfirmDialog>
  );
}

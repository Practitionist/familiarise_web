"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  OPEN_TRY_NOTE,
  useOnce,
  type OpenTries,
} from "@/components/dashboard/backoffice/money/once-key";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import { rupeesToPaise } from "@/lib/backoffice/rupees";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";

type Account = NonNullable<OrgDetail["billingAccount"]>;
type Direction = "add" | "take";

interface Correction {
  /** Signed: below zero takes money out. */
  amountPaise: number;
  reason: string;
}
const openCorrections: OpenTries<Correction> = new Map();
/** What the door answers only after it has looked for the key. */
const SETTLES = ["IDEMPOTENCY_KEY_REUSED", "WALLET_INSUFFICIENT_FUNDS"];

const correctedAnswer = z.object({ balanceAfterPaise: z.number() });

/** Whether the account has a wallet to show: it pays from one, or one still holds a balance. */
export const hasWallet = (account: OrgDetail["billingAccount"]) =>
  account !== null &&
  (account.fundingSource === "WALLET" || account.walletBalancePaise !== null);

/** Admin only: adds money to the wallet or takes some out, with the balance it leaves before anyone presses. */
function CorrectWalletDialog({
  org,
  account,
  onClose,
}: Readonly<{ org: OrgDetail; account: Account; onClose: () => void }>) {
  const router = useRouter();
  const door = useDoor([]);
  const { open, send } = useOnce(openCorrections, account.id, SETTLES);
  const [direction, setDirection] = useState<Direction>("add");
  const [amount, setAmount] = useState("");

  const now = account.walletBalancePaise ?? 0;
  const typed = rupeesToPaise(amount);
  const readable = typed !== null && typed > 0;
  const entered = readable ? typed : 0;
  // An open try is finished as it was sent, whatever the balance is by now.
  const signed =
    open?.amountPaise ?? (direction === "add" ? entered : -entered);
  const magnitude = Math.abs(signed);
  const after = now + signed;
  let problem: string | null = null;
  if (amount !== "" && !readable)
    problem = "Enter rupees above zero, like 500 or 500.50.";
  else if (after < 0)
    problem = `There is ${rupees(now)} in it, and it can’t go below zero.`;
  const ready = open !== null || (readable && problem === null);
  const [verb, youDo] = signed < 0 ? ["Take", "You take"] : ["Add", "You add"];

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Correct ${org.name}’s wallet`}
      description="Use it to give them value or take back what they shouldn’t have. No money goes to or from a bank. You may be asked to sign in again."
      confirmLabel={ready ? `${verb} ${rupees(magnitude)}` : "Correct it"}
      canConfirm={ready}
      requireReason={
        open
          ? undefined
          : {
              label: "Why",
              placeholder: "For example: a top-up that was counted twice",
            }
      }
      requireTyped={
        ready ? typedWordFor(TYPED_CONFIRM_WORDS.approve, magnitude) : undefined
      }
      confirmFor={String(signed)}
      onConfirm={({ reason = "" }) =>
        send({ amountPaise: signed, reason }, (values, idempotencyKey) =>
          door(
            `/api/admin/billing-accounts/${account.id}/wallet-adjustment`,
            { ...values, idempotencyKey },
            (data) => {
              const answer = correctedAnswer.safeParse(data);
              return answer.success
                ? `Wallet corrected. ${rupees(answer.data.balanceAfterPaise)} is in it now`
                : "Wallet corrected";
            },
          ),
        ).finally(() => router.refresh())
      }
    >
      {open ? (
        <p className="text-sm">{OPEN_TRY_NOTE}</p>
      ) : (
        <>
          <Choice<Direction>
            hideLegend
            legend="Add or take"
            value={direction}
            onChange={setDirection}
            options={[
              {
                value: "add",
                title: "Add money",
                detail: "Familiarise pays for it.",
              },
              {
                value: "take",
                title: "Take money out",
                detail: "It becomes ours.",
              },
            ]}
          />
          <TextField
            id="wallet-amount"
            label="How much (₹)"
            inputMode="decimal"
            value={amount}
            onChange={setAmount}
            problem={problem}
          />
        </>
      )}
      <Facts
        items={[
          ["In the wallet now", rupees(now)],
          ready && [youDo, rupees(magnitude)],
          open
            ? ["Why", open.reason]
            : ready && ["In it afterwards", rupees(after)],
        ]}
      />
      {org.walletFrozen && (
        <p className="text-[13px] text-muted-foreground">
          This wallet is frozen because it didn’t match our books. A correction
          changes both, so it doesn’t fix that.
        </p>
      )}
    </ConfirmDialog>
  );
}

/** What an organisation has with us to spend on sessions, and an admin's correction of it. */
export function OrgWallet({ org }: Readonly<{ org: OrgDetail }>) {
  const { can } = useBackofficeCapability();
  const [open, setOpen] = useState(false);
  const account = org.billingAccount;
  if (!account || !hasWallet(account)) return null;
  return (
    <Panel
      title="Wallet"
      action={
        org.walletFrozen && <StatusBadge label="Frozen" tone="critical" />
      }
    >
      <div className="space-y-1 px-4 py-3 sm:px-5">
        <p className="text-xl font-semibold tabular-nums">
          {rupees(account.walletBalancePaise ?? 0)}
        </p>
        <p className="text-[13px] text-muted-foreground">
          {org.walletFrozen
            ? "It can’t be spent until the mismatch is fixed and it is unfrozen."
            : "They spend it on their members’ sessions."}
        </p>
      </div>
      {can("payments.manage") && (
        <div className="flex justify-end border-t border-border px-4 py-3 sm:px-5">
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => setOpen(true)}
          >
            Correct it
          </Button>
        </div>
      )}
      {open && (
        <CorrectWalletDialog
          org={org}
          account={account}
          onClose={() => setOpen(false)}
        />
      )}
    </Panel>
  );
}

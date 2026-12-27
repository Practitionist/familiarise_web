"use client";

import { useState } from "react";

import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import {
  OpsDoorError,
  useDoor,
} from "@/components/dashboard/backoffice/money/ops-door";
import {
  UserSearchCombobox,
  type FoundUser,
} from "@/components/dashboard/backoffice/support/UserSearchCombobox";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Label } from "@/components/ui/label";
import { istDayEnd } from "@/lib/backoffice/list-date-range";
import { formatPerson } from "@/lib/backoffice/person";
import { REFERRAL_CREDIT_MAX_PAISE } from "@/lib/referrals/credit-limit";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";

import {
  CREDIT_SOURCE_LABEL,
  CREDITS_QUERY_KEY,
  newIdempotencyKey,
  parseInrInputToPaise,
} from "./referral-shared";

type GivenSource = "COMPENSATION" | "MANUAL";

/** Admin only: gives one person credit they can spend at once. */
export function GiveCreditDialog({
  onClose,
}: Readonly<{ onClose: () => void }>) {
  const door = useDoor([CREDITS_QUERY_KEY]);
  const [person, setPerson] = useState<FoundUser | null>(null);
  const [amount, setAmount] = useState("");
  const [source, setSource] = useState<GivenSource>("COMPENSATION");
  const [until, setUntil] = useState("");
  // Kept while the last try may still have landed, so trying again never gives twice.
  const [openKey, setOpenKey] = useState<string | null>(null);

  const typedPaise = parseInrInputToPaise(amount);
  const tooMuch = typedPaise !== null && typedPaise > REFERRAL_CREDIT_MAX_PAISE;
  const amountPaise = tooMuch ? null : typedPaise;
  const most = `${rupees(REFERRAL_CREDIT_MAX_PAISE)} is the most in one credit.`;
  let amountProblem: string | null = null;
  if (tooMuch) amountProblem = most;
  else if (amount !== "" && typedPaise === null)
    amountProblem = "Enter rupees above zero, like 500 or 500.50.";
  // The typed day is an India day, and the credit lasts until that day ends.
  const end = until === "" ? null : istDayEnd(until);
  const untilOk = until === "" || (end !== null && end > new Date());

  const give = async (reason: string) => {
    if (!person || amountPaise === null) return;
    const idempotencyKey = openKey ?? newIdempotencyKey();
    try {
      await door(
        "/api/admin/referrals/credits",
        {
          userId: person.id,
          amountPaise,
          source,
          expiresAt: end?.toISOString() ?? null,
          reason,
          idempotencyKey,
        },
        `${rupees(amountPaise)} of credit given`,
      );
    } catch (error) {
      const refused = error instanceof OpsDoorError && error.status < 500;
      setOpenKey(refused ? null : idempotencyKey);
      if (error instanceof OpsDoorError) {
        if (error.code === "DUPLICATE_IDEMPOTENCY_KEY")
          throw new Error(
            "An earlier try did go through. Close this and look at their credit before you give more.",
          );
        throw error;
      }
      throw new Error(
        "We can’t tell if that went through. Press it again: it won’t give the credit twice.",
      );
    }
  };

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Give credit"
      description="Money with us that they can spend on sessions. It never goes to their bank. You may be asked to sign in again."
      confirmLabel={
        amountPaise === null ? "Give it" : `Give ${rupees(amountPaise)}`
      }
      canConfirm={person !== null && amountPaise !== null && untilOk}
      requireReason={{
        placeholder: "For example: the case number, and what went wrong",
      }}
      requireTyped={typedWordFor(TYPED_CONFIRM_WORDS.pay, amountPaise ?? 0)}
      confirmFor={`${person?.id}:${amountPaise}`}
      warning="They can spend it at once. What they have spent can’t be taken back."
      onConfirm={({ reason }) => give(reason ?? "")}
    >
      <div className="space-y-1.5">
        <Label htmlFor="give-credit-person">Who gets it</Label>
        <UserSearchCombobox
          id="give-credit-person"
          value={person}
          onChange={setPerson}
        />
      </div>
      <Choice<GivenSource>
        hideLegend
        legend="Why they get it"
        value={source}
        onChange={setSource}
        options={[
          { value: "COMPENSATION", title: CREDIT_SOURCE_LABEL.COMPENSATION },
          { value: "MANUAL", title: "Any other reason" },
        ]}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="give-credit-amount"
          label="How much (₹)"
          inputMode="decimal"
          value={amount}
          onChange={setAmount}
          hint={most}
          problem={amountProblem}
        />
        <TextField
          id="give-credit-until"
          label="Until which day"
          type="date"
          value={until}
          onChange={setUntil}
          hint="Leave it empty for no end date."
          problem={untilOk ? null : "Pick today or a later day."}
        />
      </div>
      {person && amountPaise !== null && untilOk && (
        <Facts
          items={[
            ["To", formatPerson(person).primary, person.email],
            ["Amount", rupees(amountPaise)],
            ["Who pays for it", "Familiarise"],
            [
              "Until",
              end
                ? `The end of ${formatOperatorInstant(new Date(end.getTime() - 1), "date")}`
                : "No end date",
            ],
          ]}
        />
      )}
    </ConfirmDialog>
  );
}

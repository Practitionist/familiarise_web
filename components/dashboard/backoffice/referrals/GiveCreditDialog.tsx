"use client";

import { useState } from "react";

import {
  Facts,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  OPEN_TRY_NOTE,
  useOnce,
  type OpenTries,
} from "@/components/dashboard/backoffice/money/once-key";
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
  parseInrInputToPaise,
} from "./referral-shared";

type GivenSource = "COMPENSATION" | "MANUAL";

interface Gift {
  person: FoundUser;
  amountPaise: number;
  source: GivenSource;
  expiresAt: string | null;
  reason: string;
}
const openGifts: OpenTries<Gift> = new Map();
/** What the door answers only after it has looked for the key. */
const SETTLES = ["DUPLICATE_IDEMPOTENCY_KEY", "INVALID_EXPIRY"];

/** What one credit gives, to whom and until when. */
function GiftFacts({ gift }: Readonly<{ gift: Omit<Gift, "source"> }>) {
  const { person, amountPaise, expiresAt, reason } = gift;
  return (
    <Facts
      items={[
        ["To", formatPerson(person).primary, person.email],
        ["Amount", rupees(amountPaise)],
        ["Who pays for it", "Familiarise"],
        [
          "Until",
          expiresAt
            ? `The end of ${formatOperatorInstant(new Date(Date.parse(expiresAt) - 1), "date")}`
            : "No end date",
        ],
        reason !== "" && ["Reason", reason],
      ]}
    />
  );
}

/** Admin only: gives one person credit they can spend at once. */
export function GiveCreditDialog({
  onClose,
}: Readonly<{ onClose: () => void }>) {
  const door = useDoor([CREDITS_QUERY_KEY]);
  const [person, setPerson] = useState<FoundUser | null>(null);
  const [amount, setAmount] = useState("");
  const [source, setSource] = useState<GivenSource>("COMPENSATION");
  const [until, setUntil] = useState("");
  // One open credit at a time, whoever it is for: it is finished before the next is written.
  const { open, send } = useOnce(openGifts, "credit", SETTLES);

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

  const written =
    person && amountPaise !== null && untilOk
      ? {
          person,
          amountPaise,
          source,
          expiresAt: end?.toISOString() ?? null,
          reason: "",
        }
      : null;
  const gift = open ?? written;
  const shown = open?.amountPaise ?? amountPaise;

  const give = async (reason: string) => {
    if (!gift) return;
    await send({ ...gift, reason }, ({ person: to, ...values }, key) =>
      door(
        "/api/admin/referrals/credits",
        { ...values, userId: to.id, idempotencyKey: key },
        `${rupees(values.amountPaise)} of credit given`,
      ),
    );
  };

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Give credit"
      description="Money with us that they can spend on sessions. It never goes to their bank. You may be asked to sign in again."
      confirmLabel={shown === null ? "Give it" : `Give ${rupees(shown)}`}
      canConfirm={gift !== null}
      requireReason={
        open
          ? undefined
          : {
              placeholder: "For example: the case number, and what went wrong",
            }
      }
      requireTyped={typedWordFor(TYPED_CONFIRM_WORDS.pay, shown ?? 0)}
      confirmFor={`${(open?.person ?? person)?.id}:${shown}`}
      warning="They can spend it at once. What they have spent can’t be taken back."
      onConfirm={({ reason }) => give(reason ?? "")}
    >
      {open ? (
        <p className="text-sm">{OPEN_TRY_NOTE}</p>
      ) : (
        <>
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
              {
                value: "COMPENSATION",
                title: CREDIT_SOURCE_LABEL.COMPENSATION,
              },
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
        </>
      )}
      {gift && <GiftFacts gift={gift} />}
    </ConfirmDialog>
  );
}

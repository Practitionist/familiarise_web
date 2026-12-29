"use client";

/** The questions that decide a program, for the new page and the change page. */
import type { FundingSource } from "@prisma/client";

import {
  Choice,
  SelectField,
  TextField,
  Tick,
  TwoFields,
} from "@/components/dashboard/form/fields";
import {
  isUnlimited,
  overOf,
  type Cycle,
  type PlanType,
  type RuleForm,
} from "./program-form";
import { CYCLE_EVERY, fundingNote } from "./program-words";

const RESTARTS: Record<Cycle, string> = {
  MONTHLY: "Every month",
  QUARTERLY: "Every three months",
  ANNUAL: "Every year",
};

const COVERS: { type: PlanType; label: string; detail?: string }[] = [
  { type: "CONSULTATION", label: "One-to-one calls" },
  {
    type: "MENTORSHIP",
    label: "Mentorships",
    detail: "Several sessions with one expert",
  },
  { type: "WEBINAR", label: "Webinars" },
  { type: "CLASS", label: "Classes" },
];

const ORG_PAYS: Record<FundingSource, string> = {
  INVOICE: "It’s added to your invoice.",
  WALLET: "It’s taken from your wallet.",
  LICENSE: "It’s invoiced on top of your licence fee.",
  PERSONAL: "Only for bookings you pay for.",
};

export function RuleFields({
  form,
  onChange,
  funding,
  /** A program that exists keeps its kind; one edited in place keeps its cycle too. */
  typeFixed = false,
  cycleFixed = false,
}: Readonly<{
  form: RuleForm;
  onChange: (change: Partial<RuleForm>) => void;
  funding: FundingSource | null;
  typeFixed?: boolean;
  cycleFixed?: boolean;
}>) {
  const over = overOf(form, funding);
  const note = fundingNote(form, funding);
  const money = (label: string, value: string, key: "price" | "amount") => (
    <TextField
      label={label}
      prefix="₹"
      type="number"
      value={value}
      onChange={(v) => onChange({ [key]: v })}
    />
  );
  const limits = (label: string) => (
    <TwoFields>
      <TextField
        label={label}
        prefix="₹"
        type="number"
        value={form.max}
        onChange={(max) => onChange({ max })}
      />
      <TextField
        label="Extra charge"
        optional
        type="number"
        hint="A percentage added to each extra session."
        value={form.surcharge}
        onChange={(surcharge) => onChange({ surcharge })}
      />
    </TwoFields>
  );
  const within = CYCLE_EVERY[form.cycle];

  return (
    <div className="space-y-6">
      <Choice
        legend="What each person gets"
        value={form.type === "CREDIT_POOL" ? "CREDIT_POOL" : "LICENSED_SEAT"}
        onChange={(type) => onChange({ type })}
        options={[
          {
            value: "LICENSED_SEAT",
            title: "A number of sessions",
            detail: "Best when you want everyone to have the same help.",
            disabled: typeFixed && form.type !== "LICENSED_SEAT",
            extra: (
              <TwoFields>
                <TextField
                  label="Sessions for each person"
                  type="number"
                  hint="Leave empty for no limit."
                  value={form.sessions}
                  onChange={(sessions) => onChange({ sessions })}
                />
                {money("Price for each person", form.price, "price")}
              </TwoFields>
            ),
          },
          {
            value: "CREDIT_POOL",
            title: "An amount of money",
            detail: "Each person spends it on the sessions they choose.",
            disabled: typeFixed && form.type !== "CREDIT_POOL",
            extra: (
              <TwoFields>
                {money("Amount for each person", form.amount, "amount")}
              </TwoFields>
            ),
          },
        ]}
      />
      {typeFixed && (
        <p className="text-[13px] text-muted-foreground">
          To switch between sessions and money, end this program and create a
          new one.
        </p>
      )}
      <SelectField
        label="It starts again"
        className="sm:max-w-xs"
        value={form.cycle}
        disabled={cycleFixed}
        onChange={(v) => {
          if (v === "MONTHLY" || v === "QUARTERLY" || v === "ANNUAL") {
            onChange({ cycle: v });
          }
        }}
        options={Object.entries(RESTARTS).map(([value, label]) => ({
          value,
          label,
        }))}
      />
      <fieldset>
        <legend className="text-sm font-medium">What it covers</legend>
        <div className="mt-1 grid sm:grid-cols-2">
          {COVERS.map((c) => (
            <Tick
              key={c.type}
              label={c.label}
              detail={c.detail}
              checked={form.covers.includes(c.type)}
              onChange={(on) =>
                onChange({
                  covers: on
                    ? [...form.covers, c.type]
                    : form.covers.filter((t) => t !== c.type),
                })
              }
            />
          ))}
        </div>
      </fieldset>
      {isUnlimited(form) ? (
        <p className="text-sm text-muted-foreground">
          With no limit on sessions, nobody runs out.
        </p>
      ) : (
        <>
          <div className="space-y-2">
            <Choice
              legend="When someone has used it all"
              value={over}
              onChange={(next) => onChange({ over: next })}
              options={[
                {
                  value: "BLOCK",
                  title: "Stop there",
                  detail: "They can book again when it starts again.",
                },
                {
                  value: "CHARGE_ORG",
                  title: "The organisation pays for more",
                  detail: funding ? ORG_PAYS[funding] : undefined,
                  extra: limits(`Most you’ll pay ${within}`),
                },
                {
                  value: "CHARGE_MEMBER",
                  title: "The member pays for more",
                  detail: "They pay the extra themselves.",
                  extra: limits(`Most a member can be charged ${within}`),
                },
              ]}
            />
            {note && (
              <p className="text-[13px] text-muted-foreground">{note}</p>
            )}
          </div>
          <TextField
            label="Most one session can cost"
            optional
            prefix="₹"
            type="number"
            hint="Sessions that cost more won’t be covered."
            className="sm:max-w-xs"
            value={form.cap}
            onChange={(cap) => onChange({ cap })}
          />
        </>
      )}
    </div>
  );
}

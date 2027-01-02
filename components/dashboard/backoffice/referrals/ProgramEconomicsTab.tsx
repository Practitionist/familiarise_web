"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  plural,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import {
  OpsDoorError,
  useDoor,
} from "@/components/dashboard/backoffice/money/ops-door";
import {
  Lines,
  RowsLoading,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  bpsAsPercent,
  bpsAsPercentInput,
  percentToBps,
} from "@/lib/backoffice/fee-percent";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";

const CONFIG_ENDPOINT = "/api/admin/referrals/config";
const CONFIG_QUERY_KEY = ["admin-referral-program-config"];

interface ReferralProgramConfigData {
  id: string;
  isActive: boolean;
  isPaused: boolean;
  monthlyBudgetPaise: number;
  currentPeriod: string;
  currentMonthSpentPaise: number;
  referrerRewardPaise: number;
  discountBps: number;
  discountMaxPaise: number;
  redemptionCapBps: number;
  minOrderPaise: number;
  creditExpiryDays: number;
  qualifyWindowDays: number;
  perCodeLifetimeCap: number;
  perReferrerYearlyCapPaise: number;
  weeklyVestCap: number;
  expertYearlyReferralCap: number;
  expertWaiverSessions: number;
  expertWaiverDays: number;
  expertReferralBudgetPaise: number;
  /** Null while a rule is off. */
  holdSameIpReferrals: number | null;
  holdSameDeviceReferrals: number | null;
  holdWindowDays: number | null;
  version: number;
}

const FIELDS = [
  {
    key: "monthlyBudget",
    id: "cfg-budget",
    label: "The most we spend in a month (₹)",
  },
  {
    key: "referrerReward",
    id: "cfg-reward",
    label: "The person who brings a friend gets (₹)",
  },
  {
    key: "discountBps",
    id: "cfg-discount-bps",
    label: "The friend gets off (%)",
  },
  {
    key: "discountMax",
    id: "cfg-discount-max",
    label: "The most the friend gets off (₹)",
  },
  {
    key: "redemptionCapBps",
    id: "cfg-redemption-bps",
    label: "Credit can pay, of an order (%)",
  },
  { key: "minOrder", id: "cfg-min-order", label: "The smallest order (₹)" },
] as const;

/** When a referral waits for a person instead of paying; an empty field switches its rule off. */
const HOLD_FIELDS = [
  {
    key: "holdSameIp",
    id: "cfg-hold-ip",
    label: "Friends from one internet connection",
    hint: "From this many, a person checks them. Empty: never.",
  },
  {
    key: "holdSameDevice",
    id: "cfg-hold-device",
    label: "Friends from one device",
    hint: "From this many, a person checks them. Empty: never.",
  },
  {
    key: "holdWindow",
    id: "cfg-hold-window",
    label: "Counted over (days)",
    hint: "Empty: over all time.",
  },
] as const;

type FieldKey =
  (typeof FIELDS)[number]["key"] | (typeof HOLD_FIELDS)[number]["key"];
type FormValues = Record<FieldKey, string>;

const wholeText = (value: number | null) =>
  value === null ? "" : String(value);

function formOf(cfg: ReferralProgramConfigData): FormValues {
  return {
    monthlyBudget: paiseToRupees(cfg.monthlyBudgetPaise),
    referrerReward: paiseToRupees(cfg.referrerRewardPaise),
    discountBps: bpsAsPercentInput(cfg.discountBps),
    discountMax: paiseToRupees(cfg.discountMaxPaise),
    redemptionCapBps: bpsAsPercentInput(cfg.redemptionCapBps),
    minOrder: paiseToRupees(cfg.minOrderPaise),
    holdSameIp: wholeText(cfg.holdSameIpReferrals),
    holdSameDevice: wholeText(cfg.holdSameDeviceReferrals),
    holdWindow: wholeText(cfg.holdWindowDays),
  };
}

interface ConfigPayload extends Record<string, unknown> {
  expectedVersion: number;
  isPaused: boolean;
  monthlyBudgetPaise: number;
  referrerRewardPaise: number;
  discountBps: number;
  discountMaxPaise: number;
  redemptionCapBps: number;
  minOrderPaise: number;
  holdSameIpReferrals: number | null;
  holdSameDeviceReferrals: number | null;
  holdWindowDays: number | null;
  reason: string;
}

/** A typed percentage of 0 to 100 as basis points, else null. */
const shareBps = (raw: string): number | null => {
  const bps = percentToBps(raw);
  return bps !== null && bps <= 10000 ? bps : null;
};

/** A typed count from `min` up, null when the field is empty, undefined when it is neither. */
function wholeOrOff(raw: string, min: number): number | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  return value >= min && Number.isSafeInteger(value) ? value : undefined;
}

/** The form as the payload the route takes, or the message that says what to fix. */
function configPayload(
  version: number,
  paused: boolean,
  form: FormValues,
  reason: string,
): ConfigPayload | string {
  const monthlyBudgetPaise = rupeesToPaise(form.monthlyBudget);
  const referrerRewardPaise = rupeesToPaise(form.referrerReward);
  const discountMaxPaise = rupeesToPaise(form.discountMax);
  const minOrderPaise = rupeesToPaise(form.minOrder);
  if (
    monthlyBudgetPaise === null ||
    referrerRewardPaise === null ||
    discountMaxPaise === null ||
    minOrderPaise === null
  ) {
    return "Enter every amount in rupees, zero or more.";
  }
  const discountBps = shareBps(form.discountBps);
  const redemptionCapBps = shareBps(form.redemptionCapBps);
  if (discountBps === null || redemptionCapBps === null) {
    return "Enter percentages from 0 to 100, with at most two decimals.";
  }
  const holdSameIpReferrals = wholeOrOff(form.holdSameIp, 2);
  const holdSameDeviceReferrals = wholeOrOff(form.holdSameDevice, 2);
  const holdWindowDays = wholeOrOff(form.holdWindow, 1);
  if (
    holdSameIpReferrals === undefined ||
    holdSameDeviceReferrals === undefined
  ) {
    return "A check needs at least 2 friends. Leave it empty to switch it off.";
  }
  if (holdWindowDays === undefined) {
    return "Enter the days as a whole number, or leave it empty.";
  }
  return {
    expectedVersion: version,
    isPaused: paused,
    monthlyBudgetPaise,
    referrerRewardPaise,
    discountBps,
    discountMaxPaise,
    redemptionCapBps,
    minOrderPaise,
    holdSameIpReferrals,
    holdSameDeviceReferrals,
    holdWindowDays,
    reason,
  };
}

type Status = "ACTIVE" | "PAUSED";

/** Changes what a referral pays and its limits, over the version it was opened on. */
function ProgrammeDialog({
  cfg,
  onClose,
}: Readonly<{ cfg: ReferralProgramConfigData; onClose: () => void }>) {
  const door = useDoor([CONFIG_QUERY_KEY]);
  const [paused, setPaused] = useState(cfg.isPaused);
  const [form, setForm] = useState<FormValues>(() => formOf(cfg));
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Change the referral programme"
      description="It counts for new referrals and payments as soon as you save it."
      confirmLabel="Save it"
      requireReason={{ placeholder: "Why the programme is changing" }}
      onConfirm={async ({ reason }) => {
        const payload = configPayload(cfg.version, paused, form, reason ?? "");
        if (typeof payload === "string") throw new Error(payload);
        await door(
          CONFIG_ENDPOINT,
          payload,
          "Referral programme saved",
          "PATCH",
        ).catch((error: unknown) => {
          throw error instanceof OpsDoorError && error.code === "CONFIG_CHANGED"
            ? new Error(
                "Someone else changed the programme while you were editing. Close this and look at it again.",
              )
            : error;
        });
      }}
    >
      <Choice<Status>
        hideLegend
        legend="Is it running?"
        value={paused ? "PAUSED" : "ACTIVE"}
        onChange={(value) => setPaused(value === "PAUSED")}
        options={[
          { value: "ACTIVE", title: "Running" },
          {
            value: "PAUSED",
            title: "Paused",
            detail: "New referrals pay nothing until it runs again.",
          },
        ]}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        {FIELDS.map((field) => (
          <TextField
            key={field.id}
            id={field.id}
            label={field.label}
            inputMode="decimal"
            value={form[field.key]}
            onChange={(value) =>
              setForm((prev) => ({ ...prev, [field.key]: value }))
            }
          />
        ))}
      </div>
      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">
          When a person checks a referral before it pays
        </legend>
        <div className="grid gap-4 sm:grid-cols-3">
          {HOLD_FIELDS.map((field) => (
            <TextField
              key={field.id}
              id={field.id}
              label={field.label}
              inputMode="numeric"
              hint={field.hint}
              value={form[field.key]}
              onChange={(value) =>
                setForm((prev) => ({ ...prev, [field.key]: value }))
              }
            />
          ))}
        </div>
      </fieldset>
    </ConfirmDialog>
  );
}

/** Whether a referral can pay anything now: running, and with a budget. */
function programmeState(cfg: ReferralProgramConfigData): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  if (!cfg.isActive) return { label: "Off", tone: "neutral" };
  if (cfg.isPaused) return { label: "Paused", tone: "warning" };
  return cfg.monthlyBudgetPaise > 0
    ? { label: "Running", tone: "success" }
    : { label: "No budget, so it pays nothing", tone: "warning" };
}

/** What this month spent; the stored figure counts only while its month is this one, in UTC. */
const spentThisMonth = (cfg: ReferralProgramConfigData, now: Date) =>
  cfg.currentPeriod === now.toISOString().slice(0, 7)
    ? cfg.currentMonthSpentPaise
    : 0;

/** When a person checks a referral before it pays, in one line. */
function holdLine(cfg: ReferralProgramConfigData): string {
  const rules = [
    cfg.holdSameIpReferrals !== null &&
      `${cfg.holdSameIpReferrals} friends from one internet connection`,
    cfg.holdSameDeviceReferrals !== null &&
      `${cfg.holdSameDeviceReferrals} friends from one device`,
  ].filter(Boolean);
  if (rules.length === 0) return "Never";
  return `From ${rules.join(", or ")}${
    cfg.holdWindowDays === null
      ? ""
      : `, in ${plural(cfg.holdWindowDays, "day")}`
  }`;
}

function programmeLines(cfg: ReferralProgramConfigData): Line[] {
  return [
    [
      "Spent this month",
      `${rupees(spentThisMonth(cfg, new Date()))} of ${rupees(cfg.monthlyBudgetPaise)}`,
    ],
    ["The person who brings a friend gets", rupees(cfg.referrerRewardPaise)],
    [
      "The friend gets off their first order",
      `${bpsAsPercent(cfg.discountBps)}, up to ${rupees(cfg.discountMaxPaise)}`,
    ],
    ["An order must be at least", rupees(cfg.minOrderPaise)],
    [
      "Credit can pay at most",
      `${bpsAsPercent(cfg.redemptionCapBps)} of an order`,
      "And never more than our fee on it",
    ],
    ["Credit lasts", plural(cfg.creditExpiryDays, "day")],
    [
      "The friend’s first order must come within",
      plural(cfg.qualifyWindowDays, "day"),
    ],
    [
      "One person can earn at most",
      `${rupees(cfg.perReferrerYearlyCapPaise)} a year`,
    ],
    ["A person checks it before it pays", holdLine(cfg)],
    [
      "An expert who joins this way gets",
      `${plural(cfg.expertWaiverSessions, "free session")}, for ${plural(cfg.expertWaiverDays, "day")}`,
    ],
  ];
}

/** What a referral pays and the limits on it; an admin changes it with a reason. */
export function ProgramEconomicsTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("referrals.manage");
  const [changing, setChanging] = useState(false);
  const query = useQuery({
    queryKey: CONFIG_QUERY_KEY,
    queryFn: async () => {
      const res = await fetch(CONFIG_ENDPOINT);
      if (!res.ok) throw new Error("The programme could not be loaded");
      const json: { config: ReferralProgramConfigData | null } =
        await res.json();
      return json.config;
    },
  });
  const cfg = query.data;

  let body = <RowsLoading />;
  if (cfg) body = <Lines items={programmeLines(cfg)} />;
  else if (query.isError)
    body = (
      <ErrorState
        title="The programme could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );
  else if (cfg === null)
    body = (
      <EmptyState
        title="The programme isn’t set up"
        description="Nothing is paid for a referral until it is."
      />
    );

  return (
    <>
      <Panel
        title={
          <span className="flex flex-wrap items-center gap-2">
            The referral programme
            {cfg && <StatusBadge {...programmeState(cfg)} />}
          </span>
        }
        action={
          cfg &&
          canManage && (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() => setChanging(true)}
            >
              Change it
            </Button>
          )
        }
      >
        {body}
      </Panel>
      {changing && cfg && (
        <ProgrammeDialog cfg={cfg} onClose={() => setChanging(false)} />
      )}
    </>
  );
}

"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { bpsAsPercentInput, percentToBps } from "@/lib/backoffice/fee-percent";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import { MIN_AUDIT_REASON_LENGTH, sendReferralAction } from "./referral-shared";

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
  version: number;
}

const FIELDS = [
  { key: "monthlyBudget", id: "cfg-budget", label: "Monthly budget (₹)" },
  { key: "referrerReward", id: "cfg-reward", label: "Referrer reward (₹)" },
  {
    key: "discountBps",
    id: "cfg-discount-bps",
    label: "Referee discount (%)",
  },
  {
    key: "discountMax",
    id: "cfg-discount-max",
    label: "Largest referee discount (₹)",
  },
  {
    key: "redemptionCapBps",
    id: "cfg-redemption-bps",
    label: "Redemption cap (%)",
  },
  { key: "minOrder", id: "cfg-min-order", label: "Smallest order (₹)" },
] as const;

type FieldKey = (typeof FIELDS)[number]["key"];
type FormValues = Record<FieldKey, string>;

const EMPTY_FORM: FormValues = {
  monthlyBudget: "",
  referrerReward: "",
  discountBps: "",
  discountMax: "",
  redemptionCapBps: "",
  minOrder: "",
};

function formOf(cfg: ReferralProgramConfigData): FormValues {
  return {
    monthlyBudget: paiseToRupees(cfg.monthlyBudgetPaise),
    referrerReward: paiseToRupees(cfg.referrerRewardPaise),
    discountBps: bpsAsPercentInput(cfg.discountBps),
    discountMax: paiseToRupees(cfg.discountMaxPaise),
    redemptionCapBps: bpsAsPercentInput(cfg.redemptionCapBps),
    minOrder: paiseToRupees(cfg.minOrderPaise),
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
  reason: string;
}

/** A typed percentage of 0 to 100 as basis points, else null. */
const shareBps = (raw: string): number | null => {
  const bps = percentToBps(raw);
  return bps !== null && bps <= 10000 ? bps : null;
};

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
    return "All rupee amounts must be valid numbers of zero or more.";
  }
  const discountBps = shareBps(form.discountBps);
  const redemptionCapBps = shareBps(form.redemptionCapBps);
  if (discountBps === null || redemptionCapBps === null) {
    return "Percentages must be between 0 and 100, with at most two decimals.";
  }
  if (reason.trim().length < MIN_AUDIT_REASON_LENGTH) {
    return "A reason of at least 5 characters is required.";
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
    reason: reason.trim(),
  };
}

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** This period's spend against the monthly budget, both as the config read returns them. */
function BudgetBadge({ cfg }: Readonly<{ cfg: ReferralProgramConfigData }>) {
  return (
    <StatusBadge
      label={`${rupees(cfg.currentMonthSpentPaise)} of ${rupees(cfg.monthlyBudgetPaise)} cap`}
      tone={
        cfg.currentMonthSpentPaise >= cfg.monthlyBudgetPaise
          ? "warning"
          : "neutral"
      }
    />
  );
}

/** What a referral pays and the limits on it; an admin edits it with a reason. */
export function ProgramEconomicsTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("referrals.manage");
  const queryClient = useQueryClient();

  const configQuery = useQuery({
    queryKey: CONFIG_QUERY_KEY,
    queryFn: async () => {
      const res = await fetch(CONFIG_ENDPOINT);
      if (!res.ok) throw new Error("Failed to load referral program config");
      const json: { config: ReferralProgramConfigData } = await res.json();
      return json.config;
    },
  });
  const cfg = configQuery.data;

  const [paused, setPaused] = useState(false);
  const [form, setForm] = useState<FormValues>(EMPTY_FORM);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!cfg) return;
    setPaused(cfg.isPaused);
    setForm(formOf(cfg));
  }, [cfg]);

  const updateConfigMutation = useMutation({
    mutationFn: (payload: ConfigPayload) =>
      sendReferralAction(
        CONFIG_ENDPOINT,
        "PATCH",
        payload,
        "Failed to update referral config",
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: CONFIG_QUERY_KEY });
      setReason("");
      setError(null);
      setMessage("Programme economics updated.");
    },
    onError: (err: Error) => {
      setMessage(null);
      setError(err.message);
    },
  });

  const handleSave = () => {
    setError(null);
    setMessage(null);
    if (!cfg) return;
    const payload = configPayload(cfg.version, paused, form, reason);
    if (typeof payload === "string") {
      setError(payload);
      return;
    }
    updateConfigMutation.mutate(payload);
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Programme economics</CardTitle>
            <CardDescription>
              What a referral pays, and the monthly cap on what the programme
              spends.
            </CardDescription>
          </div>
          {cfg && (
            <div className="flex flex-wrap items-center gap-2">
              <BudgetBadge cfg={cfg} />
              <StatusBadge
                label={cfg.isPaused ? "Paused" : "Active"}
                tone={cfg.isPaused ? "warning" : "success"}
              />
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {configQuery.isLoading && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading the programme…
          </div>
        )}
        {!configQuery.isLoading && (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="cfg-paused">Programme status</Label>
                <Select
                  disabled={!canManage}
                  value={paused ? "PAUSED" : "ACTIVE"}
                  onValueChange={(v) => setPaused(v === "PAUSED")}
                >
                  <SelectTrigger id="cfg-paused">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ACTIVE">Active</SelectItem>
                    <SelectItem value="PAUSED">Paused</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {FIELDS.map((field) => (
                <div key={field.id} className="space-y-1.5">
                  <Label htmlFor={field.id}>{field.label}</Label>
                  <Input
                    id={field.id}
                    type="number"
                    disabled={!canManage}
                    value={form[field.key]}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        [field.key]: e.target.value,
                      }))
                    }
                  />
                </div>
              ))}

              {canManage && (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="cfg-reason">Reason *</Label>
                  <Input
                    id="cfg-reason"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="Why the programme is changing"
                  />
                </div>
              )}
            </div>

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            {message && (
              <output className="block text-sm text-muted-foreground">
                {message}
              </output>
            )}

            {canManage && (
              <div className="flex justify-end">
                <Button
                  onClick={handleSave}
                  disabled={updateConfigMutation.isPending}
                >
                  {updateConfigMutation.isPending && (
                    <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                  )}
                  Save programme
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

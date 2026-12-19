"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import {
  PLAN_LIMIT_BOUNDS,
  planLimitShape,
} from "@/lib/email/plan-limit-shape";
import {
  limitSourceWords,
  type SendingStopView,
} from "@/lib/email/sending-stop-copy";
import { OperatorTime } from "@/lib/time/operator-time";

export const PLAN_LIMIT_API = "/api/admin/system-jobs/email-plan-limit";

const refusalSchema = z.object({ error: z.string() });

const limitsSchema = z.object(planLimitShape);

/**
 * What the form sends, checked with the route's own shape before it is
 * serialised: only an empty field clears a window, and text is refused here.
 */
export function planLimitRequest(draft: {
  monthly: string;
  daily: string;
  reason: string;
}): { body: string } | { error: string } {
  const limits: { monthlyLimit?: number; dailyLimit?: number } = {};
  const monthly = draft.monthly.replaceAll(",", "").trim();
  const daily = draft.daily.replaceAll(",", "").trim();
  if (monthly !== "") limits.monthlyLimit = Number(monthly);
  if (daily !== "") limits.dailyLimit = Number(daily);
  const parsed = limitsSchema.safeParse(limits);
  if (!parsed.success) {
    return {
      error: `Enter a whole number: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    };
  }
  return {
    body: JSON.stringify({ ...parsed.data, reason: draft.reason.trim() }),
  };
}

const show = (value: number | null) =>
  value === null ? "none" : value.toLocaleString("en-IN");

/**
 * The Resend plan's limits as System health keeps them: Resend's current usage
 * read wins; otherwise the limits set here are in force.
 */
export function EmailPlanLimitForm({
  view,
}: Readonly<{ view: SendingStopView }>) {
  const router = useRouter();
  const plan = (window: "daily" | "monthly") =>
    view.limits.find((l) => l.window === window)?.plan ?? null;
  const [draft, setDraft] = useState({
    monthly: plan("monthly")?.toString() ?? "",
    daily: plan("daily")?.toString() ?? "",
    reason: "",
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const source = limitSourceWords(view, (iso) =>
    new Date(iso).toLocaleDateString("en-IN"),
  );

  const save = async () => {
    const request = planLimitRequest(draft);
    if ("error" in request) {
      setError(request.error);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetchWithReauth(PLAN_LIMIT_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: request.body,
      });
      if (!res.ok) {
        const refusal = refusalSchema.safeParse(
          await res.json().catch(() => null),
        );
        setError(refusal.success ? refusal.data.error : "Not saved.");
        return;
      }
      setDraft((d) => ({ ...d, reason: "" }));
      router.refresh();
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="email-plan-limit"
      className="space-y-3 rounded-md border p-4"
    >
      <h2 id="email-plan-limit" className="text-sm font-medium">
        Email plan limits
      </h2>
      <ul className="text-sm text-muted-foreground">
        {view.limits.map((l) => (
          <li key={l.window}>
            {l.window === "daily" ? "Day" : "Month"}: in force {show(l.inForce)}{" "}
            (Resend {show(l.read)}, set here {show(l.plan)})
          </li>
        ))}
        <li>
          Source: {source ?? "none"}
          {view.limitsFrom === "resend" && view.usageReadAt && (
            <>
              , read <OperatorTime value={view.usageReadAt} />
            </>
          )}
        </li>
      </ul>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="plan-monthly">Emails a month</Label>
          <Input
            id="plan-monthly"
            inputMode="numeric"
            placeholder={`e.g. ${PLAN_LIMIT_BOUNDS.monthly.min * 500}`}
            value={draft.monthly}
            onChange={(e) => setDraft({ ...draft, monthly: e.target.value })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="plan-daily">Emails a day (Free plan only)</Label>
          <Input
            id="plan-daily"
            inputMode="numeric"
            placeholder="none"
            value={draft.daily}
            onChange={(e) => setDraft({ ...draft, daily: e.target.value })}
          />
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor="plan-reason">Reason</Label>
        <Textarea
          id="plan-reason"
          value={draft.reason}
          onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
        />
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button
        type="button"
        disabled={saving || draft.reason.trim() === ""}
        onClick={() => void save()}
      >
        Save plan limits
      </Button>
    </section>
  );
}

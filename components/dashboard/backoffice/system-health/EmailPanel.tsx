"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { Facts } from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { planLimitShape } from "@/lib/email/plan-limit-shape";
import {
  limitSourceWords,
  waitingEmails,
  type SendingStopView,
} from "@/lib/email/sending-stop-copy";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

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
      error:
        `Enter a whole number. ${parsed.error.issues[0]?.message ?? ""}`.trim(),
    };
  }
  return {
    body: JSON.stringify({ ...parsed.data, reason: draft.reason.trim() }),
  };
}

const WINDOW = { monthly: "this month", daily: "today" } as const;
type LimitWindow = SendingStopView["limits"][number]["window"];
const count = (value: number) => value.toLocaleString("en-IN");

/** "1,240 of 50,000 sent this month", for each window whose limit is known. */
const usedText = (
  view: SendingStopView,
  window: LimitWindow,
): string | null => {
  const usage = view.usage.find((u) => u.window === window);
  return usage
    ? `${count(usage.used)} of ${count(usage.limit)} sent ${WINDOW[window]}`
    : null;
};

/** Our Resend plan's limits. What Resend tells us wins; these count while it says nothing. */
function PlanLimitDialog({
  view,
  onClose,
}: Readonly<{ view: SendingStopView; onClose: () => void }>) {
  const router = useRouter();
  const plan = (window: LimitWindow) =>
    view.limits.find((l) => l.window === window)?.plan?.toString() ?? "";
  const [monthly, setMonthly] = useState(() => plan("monthly"));
  const [daily, setDaily] = useState(() => plan("daily"));

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="How many emails our plan allows"
      description="We use these only while Resend doesn’t tell us its own limits. Near a limit, newsletter and optional emails wait so that sign-in and booking emails still go."
      confirmLabel="Save the limits"
      requireReason={{ placeholder: "For example: we moved to a bigger plan" }}
      warning="A limit that is too low stops our emails at once, sign-in emails too."
      onConfirm={async ({ reason }) => {
        const request = planLimitRequest({
          monthly,
          daily,
          reason: reason ?? "",
        });
        if ("error" in request) throw new Error(request.error);
        const res = await fetchWithReauth(PLAN_LIMIT_API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: request.body,
        });
        if (!res.ok) {
          const refusal = refusalSchema.safeParse(
            await res.json().catch(() => null),
          );
          throw new Error(
            refusal.success
              ? refusal.data.error
              : "The limits were not saved. Try again.",
          );
        }
        router.refresh();
      }}
    >
      <Facts
        items={view.limits.map((l) => [
          l.window === "monthly" ? "In a month" : "In a day",
          l.inForce === null ? "No limit known" : `${count(l.inForce)} now`,
          `Resend says ${l.read === null ? "nothing" : count(l.read)}, we set ${l.plan === null ? "nothing" : count(l.plan)}`,
        ])}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="plan-monthly"
          label="Emails in a month"
          inputMode="numeric"
          value={monthly}
          onChange={setMonthly}
          hint="Leave it empty for no limit."
        />
        <TextField
          id="plan-daily"
          label="Emails in a day"
          inputMode="numeric"
          value={daily}
          onChange={setDaily}
          hint="Only Resend’s free plan has one."
        />
      </div>
    </ConfirmDialog>
  );
}

/** How many emails went, against what our plan allows. */
export function EmailPanel({ view }: Readonly<{ view: SendingStopView }>) {
  const [changing, setChanging] = useState(false);
  const source = limitSourceWords(view, (iso) =>
    formatOperatorInstant(iso, "date"),
  );
  const month = usedText(view, "monthly");
  const day = usedText(view, "daily");
  return (
    <Panel title="Email">
      <PanelRows>
        <ListRow
          roomy
          title={month ?? day ?? "We don’t know how many emails went"}
          detail={
            <>
              {month && day && `${day} · `}
              {source ? `Limits ${source}` : "No limit is known"}
              {view.limitsFrom === "resend" && view.usageReadAt && (
                <>
                  , read <OperatorTime value={view.usageReadAt} />
                </>
              )}
              {view.waiting > 0 && ` · ${waitingEmails(view.waiting)}`}
            </>
          }
          actions={
            <Button variant="outline" onClick={() => setChanging(true)}>
              Change limits
            </Button>
          }
        />
      </PanelRows>
      {changing && (
        <PlanLimitDialog view={view} onClose={() => setChanging(false)} />
      )}
    </Panel>
  );
}

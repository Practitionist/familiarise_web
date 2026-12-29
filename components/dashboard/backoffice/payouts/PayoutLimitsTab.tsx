"use client";

import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  plural,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  payoutControlsViewSchema,
  type PayoutControlsView,
} from "@/schemas/payout-controls";

import { PauseExpertDialog } from "./PauseExpertDialog";

const CONTROLS = "/api/admin/payout-controls";
const QUERY_KEY = ["payout-controls"] as const;

type Controls = PayoutControlsView["controls"];
type LimitKey = Exclude<keyof Controls, "payoutsStopped">;

/** The four limits in page order. An empty cap is no cap; the first is never empty. */
const LIMITS: { key: LimitKey; label: string; about: string }[] = [
  {
    key: "autoApproveLimitPaise",
    label: "Goes by itself, up to",
    about: "Anything above waits for you. At ₹0, every payout waits.",
  },
  {
    key: "perPayoutCapPaise",
    label: "Most in one payout",
    about: "The rest goes in a later one.",
  },
  {
    key: "expertDailyCapPaise",
    label: "Most to one expert in a day",
    about: "What is over waits for the next day.",
  },
  {
    key: "platformDailyCapPaise",
    label: "Most to all experts in a day",
    about: "What is over waits for the next day.",
  },
];

const limitText = (paise: number | null) =>
  paise === null ? "No limit" : rupees(paise);

const onTheirWayAnswer = z.object({
  onTheirWay: z.object({ notice: z.string().nullable() }),
});

/** Stops every payout on both rails at once, or starts them again. */
function StopDialog({
  view,
  onClose,
}: Readonly<{ view: PayoutControlsView; onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const { count, totalPaise } = view.onTheirWay;
  if (view.controls.payoutsStopped) {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => !open && onClose()}
        title="Start payouts again?"
        description="What waited goes out with the next payout runs, to experts and organisations, inside the day’s limits. You may be asked to sign in again."
        confirmLabel="Start payouts"
        requireReason={{ label: "Why" }}
        onConfirm={async ({ reason }) => {
          await door(`${CONTROLS}/resume`, { reason }, "Payouts are running");
        }}
      />
    );
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Stop all payouts now?"
      description="Nothing new goes out, to experts or organisations. Nothing is rejected, and it all waits until you start again. They read that payouts are paused."
      confirmLabel="Stop all payouts"
      tone="destructive"
      requireReason={{ label: "Why" }}
      warning={
        count > 0
          ? `${plural(count, "payout")}, ${rupees(totalPaise)} in all, may already be on the way to the bank and can’t be called back.`
          : undefined
      }
      onConfirm={async ({ reason }) => {
        await door(`${CONTROLS}/stop`, { reason }, (data) => {
          const notice =
            onTheirWayAnswer.safeParse(data).data?.onTheirWay.notice;
          const after = notice ? ` ${notice}` : "";
          return `Payouts are stopped.${after}`;
        });
      }}
    >
      <p className="text-[13px] text-muted-foreground">
        We don’t ask you to sign in again for this one, so it’s never slow.
        Starting again does ask.
      </p>
    </ConfirmDialog>
  );
}

type LimitForm = Record<LimitKey, string>;

const formOf = (c: Controls): LimitForm => ({
  autoApproveLimitPaise: paiseToRupees(c.autoApproveLimitPaise),
  perPayoutCapPaise:
    c.perPayoutCapPaise === null ? "" : paiseToRupees(c.perPayoutCapPaise),
  expertDailyCapPaise:
    c.expertDailyCapPaise === null ? "" : paiseToRupees(c.expertDailyCapPaise),
  platformDailyCapPaise:
    c.platformDailyCapPaise === null
      ? ""
      : paiseToRupees(c.platformDailyCapPaise),
});

/** A typed limit in paise: null for an empty cap, undefined for text that is not an amount. */
function limitPaise(key: LimitKey, raw: string): number | null | undefined {
  if (raw.trim() === "")
    return key === "autoApproveLimitPaise" ? undefined : null;
  return rupeesToPaise(raw) ?? undefined;
}

/** Only the limits that differ from the ones loaded, so a stale form never puts another one back. */
function changedLimits(form: LimitForm, now: Controls) {
  const changed: { key: LimitKey; to: number | null }[] = [];
  for (const { key } of LIMITS) {
    const to = limitPaise(key, form[key]);
    if (to !== undefined && to !== now[key]) changed.push({ key, to });
  }
  return changed;
}

function LimitsDialog({
  controls,
  onClose,
}: Readonly<{ controls: Controls; onClose: () => void }>) {
  const id = useId();
  const door = useDoor([QUERY_KEY]);
  const [form, setForm] = useState(() => formOf(controls));
  const changed = changedLimits(form, controls);
  const readable = LIMITS.every(
    ({ key }) => limitPaise(key, form[key]) !== undefined,
  );
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Change the limits"
      description="They apply from the next payout run. Payouts already sent are not touched."
      confirmLabel="Save the limits"
      canConfirm={readable && changed.length > 0}
      requireReason={{ label: "Why" }}
      onConfirm={async ({ reason }) => {
        await door(
          CONTROLS,
          {
            ...Object.fromEntries(changed.map(({ key, to }) => [key, to])),
            reason,
          },
          "Limits saved",
          "PATCH",
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {LIMITS.map(({ key, label, about }) => (
          <TextField
            key={key}
            id={`${id}-${key}`}
            label={`${label} (₹)`}
            inputMode="decimal"
            value={form[key]}
            onChange={(value) => setForm((prev) => ({ ...prev, [key]: value }))}
            hint={
              key === "autoApproveLimitPaise"
                ? about
                : `${about} Empty means no limit.`
            }
            problem={
              limitPaise(key, form[key]) === undefined
                ? "Enter rupees, like 5000 or 5000.50."
                : null
            }
          />
        ))}
      </div>
      {changed.length > 0 && (
        <ul className="space-y-1 text-sm" aria-label="What changes">
          {changed.map(({ key, to }) => (
            <li key={key}>
              {LIMITS.find((limit) => limit.key === key)?.label}: from{" "}
              {limitText(controls[key])} to{" "}
              <span className="font-medium">{limitText(to)}</span>
            </li>
          ))}
        </ul>
      )}
    </ConfirmDialog>
  );
}

type Asking =
  | { what: "stop" }
  | { what: "limits" }
  | { what: "resume"; expert: { profileId: string; name: string } };

/** The brakes on money going out: the stop for everything, the limits, and the experts paused one by one. */
export function PayoutLimitsTab() {
  const { basePath } = useBackofficeCapability();
  const [asking, setAsking] = useState<Asking | null>(null);
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () =>
      readListBody(
        await fetch(CONTROLS),
        payoutControlsViewSchema,
        "The limits could not be loaded",
      ),
    staleTime: 15_000,
  });
  const view = query.data;
  if (!view) {
    return query.isError ? (
      <Panel>
        <ErrorState
          title="The limits could not be loaded"
          onRetry={() => void query.refetch()}
        />
      </Panel>
    ) : (
      <>
        <PanelRowsSkeleton rows={1} />
        <PanelRowsSkeleton rows={4} />
      </>
    );
  }
  const { controls, today, pausedExperts } = view;
  const stopped = controls.payoutsStopped;
  const close = () => setAsking(null);

  return (
    <>
      <Panel title="Stop everything">
        <PanelRows>
          <PanelRow
            title={stopped ? "All payouts are stopped" : "Payouts are running"}
            detail={
              stopped
                ? "Nothing goes out, to experts or organisations, until you start again."
                : "Stopping is instant. Nothing is rejected, and it all waits until you start again."
            }
            status={stopped && <StatusBadge label="Stopped" tone="critical" />}
            actions={
              <Button
                className="min-h-10"
                variant={stopped ? "default" : "destructive"}
                onClick={() => setAsking({ what: "stop" })}
              >
                {stopped ? "Start payouts again" : "Stop all payouts"}
              </Button>
            }
          />
        </PanelRows>
      </Panel>
      <Panel
        title="Limits"
        action={
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => setAsking({ what: "limits" })}
          >
            Change
          </Button>
        }
      >
        <PanelRows>
          {LIMITS.map(({ key, label, about }) => (
            <PanelRow
              key={key}
              title={label}
              detail={
                key === "platformDailyCapPaise"
                  ? `${about} ${rupees(today.sentPaise)} sent today.`
                  : about
              }
              status={
                <span className="text-sm font-semibold tabular-nums">
                  {limitText(controls[key])}
                </span>
              }
            />
          ))}
        </PanelRows>
      </Panel>
      <ListPanel
        title="Experts whose payouts are paused"
        loading={false}
        failed={false}
        onRetry={() => void query.refetch()}
        isEmpty={pausedExperts.length === 0}
        empty={
          <EmptyState
            title="Nobody is paused"
            description="You can pause one expert from any of their payouts."
          />
        }
      >
        {pausedExperts.map((expert) => (
          <ListRow
            roomy
            key={expert.expertProfileId}
            href={`${basePath}/users/${expert.userId}`}
            title={expert.name ?? "Removed user"}
            detail={
              <>
                Since <OperatorTime value={expert.pausedAt} kind="date" />
                {expert.pausedBy && `, by ${expert.pausedBy}`}
                {expert.reason && `: ${expert.reason}`}
              </>
            }
            actions={
              <Button
                variant="outline"
                onClick={() =>
                  setAsking({
                    what: "resume",
                    expert: {
                      profileId: expert.expertProfileId,
                      name: expert.name ?? "this expert",
                    },
                  })
                }
              >
                Start again
              </Button>
            }
          />
        ))}
      </ListPanel>
      {asking?.what === "stop" && <StopDialog view={view} onClose={close} />}
      {asking?.what === "limits" && (
        <LimitsDialog controls={controls} onClose={close} />
      )}
      {asking?.what === "resume" && (
        <PauseExpertDialog
          expert={asking.expert}
          pause={false}
          invalidate={[QUERY_KEY]}
          onClose={close}
        />
      )}
    </>
  );
}

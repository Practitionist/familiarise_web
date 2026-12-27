"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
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
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  bpsAsPercent,
  bpsAsPercentInput,
  percentToBps,
} from "@/lib/backoffice/fee-percent";
import { FEE_SCHEDULE_APPROVE_WORD } from "@/lib/backoffice/fee-schedule-approval";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  feeSchedulePageSchema,
  type FeeSchedule,
} from "@/lib/backoffice/people-list-schemas";
import { formatPerson } from "@/lib/backoffice/person";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  formatOperatorInstant,
  fromOperatorWallTime,
} from "@/lib/time/operator-zone";
import type { z } from "zod";

const PAGE_SIZE = 20;
const QUERY_KEY = "admin-fee-schedules";
const MAX_PROPOSED_BPS = 5000;
const PERCENT_PROBLEM = "Enter 0 to 50, with at most two decimals.";

type FeeSchedulePage = z.infer<typeof feeSchedulePageSchema>;
type FeeExample = NonNullable<FeeSchedulePage["example"]>;

/** A fee typed as a percentage, in basis points: 0 to 50%, at most two decimals, else null. */
export function parseFeePercent(raw: string): number | null {
  const bps = percentToBps(raw);
  return bps !== null && bps <= MAX_PROPOSED_BPS ? bps : null;
}

/** A maker with no user row is the seed or a job, never a removed person. */
export function makerOrSystem<
  P extends { name: string | null; email: string | null },
>(person: P): P {
  return person.name || person.email ? person : { ...person, name: "System" };
}

async function fetchSchedules(page: number) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(PAGE_SIZE),
  });
  const res = await fetch(`/api/admin/fee-schedules?${params}`);
  return readListBody(
    res,
    feeSchedulePageSchema,
    "The fees could not be loaded.",
  );
}

const ratesLine = (rates: { marketplaceBps: number; ownLinkBps: number }) =>
  `${bpsAsPercent(rates.marketplaceBps)} on a normal booking, ${bpsAsPercent(rates.ownLinkBps)} through an expert’s own link`;

/** One session priced at the fees in force, as the fee-schedules read returned it. */
function WorkedExample({ example }: Readonly<{ example: FeeExample }>) {
  const gst = rupees(example.gstPaise);
  const sameFee =
    example.ownLink.platformFeePaise === example.marketplace.platformFeePaise;
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>
        On a {rupees(example.sessionPaise)} session we keep{" "}
        {rupees(example.marketplace.platformFeePaise)}, GST is {gst}, and the
        expert gets {rupees(example.marketplace.expertReceivesPaise)}.
      </p>
      {!sameFee && (
        <p>
          Booked through the expert’s own link, we keep{" "}
          {rupees(example.ownLink.platformFeePaise)}, GST is {gst}, and the
          expert gets {rupees(example.ownLink.expertReceivesPaise)}.
        </p>
      )}
    </div>
  );
}

type FeeRates = FeeSchedulePage["active"];

/** Proposes new fees; nothing changes until they are approved. Its fields start at the fees in force. */
function ProposeDialog({
  active,
  onClose,
}: Readonly<{ active: FeeRates; onClose: () => void }>) {
  const door = useDoor([[QUERY_KEY]]);
  const [marketplace, setMarketplace] = useState(() =>
    bpsAsPercentInput(active.marketplaceBps),
  );
  const [ownLink, setOwnLink] = useState(() =>
    bpsAsPercentInput(active.ownLinkBps),
  );
  const [from, setFrom] = useState("");
  const marketplaceBps = parseFeePercent(marketplace);
  const ownLinkBps = parseFeePercent(ownLink);
  // The operator types India time, like every other back-office time.
  const effective = fromOperatorWallTime(from);
  const ownLinkAbove =
    marketplaceBps !== null &&
    ownLinkBps !== null &&
    ownLinkBps > marketplaceBps;
  const ready =
    marketplaceBps !== null &&
    ownLinkBps !== null &&
    !ownLinkAbove &&
    effective !== null;

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Propose new fees"
      description="Nothing changes until an admin approves them."
      confirmLabel="Propose them"
      canConfirm={ready}
      requireReason={{ placeholder: "Why the fees are changing" }}
      onConfirm={async ({ reason }) => {
        await door(
          "/api/admin/fee-schedules",
          {
            marketplaceBps,
            ownLinkBps,
            effectiveFrom: effective?.toISOString(),
            reason,
          },
          "New fees proposed. They wait for approval",
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="fee-mkt-pct"
          label="Fee on a normal booking (%)"
          inputMode="decimal"
          value={marketplace}
          onChange={setMarketplace}
          hint={`${bpsAsPercent(active.marketplaceBps)} now`}
          problem={marketplaceBps === null ? PERCENT_PROBLEM : null}
        />
        <TextField
          id="fee-own-pct"
          label="Fee through an expert’s own link (%)"
          inputMode="decimal"
          value={ownLink}
          onChange={setOwnLink}
          hint={`${bpsAsPercent(active.ownLinkBps)} now`}
          problem={
            ownLinkBps === null
              ? PERCENT_PROBLEM
              : ownLinkAbove
                ? "It can’t be more than the fee on a normal booking."
                : null
          }
        />
      </div>
      <TextField
        id="fee-effective-from"
        label="From when (India time)"
        type="datetime-local"
        value={from}
        onChange={setFrom}
        hint="Orders placed before then keep today’s fees."
      />
    </ConfirmDialog>
  );
}

/** Approving puts the fees in force from their time, for every order after it. */
function ApproveDialog({
  schedule,
  active,
  onClose,
}: Readonly<{
  schedule: FeeSchedule;
  active: FeeRates;
  onClose: () => void;
}>) {
  const door = useDoor([[QUERY_KEY]]);
  const from = formatOperatorInstant(schedule.effectiveFrom);
  const change = (now: number, next: number) =>
    now === next
      ? `${bpsAsPercent(next)}, as now`
      : `${bpsAsPercent(next)}, ${bpsAsPercent(now)} now`;
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Put these fees in force?"
      confirmLabel="Approve these fees"
      requireReason={{ label: "Why you are approving" }}
      requireTyped={FEE_SCHEDULE_APPROVE_WORD}
      // Checkout stamps the rate in force on each order; a schedule counts only once approved.
      warning={`Orders placed from ${from}, or from your approval if that time has passed, are charged these fees. Earlier orders keep the fees they were quoted. You can’t take this back: only another approved change replaces it.`}
      onConfirm={async ({ reason, typed }) => {
        await door(
          `/api/admin/fee-schedules/${schedule.id}/approve`,
          { reason, confirm: typed },
          "Fees approved",
        );
      }}
    >
      <Facts
        items={[
          [
            "Fee on a normal booking",
            change(active.marketplaceBps, schedule.marketplaceBps),
          ],
          [
            "Through an expert’s own link",
            change(active.ownLinkBps, schedule.ownLinkBps),
          ],
          ["From", from],
          ["Proposed by", formatPerson(makerOrSystem(schedule.maker)).primary],
          schedule.reason !== null && ["Their reason", schedule.reason],
        ]}
      />
    </ConfirmDialog>
  );
}

/** Who proposed and approved one set of fees, and why. */
function ScheduleFacts({ schedule }: Readonly<{ schedule: FeeSchedule }>) {
  return (
    <>
      <span className="block">
        From <OperatorTime value={schedule.effectiveFrom} /> · proposed by{" "}
        {formatPerson(makerOrSystem(schedule.maker)).primary}
        {schedule.checker &&
          `, approved by ${formatPerson(schedule.checker).primary}`}
      </span>
      {schedule.reason && <span className="block">“{schedule.reason}”</span>}
    </>
  );
}

/**
 * What we keep from a session: the fees in force with one session priced at
 * them, every change to them, and for an admin the propose and approve steps.
 */
export function FeeScheduleTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("payments.manage");
  const [page, setPage] = useState(1);
  const [proposing, setProposing] = useState(false);
  const [approving, setApproving] = useState<FeeSchedule | null>(null);

  const list = useQuery({
    queryKey: [QUERY_KEY, page],
    queryFn: () => fetchSchedules(page),
    placeholderData: keepPreviousData,
  });
  const active = list.data?.active;
  const schedules = list.data?.schedules ?? [];

  return (
    <>
      {list.data && active && (
        <Panel
          title="Our fee now"
          action={
            canManage && (
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() => setProposing(true)}
              >
                Propose new fees
              </Button>
            )
          }
        >
          <div className="space-y-2 p-4 sm:p-5">
            <p className="text-lg font-semibold">{ratesLine(active)}</p>
            {list.data.example && <WorkedExample example={list.data.example} />}
          </div>
        </Panel>
      )}
      <ListPanel
        title="Every change"
        loading={list.isLoading}
        failed={list.isError && !list.data}
        onRetry={() => void list.refetch()}
        errorTitle="The fees could not be loaded"
        isEmpty={schedules.length === 0}
        empty={
          <EmptyState
            title="No change proposed yet"
            description="Today’s fees stay until someone proposes new ones."
          />
        }
        stale={list.isPlaceholderData}
        pagination={{
          page: list.data?.page ?? page,
          pageSize: list.data?.limit ?? PAGE_SIZE,
          total: list.data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {schedules.map((schedule) => (
          <ListRow
            roomy
            key={schedule.id}
            title={ratesLine(schedule)}
            detail={<ScheduleFacts schedule={schedule} />}
            meta={
              <StatusBadge
                label={
                  schedule.approvedAt ? "Approved" : "Waiting for approval"
                }
                tone={schedule.approvedAt ? "success" : "warning"}
              />
            }
            actions={
              canManage &&
              !schedule.approvedAt && (
                <Button
                  variant="outline"
                  onClick={() => setApproving(schedule)}
                >
                  Approve
                </Button>
              )
            }
          />
        ))}
      </ListPanel>
      {proposing && active && (
        <ProposeDialog active={active} onClose={() => setProposing(false)} />
      )}
      {approving && active && (
        <ApproveDialog
          schedule={approving}
          active={active}
          onClose={() => setApproving(null)}
        />
      )}
    </>
  );
}

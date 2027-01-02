"use client";

import { PayoutStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import {
  Facts,
  Figures,
  rupees,
  RowActions,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import {
  RecordPicker,
  type PickedRecord,
} from "@/components/dashboard/backoffice/RecordPicker";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useListParams, type ListParams } from "@/hooks/useListParams";
import {
  orgPayoutListPageSchema,
  readListBody,
  type OrgPayoutListItem,
  type PersonRef,
} from "@/lib/backoffice/money-list-schemas";
import { payoutPlace, platformReviewLine } from "@/lib/backoffice/payout-words";
import { formatPerson } from "@/lib/backoffice/person";
import { payoutApprovalWarning } from "@/lib/dashboard/hold-copy";
import { ORG_PAYOUT_PLATFORM_APPROVAL_RULE } from "@/lib/payments/payouts/payout-requirements";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";

import { SettlePayoutDialog } from "./SettlePayoutDialog";

export const ORG_PAYOUTS_ENDPOINT = "/api/admin/org-payouts";
const QUERY_KEY = ["money-org-payouts"] as const;
const PAGE_SIZE = 20;
const ALL = "all";
/** The payouts the organisation approved and only an admin here can let go. */
const FOR_US = "us";
/** `org` is the picked organisation's id. */
const FILTER_KEYS = ["status", "org"] as const;
type OrgPayoutParams = ListParams<(typeof FILTER_KEYS)[number]>;

const STATUS_OPTIONS = [
  { value: FOR_US, label: "Waiting for you" },
  { value: "PENDING", label: "Waiting for anyone" },
  { value: "APPROVED", label: "Approved, not sent" },
  { value: "PROCESSING", label: "Being sent" },
  { value: "COMPLETED", label: "Paid" },
  { value: "FAILED", label: "Failed" },
  { value: "REVERSED", label: "Came back" },
  { value: "CANCELLED", label: "Cancelled" },
  { value: ALL, label: "All payouts" },
];

const statusParam = z.nativeEnum(PayoutStatus).nullable().catch(null);

/** The status the URL names: none is the default view, `all` every status. */
function statusOf(
  raw: string | null,
): PayoutStatus | typeof ALL | typeof FOR_US {
  if (raw === ALL) return ALL;
  return statusParam.parse(raw) ?? FOR_US;
}

/** The list endpoint's filters for what the URL holds. */
function orgPayoutRequest(list: OrgPayoutParams): URLSearchParams {
  const status = statusOf(list.filters.status);
  const params = new URLSearchParams();
  if (status === FOR_US) params.set("waitingFor", "us");
  else if (status !== ALL) params.set("status", status);
  if (list.filters.org) params.set("orgId", list.filters.org);
  return params;
}

async function fetchOrgPayouts(params: URLSearchParams) {
  const res = await fetch(`${ORG_PAYOUTS_ENDPOINT}?${params}`);
  return readListBody(
    res,
    orgPayoutListPageSchema,
    "Failed to load organisation payouts",
  );
}

function pageRequest(filterQuery: string, page: number): URLSearchParams {
  const params = new URLSearchParams(filterQuery);
  params.set("limit", String(PAGE_SIZE));
  params.set("offset", String((page - 1) * PAGE_SIZE));
  return params;
}

/** What the picker shows for the organisation the list is filtered to, as the list's own answer names it. */
function pickedOrganisation(
  filtered: boolean,
  organization: { name: string } | null | undefined,
): PickedRecord | null {
  if (!filtered) return null;
  if (organization === undefined) return { title: "Loading…" };
  return { title: organization?.name ?? "No organisation found" };
}

const who = (person: PersonRef) => formatPerson(person).primary;

/** The days a payout covers. */
const period = (r: OrgPayoutListItem) =>
  `${formatOperatorInstant(r.periodStart, "date")} to ${formatOperatorInstant(r.periodEnd, "date")}`;

/** Who made it and who said yes, in one line. */
function peopleLine(r: OrgPayoutListItem): string {
  return [
    r.createdByUser ? `made by ${who(r.createdByUser)}` : "made by the system",
    r.orgApprovedByUser &&
      `approved by ${who(r.orgApprovedByUser)} for the organisation`,
    r.approvedByUser &&
      r.approvedByUser.id !== r.orgApprovedByUser?.id &&
      `approved by ${who(r.approvedByUser)} for us`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const needsUs = (r: OrgPayoutListItem) =>
  r.status === "PENDING" && r.platformApprovalRequiredAt !== null;

type Action = "approve" | "hold" | "release";
type Acting = { row: OrgPayoutListItem; action: Action };

function actionsFor(r: OrgPayoutListItem): Action[] {
  if (r.platformHeldAt) return ["release"];
  const actions: Action[] = [];
  if (r.status === "PENDING" || r.status === "APPROVED") actions.push("hold");
  if (needsUs(r)) actions.push("approve");
  return actions;
}

const ACTION_LABEL: Record<Action, string> = {
  approve: "Approve",
  hold: "Hold",
  release: "Let it go",
};

/** Our yes on an organisation's payout: who has said yes already, why ours is needed, and what it does. */
function ApproveDialog({
  row,
  livePayoutsEnabled,
  onClose,
}: Readonly<{
  row: OrgPayoutListItem;
  livePayoutsEnabled: boolean;
  onClose: () => void;
}>) {
  const door = useDoor([QUERY_KEY]);
  const { name } = row.organization;
  const amount = rupees(row.amountPaise);
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={`Approve ${amount} to ${name}?`}
      description="This one needs two people: one from the organisation and one of us."
      confirmLabel={`Approve ${amount}`}
      requireReason={{ label: "Why" }}
      requireTyped={typedWordFor(TYPED_CONFIRM_WORDS.approve, row.amountPaise)}
      warning={payoutApprovalWarning(livePayoutsEnabled, amount, name)}
      onConfirm={async ({ reason, typed }) => {
        await door(
          `${ORG_PAYOUTS_ENDPOINT}/${row.id}/approve`,
          { reason, ...(typed ? { confirm: typed } : {}) },
          "Payout approved",
        );
      }}
    >
      <div className="rounded-lg border border-border">
        <PanelRows>
          <PanelRow
            title={
              row.orgApprovedByUser
                ? `${who(row.orgApprovedByUser)}, for ${name}`
                : `Someone at ${name}`
            }
            detail={<OperatorTime value={row.platformApprovalRequiredAt} />}
            status={<StatusBadge label="Approved" tone="success" />}
          />
          <PanelRow
            title="You, for Familiarise"
            detail="You can’t if you approved it for them, or made it as one of their members."
            status={<StatusBadge label="Waiting" tone="warning" />}
          />
        </PanelRows>
      </div>
      <Facts
        items={[
          ["Covers", period(row)],
          ["Why it needs us", platformReviewLine(row.platformReview)],
          [
            "Can it be undone?",
            "Not once it’s sent. Before that you can hold it",
          ],
        ]}
      />
    </ConfirmDialog>
  );
}

/** Stops one payout before it is sent, or lets it go again. */
function HoldDialog({
  row,
  hold,
  onClose,
}: Readonly<{ row: OrgPayoutListItem; hold: boolean; onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const amount = rupees(row.amountPaise);
  const { name } = row.organization;
  const releaseNote =
    row.status === "APPROVED"
      ? "It is approved, so the next payout run can send it."
      : "It can be sent once it is approved.";
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={
        hold
          ? `Hold ${amount} to ${name}?`
          : `Let ${amount} to ${name} go again?`
      }
      description={
        hold
          ? "No payout run sends it until someone here lets it go. Nothing is rejected."
          : releaseNote
      }
      confirmLabel={hold ? "Hold it" : "Let it go"}
      requireReason={{ label: "Why" }}
      onConfirm={async ({ reason }) => {
        await door(
          `${ORG_PAYOUTS_ENDPOINT}/${row.id}/${hold ? "hold" : "release"}`,
          { reason },
          hold ? "Payout held" : "Payout let go",
        );
      }}
    />
  );
}

/** Organisation payouts that may have been sent and that only a person can settle. */
function StuckOrgPayouts() {
  const [settling, setSettling] = useState<OrgPayoutListItem | null>(null);
  const stuck = useQuery({
    queryKey: [...QUERY_KEY, "stuck"],
    queryFn: () =>
      fetchOrgPayouts(
        new URLSearchParams({ needsReconciliation: "1", limit: "50" }),
      ),
    staleTime: 30_000,
  });
  if (stuck.isError && !stuck.data)
    return (
      <Panel title="No clear answer from the bank">
        <ErrorState
          title="These payouts could not be loaded"
          onRetry={() => void stuck.refetch()}
        />
      </Panel>
    );
  const rows = stuck.data?.payouts ?? [];
  if (rows.length === 0 && !settling) return null;
  return (
    <Panel
      title="No clear answer from the bank"
      count={stuck.data?.pagination.total}
    >
      <PanelRows>
        {rows.map((row) => (
          <ListRow
            roomy
            key={row.id}
            title={`${row.organization.name}, ${rupees(row.amountPaise)}`}
            detail={
              <>
                Started <OperatorTime value={row.sendStartedAt} />, and nobody
                can say yet if it was paid. Look in Razorpay before it is sent
                again
              </>
            }
            actions={
              <Button variant="outline" onClick={() => setSettling(row)}>
                Sort it out
              </Button>
            }
          />
        ))}
      </PanelRows>
      {settling && (
        <SettlePayoutDialog
          rail="organisation"
          payout={{
            id: settling.id,
            payee: settling.organization.name,
            amountPaise: settling.amountPaise,
            startedAt: settling.sendStartedAt,
          }}
          invalidate={[QUERY_KEY]}
          onClose={() => setSettling(null)}
        />
      )}
    </Panel>
  );
}

/** What is true now of money meant for an account the organisation has since replaced. */
function earlierAccountLine(row: OrgPayoutListItem): string {
  const before = "the bank account they had before.";
  if (row.status === "COMPLETED") {
    return row.gatewayUtr
      ? `It went to ${before} It counts as paid: give them the bank reference, and never pay it again.`
      : `It went to ${before} It counts as paid: never pay it again. No bank reference has reached us yet.`;
  }
  if (row.status === "PROCESSING") {
    return `It goes to ${before} If it lands there, it counts as paid; if the bank sends it back, it joins their next payout, to their current account.`;
  }
  return row.moneyWaiting
    ? `It was for ${before} The money joins their next payout, to their current account.`
    : `It was for ${before} The money has moved on since.`;
}

/** Whose move the payout is waiting on, else where its money is. */
function rowBadge(row: OrgPayoutListItem) {
  if (needsUs(row))
    return { label: "Waiting for you", tone: "warning" as const };
  if (row.status === "PENDING")
    return { label: "Waiting for them", tone: "caution" as const };
  return payoutPlace(row);
}

function OrgPayoutRow({
  row,
  onAct,
}: Readonly<{
  row: OrgPayoutListItem;
  onAct: (acting: Acting) => void;
}>) {
  const actions = actionsFor(row);
  return (
    <ListRow
      roomy
      title={row.organization.name}
      detail={
        <>
          <span className="block">
            {period(row)} · {peopleLine(row)}
          </span>
          {needsUs(row) && (
            <span className="block text-foreground">
              {platformReviewLine(row.platformReview)}
            </span>
          )}
          {row.failureReason && (
            <span className="block">{row.failureReason}</span>
          )}
          {row.status === "COMPLETED" && row.gatewayUtr && (
            <span className="block">Bank reference {row.gatewayUtr}</span>
          )}
          {row.earlierAccount && (
            <span className="block text-foreground">
              {earlierAccountLine(row)}
            </span>
          )}
        </>
      }
      meta={
        <Figures amount={rupees(row.amountPaise)} wide>
          {row.platformHeldAt && (
            <StatusBadge label="Held by us" tone="critical" />
          )}
          <StatusBadge {...rowBadge(row)} />
        </Figures>
      }
      actions={
        <RowActions width="lg">
          {actions.map((action) => (
            <Button
              key={action}
              variant={action === "approve" ? "default" : "outline"}
              onClick={() => onAct({ row, action })}
            >
              {ACTION_LABEL[action]}
            </Button>
          ))}
        </RowActions>
      }
    />
  );
}

/** Payouts to organisations: our yes on those that need it, and a hold on any not yet sent. */
export function OrgPayoutsTab({
  livePayoutsEnabled,
}: Readonly<{ livePayoutsEnabled: boolean }>) {
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const [acting, setActing] = useState<Acting | null>(null);
  const status = statusOf(list.filters.status);
  const orgFiltered = Boolean(list.filters.org);
  const filterQuery = orgPayoutRequest(list).toString();
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [...QUERY_KEY, filterQuery, list.page],
    queryFn: () => fetchOrgPayouts(pageRequest(filterQuery, list.page)),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const filtered = status !== FOR_US || orgFiltered;
  const rows = data?.payouts ?? [];
  const close = () => setActing(null);

  return (
    <>
      <StuckOrgPayouts />
      <div>
        <ListPanel
          title={
            STATUS_OPTIONS.find((option) => option.value === status)?.label
          }
          filters={
            <FilterBar
              selects={[
                {
                  key: "status",
                  label: "Status",
                  value: status,
                  options: STATUS_OPTIONS,
                  onChange: (value) =>
                    list.setFilter("status", value === FOR_US ? null : value),
                },
              ]}
              canClear={filtered}
              onClear={list.clear}
            >
              <RecordPicker
                kind="organization"
                label="Organisation"
                placeholder="Organisation name"
                picked={pickedOrganisation(
                  orgFiltered,
                  isPlaceholderData ? undefined : data?.organization,
                )}
                onPick={(record) => list.setFilter("org", record.id)}
                onClear={() => list.setFilter("org", null)}
              />
            </FilterBar>
          }
          loading={isPending && !data}
          failed={isError && !data}
          onRetry={() => void refetch()}
          errorTitle="Organisation payouts could not be loaded"
          stale={isPlaceholderData}
          isEmpty={rows.length === 0}
          empty={
            filtered ? (
              <NoResults onClear={list.clear} />
            ) : (
              <EmptyState
                title="Nothing waits for you"
                description="An organisation’s payout shows here once they have approved it and it needs us too."
              />
            )
          }
          pagination={{
            page: list.page,
            pageSize: PAGE_SIZE,
            total: data?.pagination.total ?? 0,
            onPageChange: list.setPage,
          }}
        >
          {rows.map((row) => (
            <OrgPayoutRow key={row.id} row={row} onAct={setActing} />
          ))}
        </ListPanel>
        <p className="mt-3 px-1 text-[13px] text-muted-foreground">
          A payout {ORG_PAYOUT_PLATFORM_APPROVAL_RULE}, needs us after the
          organisation approves it. Amounts are after tax.
        </p>
      </div>
      {acting?.action === "approve" && (
        <ApproveDialog
          row={acting.row}
          livePayoutsEnabled={livePayoutsEnabled}
          onClose={close}
        />
      )}
      {(acting?.action === "hold" || acting?.action === "release") && (
        <HoldDialog
          row={acting.row}
          hold={acting.action === "hold"}
          onClose={close}
        />
      )}
    </>
  );
}

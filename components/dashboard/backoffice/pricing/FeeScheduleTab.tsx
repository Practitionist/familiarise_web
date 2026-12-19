"use client";

import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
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
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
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
import { OperatorTime } from "@/lib/time/operator-time";
import {
  formatOperatorInstant,
  fromOperatorWallTime,
} from "@/lib/time/operator-zone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";
import type { z } from "zod";

const PAGE_SIZE = 20;
const QUERY_KEY = "admin-fee-schedules";
const MAX_PROPOSED_BPS = 5000;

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
    "Platform fee schedules could not load.",
  );
}

const ratesLine = (rates: { marketplaceBps: number; ownLinkBps: number }) =>
  `${bpsAsPercent(rates.marketplaceBps)} marketplace, ${bpsAsPercent(rates.ownLinkBps)} own link`;

/** The table's columns. */
function feeColumns(): ResponsiveColumn<FeeSchedule>[] {
  return [
    {
      key: "rates",
      header: "Fees",
      primary: true,
      cell: (s) => (
        <span className="font-medium tabular-nums">{ratesLine(s)}</span>
      ),
    },
    {
      key: "effectiveFrom",
      header: "Effective from",
      cell: (s) => <OperatorTime value={s.effectiveFrom} />,
    },
    {
      key: "maker",
      header: "Proposed by",
      cell: (s) => <PersonCell person={makerOrSystem(s.maker)} />,
    },
    {
      key: "checker",
      header: "Approved by",
      cell: (s) =>
        s.checker ? <PersonCell person={s.checker} /> : "Not approved yet",
    },
    {
      key: "status",
      header: "Status",
      cell: (s) => (
        <StatusBadge
          label={s.approvedAt ? "Approved" : "Waiting for approval"}
          tone={s.approvedAt ? "success" : "warning"}
        />
      ),
    },
  ];
}

/** Row actions built outside render, so the table never remounts them. */
function approveAction(onApprove: (schedule: FeeSchedule) => void) {
  return function ApproveAction(s: FeeSchedule) {
    if (s.approvedAt) return null;
    return (
      <Button size="sm" variant="outline" onClick={() => onApprove(s)}>
        <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Approve
      </Button>
    );
  };
}

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** One session priced at the fees in force, as the fee-schedules read returned it. */
function WorkedExample({ example }: Readonly<{ example: FeeExample }>) {
  const gst = rupees(example.gstPaise);
  const sameFee =
    example.ownLink.platformFeePaise === example.marketplace.platformFeePaise;
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>
        On a {rupees(example.sessionPaise)} session: platform fee{" "}
        {rupees(example.marketplace.platformFeePaise)}, GST {gst}, the expert
        receives {rupees(example.marketplace.expertReceivesPaise)}.
      </p>
      {!sameFee && (
        <p>
          Booked through the expert&apos;s own link: platform fee{" "}
          {rupees(example.ownLink.platformFeePaise)}, GST {gst}, the expert
          receives {rupees(example.ownLink.expertReceivesPaise)}.
        </p>
      )}
    </div>
  );
}

interface ProposeForm {
  /** Null until the operator types: the field then shows the fee in force. */
  marketplace: string | null;
  ownLink: string | null;
  effectiveFrom: string;
  reason: string;
}

type FeeRates = FeeSchedulePage["active"];

/** What a fee field holds: what was typed, else the fee in force, else nothing while it loads. */
const feeField = (typed: string | null, inForceBps: number | undefined) =>
  typed ?? (inForceBps === undefined ? "" : bpsAsPercentInput(inForceBps));

/** The form as the body the route takes (fees in basis points), or the message that says what to fix. */
function proposeBody(
  form: ProposeForm,
  active: FeeRates | undefined,
): Record<string, unknown> | string {
  const marketplaceBps = parseFeePercent(
    feeField(form.marketplace, active?.marketplaceBps),
  );
  if (marketplaceBps === null) {
    return "The marketplace fee is a percentage from 0 to 50 with at most two decimal places.";
  }
  const ownLinkBps = parseFeePercent(
    feeField(form.ownLink, active?.ownLinkBps),
  );
  if (ownLinkBps === null) {
    return "The own-link fee is a percentage from 0 to 50 with at most two decimal places.";
  }
  // The operator types India time, like every other back-office time.
  const effective = fromOperatorWallTime(form.effectiveFrom);
  if (!effective) return "Pick the date and time (IST) the fees take effect.";
  const reason = form.reason.trim();
  if (reason.length < 5)
    return "A reason of at least 5 characters is required.";
  return {
    marketplaceBps,
    ownLinkBps,
    effectiveFrom: effective.toISOString(),
    reason,
  };
}

const INITIAL_FORM: ProposeForm = {
  marketplace: null,
  ownLink: null,
  effectiveFrom: "",
  reason: "",
};

/** The propose form; its fee fields start at the fees in force. */
function ProposeSchedule({
  active,
}: Readonly<{ active: FeeRates | undefined }>) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<ProposeForm>(INITIAL_FORM);
  const [error, setError] = useState<string | null>(null);
  const set = (key: keyof ProposeForm) => (value: string) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const propose = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      callOpsDoor("/api/admin/fee-schedules", body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [QUERY_KEY] });
      setForm((prev) => ({ ...prev, effectiveFrom: "", reason: "" }));
      setError(null);
    },
    onError: (err: Error) => setError(err.message),
  });

  const handlePropose = () => {
    setError(null);
    const body = proposeBody(form, active);
    if (typeof body === "string") {
      setError(body);
      return;
    }
    propose.mutate(body);
  };

  return (
    <div className="space-y-4 rounded-lg border bg-muted/20 p-4">
      <h4 className="text-sm font-semibold">Propose a schedule</h4>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1.5">
          <Label htmlFor="fee-mkt-pct">Marketplace fee (%)</Label>
          <Input
            id="fee-mkt-pct"
            inputMode="decimal"
            value={feeField(form.marketplace, active?.marketplaceBps)}
            onChange={(e) => set("marketplace")(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="fee-own-pct">Own-link fee (%)</Label>
          <Input
            id="fee-own-pct"
            inputMode="decimal"
            value={feeField(form.ownLink, active?.ownLinkBps)}
            onChange={(e) => set("ownLink")(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="fee-effective-from">Effective from (IST) *</Label>
          <Input
            id="fee-effective-from"
            type="datetime-local"
            value={form.effectiveFrom}
            onChange={(e) => set("effectiveFrom")(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="fee-propose-reason">Reason *</Label>
          <Input
            id="fee-propose-reason"
            value={form.reason}
            onChange={(e) => set("reason")(e.target.value)}
            placeholder="Why the fees are changing"
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button size="sm" onClick={handlePropose} disabled={propose.isPending}>
          {propose.isPending && (
            <Loader2 className="mr-1 h-4 w-4 animate-spin" />
          )}
          Propose schedule
        </Button>
      </div>
    </div>
  );
}

/** Columns built once, so the table never remounts them. */
const FEE_COLUMNS = feeColumns();

/**
 * The platform fee schedules: the fees in force with one session priced at
 * them, the history, and for an admin the propose and approve actions.
 */
export function FeeScheduleTab() {
  const { can } = useBackofficeCapability();
  const canManage = can("payments.manage");
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [approveTarget, setApproveTarget] = useState<FeeSchedule | null>(null);
  const rowActions = useMemo(() => approveAction(setApproveTarget), []);

  const list = useQuery({
    queryKey: [QUERY_KEY, page],
    queryFn: () => fetchSchedules(page),
    placeholderData: keepPreviousData,
  });
  const active = list.data?.active;
  const example = list.data?.example;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Fees in force now: {active ? ratesLine(active) : "—"}
          </CardTitle>
          <CardDescription>
            A proposed schedule takes effect from its date once an admin
            approves it.
          </CardDescription>
          {example && <WorkedExample example={example} />}
        </CardHeader>
        <CardContent className="space-y-6">
          {canManage && <ProposeSchedule active={active} />}

          <ResponsiveTable<FeeSchedule>
            columns={FEE_COLUMNS}
            rows={list.data?.schedules ?? []}
            getRowId={(s) => s.id}
            isLoading={list.isLoading}
            error={list.isError && !list.data ? list.error : undefined}
            onRetry={() => void list.refetch()}
            rowActions={canManage ? rowActions : undefined}
            empty={
              <EmptyState
                title="No schedule proposed yet"
                description="The default fees apply."
              />
            }
          />
          <TablePagination
            page={list.data?.page ?? page}
            pageSize={list.data?.limit ?? PAGE_SIZE}
            total={list.data?.total ?? 0}
            onPageChange={setPage}
          />
        </CardContent>
      </Card>

      {approveTarget && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setApproveTarget(null)}
          title="Approve this fee schedule?"
          description={`${ratesLine(approveTarget)}, from ${formatOperatorInstant(approveTarget.effectiveFrom)}.`}
          confirmLabel="Approve schedule"
          requireReason={{ label: "Why you are approving" }}
          requireTyped={FEE_SCHEDULE_APPROVE_WORD}
          // Checkout stamps the rate in force on each order; a schedule counts only once approved.
          warning={`Orders placed from ${formatOperatorInstant(approveTarget.effectiveFrom)}, or from your approval if that time has passed, are charged these fees. Earlier orders keep the fees they were quoted. Only another approved schedule changes them.`}
          onConfirm={async ({ reason }) => {
            await callOpsDoor(
              `/api/admin/fee-schedules/${approveTarget.id}/approve`,
              { reason, confirm: FEE_SCHEDULE_APPROVE_WORD },
            );
            await queryClient.invalidateQueries({ queryKey: [QUERY_KEY] });
            setApproveTarget(null);
          }}
        />
      )}
    </>
  );
}

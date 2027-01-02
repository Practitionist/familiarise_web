"use client";

/** One payout: how its amount came about, the bookings in it, and approving or cancelling it. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import {
  fetchOrgDetails,
  orgDetailsQueryKey,
} from "@/lib/api/organizations/org-details";
import { longDay, rupees } from "@/lib/dashboard/org-commerce/days";
import { PRACTICE_PAYOUT_WORDS } from "@/lib/dashboard/payout-failure-words";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import { counted } from "../../billing/billing-words";
import { useOrgRole, useRequireOrgAccess } from "../../useOrgRole";
import { EarningRows, useEarnings } from "../OrgEarningsPanel";
import {
  fetchPayout,
  leftWithFamiliarise,
  payoutsKey,
  refreshPayouts,
  sendPayoutChange,
  type OnePayout,
} from "../payout-api";
import {
  payoutState,
  periodWords,
  WHAT_WE_CHECK,
  whyWeCheck,
} from "../payout-words";

const and = (names: string[]) =>
  names.length < 2
    ? (names[0] ?? "Another owner or finance")
    : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;

const Amount = ({
  paise,
  minus,
}: Readonly<{ paise: number; minus?: true }>) => (
  <span className="text-sm font-semibold tabular-nums">
    {minus && "−"}
    {rupees(paise)}
  </span>
);

function HowItAddsUp({ payout }: Readonly<{ payout: OnePayout }>) {
  const { refundsPaise, clawbackRecoveredPaise } = payout;
  const tds = payout.tdsAmountPaise ?? 0;
  const neverArrived = ["CANCELLED", "FAILED", "REVERSED"].includes(
    payout.status,
  );
  const bank = payout.earlierAccount
    ? "The bank account you had before"
    : payout.bank && `${payout.bank.name}, ending ${payout.bank.last4}`;
  const reference = payout.utr && `bank reference ${payout.utr}`;
  return (
    <Panel title={`How we got to ${rupees(payout.amountPaise)}`}>
      <PanelRows>
        <PanelRow
          title={
            payout.bookings > 0
              ? `Your share of ${counted(payout.bookings, "booking")}`
              : "Your share of its bookings"
          }
          status={<Amount paise={payout.netPayoutPaise + refundsPaise} />}
        />
        {refundsPaise > 0 && (
          <PanelRow
            title="Refunds"
            detail="Your share of what learners got back"
            status={<Amount paise={refundsPaise} minus />}
          />
        )}
        {tds > 0 && (
          <PanelRow
            title="Tax deducted (TDS)"
            detail="We pay it to the government for you"
            status={<Amount paise={tds} minus />}
          />
        )}
        {clawbackRecoveredPaise > 0 && (
          <PanelRow
            title="What you owed us"
            detail="A refund of a booking you’d already been paid for, or a bank’s dispute fee"
            status={<Amount paise={clawbackRecoveredPaise} minus />}
          />
        )}
        <PanelRow
          title={neverArrived ? "Would have reached your bank" : "To your bank"}
          detail={
            bank && !neverArrived
              ? [bank, reference].filter(Boolean).join(" · ")
              : undefined
          }
          status={<Amount paise={payout.amountPaise} />}
        />
      </PanelRows>
    </Panel>
  );
}

/** A later payout is promised only while the money still waits for one. */
function whereItsMoneyIs(payout: OnePayout): string {
  if (!payout.moneyWaiting) return "Its bookings have moved on since.";
  const to = payout.earlierAccount ? ", to your current account" : "";
  return `The money is safe. Its bookings are Ready again, and join the next payout${to}.`;
}

const ifItIsNotThere = (utr: string | null) =>
  utr
    ? "If you can’t see it there, give that bank the reference on this page."
    : "Its bank reference hasn’t reached us yet; if you can’t see the money there, contact support.";

/** What the reader should know about where this payout stands. */
function Standing({
  payout,
  live,
  cancels,
}: Readonly<{
  payout: OnePayout;
  live: boolean;
  /** The viewer is offered "Cancel it". */
  cancels: boolean;
}>) {
  const { status } = payout;
  const unsent = status === "PENDING" || status === "APPROVED";
  if (unsent && payout.platformHeldAt) {
    return (
      <Note>
        <strong className="font-semibold">We’re checking this payout.</strong>{" "}
        Nothing is sent until we’ve finished.
      </Note>
    );
  }
  if (payout.accountChanged && unsent) {
    let next = "Its bookings go back to Ready, and join the next payout.";
    if (status === "PENDING") {
      next = cancels
        ? "Cancel it and prepare another."
        : "It has to be cancelled and prepared again.";
    }
    return (
      <Note tone="error">
        <strong className="font-semibold">
          The bank account changed after this was prepared.
        </strong>{" "}
        It can’t be sent to the new one. {next}
      </Note>
    );
  }
  if (status === "PENDING" && payout.platformApprovalRequiredAt) {
    return (
      <Note tone="plain">
        <strong className="font-semibold">Approved here.</strong>{" "}
        {WHAT_WE_CHECK} It’s sent once we have.
      </Note>
    );
  }
  if (payout.needsFamiliarise) {
    return (
      <Note tone="plain">
        Once it’s approved here, we check it too before it’s sent, because{" "}
        {whyWeCheck(payout.needsFamiliarise)}.
      </Note>
    );
  }
  if (status === "APPROVED" || (status === "PROCESSING" && !live)) {
    return (
      <Note tone="plain">
        {live
          ? "It goes to your bank with the next payouts we send."
          : "We aren’t sending bank transfers at the moment. This one is kept for you, and goes out as soon as we are."}
      </Note>
    );
  }
  if (payout.failedBecause === "practice") {
    return <Note tone="plain">{PRACTICE_PAYOUT_WORDS}</Note>;
  }
  if (status === "FAILED" || status === "REVERSED") {
    const because = {
      "account-changed": "The bank account was changed after it was prepared.",
      account: "We couldn’t pay into your bank account.",
      other: "The bank transfer didn’t go through.",
    }[payout.failedBecause ?? "other"];
    return (
      <Note tone="error">
        <strong className="font-semibold">
          {status === "REVERSED" ? "The bank sent this payout back." : because}
        </strong>{" "}
        {payout.earlierAccount &&
          "It was for the bank account you had before. "}
        {whereItsMoneyIs(payout)}
      </Note>
    );
  }
  if (
    payout.earlierAccount &&
    (status === "PROCESSING" || status === "COMPLETED")
  ) {
    return (
      <Note tone="plain">
        <strong className="font-semibold">
          You changed your bank account after this was made for the one before.
        </strong>{" "}
        {status === "COMPLETED"
          ? `It counts as paid. ${ifItIsNotThere(payout.utr)}`
          : "If it lands there, it counts as paid. If the bank sends it back, it joins the next payout, to your current account."}
      </Note>
    );
  }
  if (status === "CANCELLED") {
    return (
      <Note tone="plain">Nothing was sent. {whereItsMoneyIs(payout)}</Note>
    );
  }
  return null;
}

type Open = "approve" | "cancel" | "someone-else" | null;

function Decide({
  orgId,
  slug,
  payout,
  live,
  open,
  retryBookings,
  onClose,
}: Readonly<{
  orgId: string;
  slug: string;
  payout: OnePayout;
  live: boolean;
  open: Open;
  /** Set while the bookings in it can't be shown: tries them again. */
  retryBookings: (() => void) | null;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const amount = rupees(payout.amountPaise);
  const change = async (body: object, done: (answer: unknown) => string) => {
    try {
      const answer = await sendPayoutChange(
        orgId,
        `payouts/${payout.id}`,
        "PATCH",
        body,
      );
      toast({ title: done(answer) });
    } finally {
      // A refusal can mean it moved while this was open, so look again either way.
      await refreshPayouts(queryClient, orgId);
    }
  };
  const typed = payout.approval?.how === "type-address";
  const goesTo = payout.bank
    ? `It goes to ${payout.bank.name}, ending ${payout.bank.last4}. `
    : "";
  const after = [
    payout.needsFamiliarise &&
      `We check it too before it’s sent, because ${whyWeCheck(payout.needsFamiliarise)}.`,
    !live && "It’s kept for you until we’re sending bank transfers.",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <ConfirmDialog
        open={open === "approve"}
        onOpenChange={(next) => !next && onClose()}
        title={`Approve ${amount}?`}
        description={
          typed
            ? `You prepared this payout, and nobody else here can approve it. ${goesTo}${after} Type ${slug} to confirm. The activity log will say you approved your own.`
            : `${payout.preparedBy?.name ?? "Familiarise"} prepared this payout. ${goesTo}${after}`.trim()
        }
        confirmLabel="Approve"
        requireTyped={typed ? slug : undefined}
        confirmFor={payout.id}
        onConfirm={({ typed: word }) =>
          change(
            {
              status: "APPROVED",
              ...(word !== undefined && { confirmSelfApproval: word }),
            },
            // Another approval can land while this is open, so the answer decides.
            (answer) =>
              leftWithFamiliarise(answer)
                ? "Approved. We’re checking it now"
                : "Approved",
          )
        }
      >
        {retryBookings && (
          <Note
            tone="error"
            action={
              <Button
                type="button"
                variant="outline"
                className="min-h-10 bg-background"
                onClick={retryBookings}
              >
                Try again
              </Button>
            }
          >
            We couldn’t load the bookings in this payout, so you haven’t been
            able to check them.
          </Note>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={open === "cancel"}
        onOpenChange={(next) => !next && onClose()}
        title="Cancel this payout?"
        description={
          payout.bookings === 1
            ? "Nothing is sent. Its booking goes back to Ready, and joins the next payout."
            : `Nothing is sent. Its ${payout.bookings} bookings go back to Ready, and join the next payout.`
        }
        confirmLabel="Cancel payout"
        cancelLabel="Keep it"
        tone="destructive"
        onConfirm={() =>
          change({ status: "CANCELLED" }, () => "Payout cancelled")
        }
      />
      <Dialog
        open={open === "someone-else"}
        onOpenChange={(next) => !next && onClose()}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader className="text-left">
            <DialogTitle>Someone else has to approve this</DialogTitle>
            <DialogDescription>
              You prepared this payout, so a second person checks it.{" "}
              {payout.approval?.how === "someone-else" &&
                and(payout.approval.names)}{" "}
              can approve it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" className="min-h-10" onClick={onClose}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function PayoutPage({
  orgId,
  payoutId,
  livePayoutsEnabled: live,
}: Readonly<{
  orgId: string;
  payoutId: string;
  livePayoutsEnabled: boolean;
}>) {
  const { orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "payouts.read",
    canHost: true,
  });
  const [open, setOpen] = useState<Open>(null);
  const page = useQuery({
    queryKey: [...payoutsKey(orgId), "one", payoutId],
    queryFn: () => fetchPayout(orgId, payoutId),
    enabled: allowed,
  });
  const org = useQuery({
    queryKey: orgDetailsQueryKey(orgId),
    queryFn: () => fetchOrgDetails(orgId),
    staleTime: 60_000,
  }).data?.organization;
  const payout = page.data;
  const { earnings: bookings } = useEarnings(
    orgId,
    payoutId,
    (payout?.bookings ?? 0) > 0,
  );
  const title = payout && `Payout for ${periodWords(payout)}`;
  useSetBreadcrumbLabel(title ?? null);

  if (!allowed) return null;

  const back = {
    href: `/dashboard/organization/${orgId}/payouts`,
    label: "Payouts",
  };
  if (!payout || !org) {
    return (
      <>
        <DashboardHeader title="Payout" back={back} />
        <DashboardContent>
          {page.isError ? (
            <ErrorState
              title="We couldn’t load this payout"
              description={refusalText(page.error)}
              onRetry={() => void page.refetch()}
            />
          ) : (
            <TableSkeleton />
          )}
        </DashboardContent>
      </>
    );
  }

  const { approval } = payout;
  const cancels = orgActive && payout.canCancel;
  // One prepared for an account that has since changed can only be refused.
  const approves = orgActive && approval !== null && !payout.accountChanged;
  return (
    <>
      <DashboardHeader
        title={title ?? "Payout"}
        back={back}
        meta={
          <>
            <StatusBadge {...payoutState(payout, live)} size="sm" />
            <span>
              Prepared by{" "}
              {payout.preparedBy?.you
                ? "you"
                : (payout.preparedBy?.name ?? "Familiarise")}{" "}
              on {longDay(payout.createdAt)}
            </span>
            {payout.approvedBy && <span>Approved by {payout.approvedBy}</span>}
            {payout.status === "COMPLETED" && payout.processedAt && (
              <span>Paid {longDay(payout.processedAt)}</span>
            )}
          </>
        }
        actions={
          (approves || cancels) && (
            <>
              {cancels && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  onClick={() => setOpen("cancel")}
                >
                  Cancel it
                </Button>
              )}
              {approves && (
                <Button
                  className="min-h-10"
                  onClick={() =>
                    setOpen(
                      approval.how === "someone-else"
                        ? "someone-else"
                        : "approve",
                    )
                  }
                >
                  Approve {rupees(payout.amountPaise)}
                </Button>
              )}
            </>
          )
        }
      />
      <DashboardContent>
        <Standing payout={payout} live={live} cancels={cancels} />
        <HowItAddsUp payout={payout} />
        {payout.bookings > 0 && (
          <EarningRows
            orgId={orgId}
            payoutId={payout.id}
            title="Bookings in it"
          />
        )}
      </DashboardContent>
      <Decide
        orgId={orgId}
        slug={org.slug}
        payout={payout}
        live={live}
        open={open}
        retryBookings={
          bookings.isError && !bookings.data
            ? () => void bookings.refetch()
            : null
        }
        onClose={() => setOpen(null)}
      />
    </>
  );
}

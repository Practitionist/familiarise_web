"use client";

import { useEffect, useMemo, useState } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";

import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { TablePagination } from "@/components/dashboard/TablePagination";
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
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { countLabel } from "@/lib/ui/count-label";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

import { ReferralPerson } from "./ReferralsListCard";
import {
  MIN_AUDIT_REASON_LENGTH,
  fetchReferralList,
  sendReferralAction,
} from "./referral-shared";

interface Party {
  id: string;
  name: string | null;
  email: string | null;
}

export interface HeldReferralItem {
  id: string;
  heldAt: string | null;
  heldReason: string | null;
  signedUpAt: string;
  qualifiedAt: string | null;
  referredUser: Party;
  referralCode: { code: string; user: Party };
  qualifyingPayment: {
    id: string;
    amountPaise: number;
    capturedAt: string | null;
  } | null;
}

const HOLD_REASON_LABEL: Record<string, string> = {
  SAME_IP: "Same network as other referrals",
  SAME_DEVICE: "Same network and browser as other referrals",
};

const QUERY_KEY = "admin-held-referrals";
const PAGE_SIZE = 25;

/** The page to show once the page count is known: never past the last page, never below 1. */
export function clampPage(page: number, totalPages: number): number {
  return Math.max(1, Math.min(page, totalPages));
}

function partyLabel(p: Party): string {
  return p.email || p.name || p.id;
}

function fetchHeld(page: number) {
  return fetchReferralList<HeldReferralItem>(
    "/api/admin/referrals/held",
    new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) }),
    "Failed to load held referrals",
  );
}

const COLUMNS: ResponsiveColumn<HeldReferralItem>[] = [
  {
    key: "referee",
    header: "Referred friend",
    primary: true,
    cell: (r) => <ReferralPerson person={r.referredUser} />,
  },
  {
    key: "referrer",
    header: "Referrer",
    cell: (r) => (
      <div className="min-w-0">
        <ReferralPerson person={r.referralCode.user} />
        <p className="truncate font-mono text-xs text-muted-foreground">
          {r.referralCode.code}
        </p>
      </div>
    ),
  },
  {
    key: "reason",
    header: "Why held",
    cell: (r) =>
      HOLD_REASON_LABEL[r.heldReason ?? ""] ?? r.heldReason ?? "Unknown",
  },
  {
    key: "payment",
    header: "Qualifying payment",
    cell: (r) =>
      r.qualifyingPayment
        ? formatCurrencyAmount(r.qualifyingPayment.amountPaise, "INR")
        : "—",
  },
  {
    key: "heldAt",
    header: "Held on",
    cell: (r) => <OperatorTime value={r.heldAt} kind="date" />,
  },
];

type Decision = "RELEASE" | "VOID";
type Target = { referral: HeldReferralItem; decision: Decision };

/** Row actions built outside render, so the table never remounts them. */
function heldActions(onDecide: (target: Target) => void) {
  return function HeldActions(r: HeldReferralItem) {
    return (
      <div className="flex items-center justify-end gap-1">
        <Button
          size="sm"
          variant="outline"
          onClick={() => onDecide({ referral: r, decision: "RELEASE" })}
        >
          <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Release
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onDecide({ referral: r, decision: "VOID" })}
        >
          <XCircle className="mr-1 h-3.5 w-3.5" /> Void
        </Button>
      </div>
    );
  };
}

function DecisionDialog({
  referral,
  decision,
  onClose,
}: Readonly<{
  referral: HeldReferralItem;
  decision: Decision;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const release = decision === "RELEASE";

  const mutation = useMutation({
    mutationFn: (auditReason: string) =>
      sendReferralAction(
        `/api/admin/referrals/held/${referral.id}`,
        "POST",
        { decision, reason: auditReason },
        "Failed to decide referral",
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [QUERY_KEY] });
      onClose();
    },
    onError: (err: Error) => setError(err.message),
  });

  const handleConfirm = () => {
    setError(null);
    const trimmed = reason.trim();
    if (trimmed.length < MIN_AUDIT_REASON_LENGTH) {
      setError("Reason must be at least 5 characters.");
      return;
    }
    mutation.mutate(trimmed);
  };

  return (
    <ResponsiveModal open onOpenChange={(v) => !v && onClose()}>
      <ResponsiveModalContent className="sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>
            {release ? "Release referral" : "Void referral"}
          </ResponsiveModalTitle>
        </ResponsiveModalHeader>
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {release
              ? "The referral goes back to waiting and pays out as usual."
              : "The referral is voided and the referrer's pending credit with it."}{" "}
            Friend:{" "}
            <strong className="text-foreground">
              {partyLabel(referral.referredUser)}
            </strong>
            .
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="held-decision-reason">Reason *</Label>
            <Input
              id="held-decision-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Checked: same household, genuine friend"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <ResponsiveModalFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={release ? "default" : "destructive"}
            onClick={handleConfirm}
            disabled={mutation.isPending}
          >
            {mutation.isPending && (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            )}
            {release ? "Release" : "Void"}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

/** Referrals held for review, oldest first; an admin releases or voids each with a reason. */
export function HeldReferralsPanel() {
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<Target | null>(null);
  const rowActions = useMemo(() => heldActions(setTarget), []);

  const query = useQuery({
    queryKey: [QUERY_KEY, { page }],
    queryFn: () => fetchHeld(page),
    placeholderData: keepPreviousData,
  });
  const total = query.data?.total ?? 0;

  // Deciding the last row of the last page shrinks the page count under the current page.
  useEffect(() => {
    if (!query.data) return;
    const clamped = clampPage(page, query.data.totalPages);
    if (clamped !== page) setPage(clamped);
  }, [page, query.data]);

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {countLabel(
              { loading: query.isLoading, failed: query.isError },
              total,
              () => `${total} held for review`,
              "Held referrals couldn't be loaded",
            )}
          </CardTitle>
          <CardDescription>
            A held referral pays nothing until it is released or voided.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ResponsiveTable<HeldReferralItem>
            columns={COLUMNS}
            rows={query.data?.data ?? []}
            getRowId={(r) => r.id}
            rowActions={rowActions}
            isLoading={query.isLoading}
            error={query.isError && !query.data ? query.error : undefined}
            onRetry={() => void query.refetch()}
            empty={<AllCaughtUp />}
          />
          {total > 0 && (
            <TablePagination
              page={page}
              pageSize={PAGE_SIZE}
              total={total}
              onPageChange={setPage}
            />
          )}
        </CardContent>
      </Card>
      {target && (
        <DecisionDialog
          referral={target.referral}
          decision={target.decision}
          onClose={() => setTarget(null)}
        />
      )}
    </>
  );
}

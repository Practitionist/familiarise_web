"use client";

import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
  rupees,
  When,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { Button } from "@/components/ui/button";
import { formatPerson } from "@/lib/backoffice/person";

import { fetchReferralList } from "./referral-shared";

interface Party {
  id: string;
  name: string | null;
  email: string | null;
}

interface HeldReferralItem {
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
  SAME_IP: "Same internet connection as other referrals",
  SAME_DEVICE: "Same internet connection and browser as other referrals",
};

const QUERY_KEY = "admin-held-referrals";
const PAGE_SIZE = 25;

/** The page to show once the page count is known: never past the last page, never below 1. */
export function clampPage(page: number, totalPages: number): number {
  return Math.max(1, Math.min(page, totalPages));
}

const heldBecause = ({ heldReason }: HeldReferralItem) =>
  HOLD_REASON_LABEL[heldReason ?? ""] ?? heldReason ?? "Reason not recorded";

function fetchHeld(page: number) {
  return fetchReferralList<HeldReferralItem>(
    "/api/admin/referrals/held",
    new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) }),
    "Held referrals could not be loaded",
  );
}

type Decision = "RELEASE" | "VOID";
type Target = { referral: HeldReferralItem; decision: Decision };

/** Lets a held referral count, or ends it for good. */
function DecisionDialog({
  target: { referral, decision },
  onClose,
}: Readonly<{ target: Target; onClose: () => void }>) {
  const door = useDoor([[QUERY_KEY]]);
  const release = decision === "RELEASE";
  const friend = formatPerson(referral.referredUser).primary;
  const referrer = formatPerson(referral.referralCode.user).primary;
  return (
    <ConfirmDialog
      open
      wide
      tone={release ? "default" : "destructive"}
      onOpenChange={(open) => !open && onClose()}
      title={release ? "Let this referral count?" : "Refuse this referral?"}
      confirmLabel={release ? "Let it count" : "Refuse it"}
      requireReason={{
        placeholder: release
          ? "For example: same family, a real friend"
          : "For example: both accounts are the same person",
      }}
      warning={
        release
          ? undefined
          : `${referrer} never gets the reward for it. This can’t be undone.`
      }
      onConfirm={async ({ reason }) => {
        await door(
          `/api/admin/referrals/held/${referral.id}`,
          { decision, reason },
          release ? "The referral counts again" : "The referral is refused",
        );
      }}
    >
      <Facts
        items={[
          ["New person", friend, referral.referredUser.email],
          ["Brought by", referrer, referral.referralCode.user.email],
          ["Why it was held", heldBecause(referral)],
          [
            "What happens",
            release
              ? "It goes back in line, and pays the reward once it meets the usual rules"
              : "Nothing is paid for it",
          ],
        ]}
      />
    </ConfirmDialog>
  );
}

/** Referrals held for a look, oldest first; an admin lets each count or refuses it. */
export function HeldReferralsPanel() {
  const { basePath } = useBackofficeCapability();
  const [page, setPage] = useState(1);
  const [target, setTarget] = useState<Target | null>(null);

  const query = useQuery({
    queryKey: [QUERY_KEY, { page }],
    queryFn: () => fetchHeld(page),
    placeholderData: keepPreviousData,
  });
  const held = query.data?.data ?? [];

  // Deciding the last row of the last page shrinks the page count under the current page.
  useEffect(() => {
    if (!query.data) return;
    const clamped = clampPage(page, query.data.totalPages);
    if (clamped !== page) setPage(clamped);
  }, [page, query.data]);

  return (
    <>
      <ListPanel
        title="Held back"
        loading={query.isLoading}
        failed={query.isError && !query.data}
        onRetry={() => void query.refetch()}
        errorTitle="Held referrals could not be loaded"
        isEmpty={held.length === 0}
        empty={<AllCaughtUp />}
        stale={query.isPlaceholderData}
        pagination={{
          page,
          pageSize: PAGE_SIZE,
          total: query.data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {held.map((referral) => {
          const payment = referral.qualifyingPayment;
          return (
            <ListRow
              roomy
              key={referral.id}
              lead={<When at={referral.heldAt} />}
              title={`${formatPerson(referral.referredUser).primary}, brought by ${formatPerson(referral.referralCode.user).primary}`}
              detail={
                <>
                  <span className="block">
                    {heldBecause(referral)} · code {referral.referralCode.code}
                  </span>
                  {payment && (
                    <Link
                      href={`${basePath}/payments/${payment.id}`}
                      className="underline underline-offset-4"
                    >
                      Paid {rupees(payment.amountPaise)}
                    </Link>
                  )}
                </>
              }
              actions={
                <>
                  <Button
                    variant="outline"
                    onClick={() => setTarget({ referral, decision: "RELEASE" })}
                  >
                    Let it count
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => setTarget({ referral, decision: "VOID" })}
                  >
                    Refuse
                  </Button>
                </>
              }
            />
          );
        })}
      </ListPanel>
      {target && (
        <DecisionDialog target={target} onClose={() => setTarget(null)} />
      )}
    </>
  );
}

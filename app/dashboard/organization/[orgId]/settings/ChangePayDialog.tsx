"use client";

/**
 * Changing how the organisation pays. What is still open is listed with a link to
 * each, and the change waits for all of it; the server decides again on save.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { Choice } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { orgDetailsQueryKey } from "@/lib/api/organizations/org-details";
import {
  getJson,
  orgApi,
  RefusalError,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import {
  describeFundingBlocker,
  FundingBlockerSchema,
  type FundingBlocker,
  type FundingBlockerCode,
} from "@/lib/enterprise/funding-blockers";
import { PAY_BY, WHAT_IT_MEANS } from "../billing/billing-words";
import { FormProblem } from "./parts";
import { settingsKey } from "./settings-api";

const source = z.enum(["PERSONAL", "WALLET", "INVOICE", "LICENSE"]);
type Source = z.output<typeof source>;
const optionsSchema = z.object({
  fundingSource: source,
  options: z.array(
    z.object({ to: source, blockers: z.array(FundingBlockerSchema) }),
  ),
});

const fundingKey = (orgId: string) => ["org-funding-options", orgId] as const;

/** The page where each open item is settled. */
const WHERE: Record<FundingBlockerCode, { path: string; link: string }> = {
  WALLET_BALANCE_NOT_EMPTY: { path: "billing?tab=wallet", link: "Wallet" },
  WALLET_TOP_UP_PENDING: { path: "billing?tab=top-ups", link: "Payments" },
  WALLET_TOP_UP_DISPUTED: { path: "billing?tab=disputes", link: "Disputes" },
  WALLET_SHORTFALL_OPEN: { path: "billing?tab=wallet", link: "Wallet" },
  WALLET_OVERAGE_UNSETTLED: { path: "programs", link: "Programs" },
  WALLET_REFUND_PENDING: { path: "billing?tab=wallet", link: "Wallet" },
  WALLET_SESSIONS_AHEAD: { path: "appointments", link: "Appointments" },
  WALLET_FROZEN: { path: "billing?tab=wallet", link: "Wallet" },
  INVOICE_UNPAID: { path: "billing?tab=invoices", link: "Invoices" },
  INVOICE_DRAFT: { path: "billing?tab=invoices", link: "Invoices" },
  CHARGES_NOT_INVOICED: { path: "billing?tab=usage", link: "See them" },
  EXTRA_SESSIONS_OPEN: { path: "programs", link: "Programs" },
  LICENCE_IN_FORCE: { path: "contracts", link: "Contracts" },
  LICENCE_PERIOD_NOT_INVOICED: { path: "billing?tab=licence", link: "Licence" },
  CONTRACT_OPEN: { path: "contracts", link: "Contracts" },
};

/** What Familiarise has to do, where the organisation can't. */
const NEEDS_US: ReadonlySet<FundingBlockerCode> = new Set([
  "WALLET_BALANCE_NOT_EMPTY",
  "WALLET_FROZEN",
  "INVOICE_DRAFT",
  "CHARGES_NOT_INVOICED",
  "LICENCE_PERIOD_NOT_INVOICED",
]);

function OpenItems({
  orgId,
  blockers,
}: Readonly<{ orgId: string; blockers: FundingBlocker[] }>) {
  return (
    <section
      aria-label="Still open"
      className="max-h-72 overflow-y-auto rounded-lg border border-border"
    >
      <ul className="divide-y divide-border">
        {blockers.map((b) => {
          const { title, detail } = describeFundingBlocker(b);
          const { path, link } = WHERE[b.code];
          return (
            <li key={b.code} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{title}</p>
                <p className="text-[13px] leading-5 text-muted-foreground">
                  {detail}
                </p>
              </div>
              <Button asChild variant="outline" className="min-h-10">
                <Link
                  href={`/dashboard/organization/${orgId}/${path}`}
                  aria-label={`${link}: ${title}`}
                >
                  {link}
                </Link>
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ChangePayDialog({
  orgId,
  onAskUs,
  onClose,
}: Readonly<{
  orgId: string;
  /** Opens a question to Familiarise in place of this dialog. */
  onAskUs: (about: "invoice" | "licence" | "blocked") => void;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [chosen, setChosen] = useState<Source | null>(null);
  const read = useQuery({
    queryKey: fundingKey(orgId),
    queryFn: () =>
      getJson(orgApi(orgId, "billing-account/funding-source"), optionsSchema),
    // The answer is only as good as the moment it was asked.
    staleTime: 0,
    gcTime: 0,
  });
  const now = read.data?.fundingSource;
  const options = read.data?.options ?? [];
  const to = chosen ?? options[0]?.to ?? null;
  const change = useMutation({
    mutationFn: (next: Source) =>
      sendJson(orgApi(orgId, "billing-account"), "PATCH", {
        fundingSource: next,
        currentFundingSource: now,
      }),
    onSuccess: async (_answer, next) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: settingsKey(orgId) }),
        queryClient.invalidateQueries({ queryKey: orgDetailsQueryKey(orgId) }),
        queryClient.invalidateQueries({ queryKey: ["org-billing", orgId] }),
        queryClient.invalidateQueries({ queryKey: ["org-contracts", orgId] }),
      ]);
      toast({
        title: `You now pay by ${PAY_BY[next].toLowerCase()}`,
        description: "It’s in the activity log.",
      });
      onClose();
    },
  });
  const refused =
    change.error instanceof RefusalError ? change.error.blockers : [];
  const blockers =
    refused.length > 0
      ? refused
      : (options.find((o) => o.to === to)?.blockers ?? []);
  const blocked = blockers.length > 0;

  let body: React.ReactNode;
  if (read.isError) {
    body = (
      <div className="space-y-3">
        <FormProblem text="We couldn’t check what is still open. Nothing has changed." />
        <Button
          type="button"
          variant="outline"
          className="min-h-10"
          onClick={() => void read.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  } else if (!to || !now) {
    body = (
      <output aria-busy="true" className="block space-y-3">
        <span className="sr-only">Checking what is still open…</span>
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </output>
    );
  } else {
    body = (
      <>
        <Choice
          legend={`You pay by ${PAY_BY[now].toLowerCase()} now. Pay by`}
          value={to}
          onChange={(next) => {
            change.reset();
            setChosen(next);
          }}
          options={options.map((o) => ({
            value: o.to,
            title: PAY_BY[o.to],
            detail: WHAT_IT_MEANS[o.to],
          }))}
        />
        {blocked && (
          <>
            <p className="text-sm">
              <strong className="font-semibold">Not yet.</strong> Settle{" "}
              {blockers.length === 1 ? "this" : "these"} first, so nothing you
              owe, or are owed, gets lost.
            </p>
            <OpenItems orgId={orgId} blockers={blockers} />
          </>
        )}
        {!blocked && change.isError && (
          <FormProblem text={refusalText(change.error)} />
        )}
        <p className="text-[13px] leading-5 text-muted-foreground">
          {blockers.some((b) => NEEDS_US.has(b.code)) && (
            <>
              Need our help with this?{" "}
              <button
                type="button"
                className="min-h-6 font-medium text-foreground underline underline-offset-4"
                onClick={() => onAskUs("blocked")}
              >
                Ask us
              </button>
              .{" "}
            </>
          )}
          {now !== "INVOICE" && (
            <span className="block">
              Monthly invoice is set up by us.{" "}
              <button
                type="button"
                className="min-h-6 font-medium text-foreground underline underline-offset-4"
                onClick={() => onAskUs("invoice")}
              >
                Ask us for monthly invoices
              </button>
              .
            </span>
          )}
          {now !== "LICENSE" && (
            <span className="block">
              A licence is set up by us.{" "}
              <button
                type="button"
                className="min-h-6 font-medium text-foreground underline underline-offset-4"
                onClick={() => onAskUs("licence")}
              >
                Ask us about a licence
              </button>
              .
            </span>
          )}
        </p>
      </>
    );
  }

  return (
    <ResponsiveModal
      open
      onOpenChange={(open) => !open && !change.isPending && onClose()}
    >
      <ResponsiveModalContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (to && !blocked && !change.isPending) change.mutate(to);
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>Change how you pay</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              It applies to bookings from now on.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          {body}
          <ResponsiveModalFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              disabled={change.isPending}
              onClick={onClose}
            >
              {blocked ? "Close" : "Cancel"}
            </Button>
            {!blocked && (
              <Button
                type="submit"
                className="min-h-10"
                disabled={!to || change.isPending}
              >
                {change.isPending ? "Changing…" : "Change it"}
              </Button>
            )}
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

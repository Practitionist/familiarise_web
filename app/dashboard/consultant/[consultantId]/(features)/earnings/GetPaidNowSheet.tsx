"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { useToast } from "@/hooks/use-toast";
import { PAYOUT_ZONE } from "@/lib/dashboard/earnings-state";
import { formatCurrencyAmount } from "@/utils/formatting";
import { fetchWithReauth } from "@/lib/auth/reauth-client";

/**
 * "Get paid now": free, once a day, READY earnings only. The sheet shows the server's preview (what this
 * payout takes under the cap per payout, TDS estimate, net, and whether our team checks it first) before the
 * expert confirms; the toast says where the payout is, never which check or cap holds it.
 */

interface InstantPreview {
  readyPaise: number;
  /** What this payout takes now; the rest waits for a later payout. */
  payoutPaise: number;
  laterPaise: number;
  awaitingApproval: boolean;
  tdsEstimatePaise: number;
  recoveryPaise: number;
  netPaise: number;
  label: string;
  nextAllowedAt: string | null;
  /** The first failing payout gate; the POST would refuse while it is set. */
  reason: string | null;
}

interface InstantOutcome {
  status: "SENDING" | "AWAITING_APPROVAL" | "WAITING_TO_SEND" | "NOT_SENT";
  /** What was submitted to the bank after tax and recovery, while sending. */
  sendingPaise: number | null;
}

const inr = (paise: number) => formatCurrencyAmount(paise, "INR");

/** The preview's money rows; "This payout" shows only when the cap per payout leaves part of the balance for later. */
export function GetPaidNowRows({
  preview,
}: Readonly<{
  preview: Pick<
    InstantPreview,
    | "readyPaise"
    | "payoutPaise"
    | "tdsEstimatePaise"
    | "recoveryPaise"
    | "netPaise"
  >;
}>) {
  const partWaits =
    preview.payoutPaise > 0 && preview.payoutPaise < preview.readyPaise;
  return (
    <dl className="mt-6 space-y-3 text-sm">
      <div className="flex items-center justify-between">
        <dt className="text-muted-foreground">Available</dt>
        <dd className="font-medium text-foreground">
          {inr(preview.readyPaise)}
        </dd>
      </div>
      {partWaits && (
        <div className="flex items-center justify-between">
          <dt className="text-muted-foreground">This payout</dt>
          <dd className="font-medium text-foreground">
            {inr(preview.payoutPaise)}
          </dd>
        </div>
      )}
      <div className="flex items-center justify-between">
        <dt className="text-muted-foreground">TDS (estimate)</dt>
        <dd className="font-medium text-foreground">
          −{inr(preview.tdsEstimatePaise)}
        </dd>
      </div>
      {preview.recoveryPaise > 0 && (
        <div className="flex items-center justify-between">
          <dt className="text-muted-foreground">
            Owed back from an earlier refund
          </dt>
          <dd className="font-medium text-foreground">
            −{inr(preview.recoveryPaise)}
          </dd>
        </div>
      )}
      <div className="flex items-center justify-between border-t border-border pt-3">
        <dt className="font-medium text-foreground">To your bank</dt>
        <dd className="text-base font-semibold text-foreground">
          {inr(preview.netPaise)}
        </dd>
      </div>
    </dl>
  );
}

/** The toast for each place the payout can be after the request. */
function outcomeToast(outcome: InstantOutcome): {
  title: string;
  description?: string;
  destructive?: boolean;
} {
  switch (outcome.status) {
    case "SENDING":
      return {
        title: "Payout on its way",
        ...(outcome.sendingPaise === null
          ? {}
          : {
              description: `${inr(outcome.sendingPaise)} is being sent to your bank now.`,
            }),
      };
    case "AWAITING_APPROVAL":
      return {
        title: "Payout requested",
        description:
          "This amount needs a quick approval from our team before it is sent.",
      };
    case "WAITING_TO_SEND":
      return {
        title: "Payout requested",
        description: "Approved and waiting to be sent.",
      };
    case "NOT_SENT":
      return {
        title: "Could not pay you now",
        description: "Nothing was sent. Your balance is back in Available.",
        destructive: true,
      };
  }
}

async function readJson<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      (body as { error?: string }).error ?? "Something went wrong",
    );
  }
  return body as T;
}

export function GetPaidNowSheet({
  consultantId,
}: Readonly<{ consultantId: string }>) {
  const [open, setOpen] = useState(false);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const preview = useQuery<InstantPreview>({
    queryKey: ["instant-payout-preview", consultantId],
    queryFn: async () =>
      readJson(await fetch("/api/consultant/payouts/instant/preview")),
    enabled: open,
    staleTime: 0,
  });

  const payNow = useMutation({
    mutationFn: async () =>
      readJson<InstantOutcome>(
        await fetchWithReauth("/api/consultant/payouts/instant", {
          method: "POST",
        }),
      ),
    onSuccess: (outcome) => {
      setOpen(false);
      const shown = outcomeToast(outcome);
      toast({
        title: shown.title,
        description: shown.description,
        ...(shown.destructive ? { variant: "destructive" as const } : {}),
      });
      void queryClient.invalidateQueries({
        queryKey: ["consultant-earnings", consultantId],
      });
    },
    onError: (error) => {
      toast({
        title: "Could not pay you now",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    },
  });

  const data = preview.data;
  const usedToday = !!data?.nextAllowedAt;

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button size="sm" variant="outline" className="w-full">
          Get paid now
        </Button>
      </SheetTrigger>
      <SheetContent className="sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Get paid now</SheetTitle>
          <SheetDescription>
            {data?.label ?? "Free · once a day"}
          </SheetDescription>
        </SheetHeader>
        {data ? (
          <GetPaidNowRows preview={data} />
        ) : (
          <p className="mt-6 text-sm text-muted-foreground">
            {preview.error instanceof Error
              ? preview.error.message
              : "Loading…"}
          </p>
        )}
        {data && data.payoutPaise > 0 && data.laterPaise > 0 && (
          <p className="mt-4 text-sm text-muted-foreground">
            {inr(data.payoutPaise)} goes now. The other {inr(data.laterPaise)}{" "}
            goes in a later payout.
          </p>
        )}
        {data?.awaitingApproval && (
          <p className="mt-4 text-sm text-muted-foreground">
            Our team will check this payout before it&rsquo;s sent.
          </p>
        )}
        {usedToday && data?.nextAllowedAt && (
          <p className="mt-4 text-xs text-muted-foreground">
            You have used today&rsquo;s instant payout. The next one opens{" "}
            {formatInViewerZone(
              data.nextAllowedAt,
              PAYOUT_ZONE,
              "d MMM, h:mm a",
            )}
            .
          </p>
        )}
        <Button
          className="mt-6 w-full"
          disabled={
            !data ||
            !!data.reason ||
            data.payoutPaise <= 0 ||
            usedToday ||
            payNow.isPending
          }
          onClick={() => payNow.mutate()}
        >
          {payNow.isPending ? "Sending…" : "Pay me now"}
        </Button>
      </SheetContent>
    </Sheet>
  );
}

"use client";

/**
 * Where the owners' "this wasn't me" email link lands: who changed the
 * organisation's bank account, and one button that stops its payouts. Opening
 * the page stops nothing.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";
import { z } from "zod";

import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { KeyValueList } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { goHref } from "@/lib/dashboard/go";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import {
  getJson,
  refusalText,
  RefusalError,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { orgFreezeUrl } from "@/lib/dashboard/payout-freeze-target";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

const HELP = goHref("auto", "support");

const changeSchema = z.object({
  organizationName: z.string(),
  account: z
    .object({
      last4: z.string(),
      changedAt: z.string().nullable(),
      changedBy: z.string().nullable(),
      stopped: z.boolean(),
    })
    .nullable(),
  waitingPaise: z.number(),
  sentPaise: z.number(),
});
type Change = z.output<typeof changeSchema>;

function Card({
  title,
  description,
  children,
}: Readonly<{ title: string; description: ReactNode; children?: ReactNode }>) {
  return (
    <div className="mx-auto max-w-2xl p-4 sm:p-8">
      <section className="rounded-xl border border-border bg-card p-5 shadow-elevation-1 sm:p-6">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
          {description}
        </p>
        {children && <div className="mt-5 space-y-5">{children}</div>}
      </section>
    </div>
  );
}

const Buttons = ({ children }: Readonly<{ children: ReactNode }>) => (
  <div className="flex flex-wrap gap-2">{children}</div>
);

const ToPage = ({
  href,
  main = false,
  children,
}: Readonly<{ href: string; main?: boolean; children: ReactNode }>) => (
  <Button asChild variant={main ? "default" : "outline"} className="min-h-10">
    <Link href={href}>{children}</Link>
  </Button>
);

export function IncompleteLink() {
  return (
    <Card
      title="This link isn’t complete"
      description="Nothing has been stopped. Open the link from the email again, or tell us and we’ll stop the payouts for you."
    >
      <Buttons>
        <ToPage href={HELP}>Get help</ToPage>
      </Buttons>
    </Card>
  );
}

function Stopped({
  orgId,
  change,
}: Readonly<{ orgId: string; change: Change }>) {
  return (
    <Card
      title="Payouts are stopped"
      description={`Nothing more leaves ${change.organizationName} until our team has checked the bank account with you.`}
    >
      {change.sentPaise > 0 && <AlreadySent paise={change.sentPaise} />}
      <Buttons>
        <ToPage href={HELP} main>
          Talk to us
        </ToPage>
        <ToPage href={`/dashboard/organization/${orgId}/payouts`}>
          Back to payouts
        </ToPage>
      </Buttons>
    </Card>
  );
}

const AlreadySent = ({ paise }: Readonly<{ paise: number }>) => (
  <p className="text-sm">
    {rupees(paise)} is already with the bank, so stopping payouts can’t bring it
    back. If it shouldn’t have gone, talk to us right away.
  </p>
);

export function StopOrgPayouts({ orgId }: Readonly<{ orgId: string }>) {
  const { zone } = useViewerZone();
  const url = orgFreezeUrl(orgId);
  const read = useQuery({
    queryKey: ["stop-org-payouts", orgId],
    queryFn: () => getJson(url, changeSchema),
    retry: false,
  });
  const stop = useMutation({ mutationFn: () => sendJson(url, "POST", {}) });

  if (read.isError) {
    const refused =
      read.error instanceof RefusalError && read.error.status < 500;
    return (
      <Card
        title={
          refused ? "Only an owner can stop payouts" : "We couldn’t load this"
        }
        description={
          refused
            ? "Sign in with the account the email was sent to. Or tell us, and we’ll stop the payouts for you. Nothing has been stopped yet."
            : "Nothing has been stopped yet. Try again, or tell us and we’ll stop the payouts for you."
        }
      >
        <Buttons>
          <ToPage href={HELP} main>
            Get help
          </ToPage>
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => void read.refetch()}
          >
            Try again
          </Button>
        </Buttons>
      </Card>
    );
  }
  if (!read.data) {
    return (
      <div className="mx-auto max-w-2xl p-4 sm:p-8">
        <PanelSkeleton />
      </div>
    );
  }

  const change = read.data;
  const { account, organizationName: name } = change;
  if (stop.isSuccess || account?.stopped) {
    return <Stopped orgId={orgId} change={change} />;
  }
  if (!account) {
    return (
      <Card
        title={`${name} has no bank account`}
        description="So there’s nowhere for a payout to go, and nothing to stop."
      >
        <Buttons>
          <ToPage href={`/dashboard/organization/${orgId}/payouts`}>
            Back to payouts
          </ToPage>
        </Buttons>
      </Card>
    );
  }
  const when = account.changedAt
    ? ` on ${formatInViewerZone(account.changedAt, zone, "d MMMM yyyy 'at' h:mm a")}`
    : "";
  return (
    <Card
      title={`Did you change ${name}’s bank account?`}
      description={`It was added or changed${when}, to an account ending ${account.last4}. If that wasn’t you, stop the payouts now. We’ll check the account before any more money is sent.`}
    >
      <KeyValueList
        items={[
          ...(account.changedBy
            ? [{ label: "Changed by", value: account.changedBy }]
            : []),
          {
            label: "Waiting to be paid",
            value:
              change.waitingPaise > 0
                ? rupees(change.waitingPaise)
                : "Nothing just now",
          },
        ]}
      />
      {change.sentPaise > 0 && <AlreadySent paise={change.sentPaise} />}
      {stop.isError && (
        <p role="alert" className="text-sm text-destructive">
          Payouts weren’t stopped. {refusalText(stop.error)}
        </p>
      )}
      <Buttons>
        <Button
          variant="destructive"
          className="min-h-10"
          disabled={stop.isPending}
          onClick={() => stop.mutate()}
        >
          {stop.isPending ? "Stopping…" : "Stop payouts"}
        </Button>
        <ToPage href={`/dashboard/organization/${orgId}/payouts?tab=account`}>
          It was me
        </ToPage>
      </Buttons>
    </Card>
  );
}

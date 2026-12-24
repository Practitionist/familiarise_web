"use client";

import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import Link from "next/link";
import type { ReactNode } from "react";
import {
  Activity,
  AlarmClock,
  BadgeCheck,
  Banknote,
  Building2,
  CalendarCheck,
  FileText,
  FileWarning,
  Gift,
  Inbox,
  Package,
  RotateCcw,
  Scale,
  Shield,
  ShieldAlert,
  type LucideIcon,
} from "lucide-react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { AllCaughtUp } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FindButton, useOpenFind } from "@/components/dashboard/FindDialog";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Section } from "@/components/dashboard/Section";
import { Stat, StatRow, StatSkeleton } from "@/components/dashboard/Stat";
import { Skeleton } from "@/components/ui/skeleton";
import { todayIstKey } from "@/lib/backoffice/list-date-range";
import { responseDeadline } from "@/lib/backoffice/dispute-states";
import { todayListQuery } from "@/lib/backoffice/money-list-schemas";
import {
  QUEUE_KEYS,
  QUEUES,
  type QueueDetail,
  type QueueKey,
} from "@/lib/backoffice/queues";
import {
  todayMoneySchema,
  type TodayMoney,
} from "@/lib/backoffice/today-money-schema";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

const QUEUE_ICONS: Record<QueueKey, LucideIcon> = {
  support: Inbox,
  supportAtRisk: AlarmClock,
  reports: Shield,
  productReports: Package,
  expertVerification: BadgeCheck,
  orgVerification: Building2,
  blogSubmissions: FileText,
  sessions: CalendarCheck,
  refunds: RotateCcw,
  disputes: Scale,
  payouts: Banknote,
  heldReferrals: Gift,
  erasures: FileWarning,
  breaches: ShieldAlert,
  systemBacklog: Activity,
};

/** What the tile says under its count: the nearest deadline (how late, once it has passed), else how long the oldest item has waited. */
function queueHint(key: QueueKey, queue: QueueDetail, now: number): ReactNode {
  if (key === "supportAtRisk") return "Near or past a deadline";
  const deadline = responseDeadline(queue.respondBy, now);
  if (deadline?.overdue) return deadline.text;
  if (deadline) {
    return (
      <>
        Respond by <OperatorTime value={queue.respondBy} kind="date" />
      </>
    );
  }
  if (!queue.oldestAt) return undefined;
  return `Oldest waiting ${formatDistanceToNow(new Date(queue.oldestAt))}`;
}

/** One linked tile per queue that holds work; nothing but "All caught up" when none does. */
function NeedsYouNow() {
  const { basePath } = useBackofficeCapability();
  const counts = useBackofficeNavCounts({ detail: true });
  const queues = counts.data?.queues;

  if (!queues) {
    if (counts.isError) {
      return (
        <ErrorState
          title="The queues could not be loaded"
          onRetry={() => void counts.refetch()}
        />
      );
    }
    return (
      <StatRow>
        {[1, 2, 3, 4].map((i) => (
          <StatSkeleton key={i} />
        ))}
      </StatRow>
    );
  }

  const waiting = QUEUE_KEYS.flatMap((key) => {
    const queue = queues[key];
    return queue && queue.count > 0 ? [{ key, queue }] : [];
  });
  if (waiting.length === 0) return <AllCaughtUp />;

  const now = Date.now();
  return (
    <StatRow>
      {waiting.map(({ key, queue }) => (
        <Stat
          key={key}
          label={QUEUES[key].label}
          value={queue.count}
          hint={queueHint(key, queue, now)}
          href={`${basePath}/${QUEUES[key].path}`}
          icon={QUEUE_ICONS[key]}
          tone={key === "supportAtRisk" ? "critical" : "warning"}
        />
      ))}
    </StatRow>
  );
}

async function fetchTodayMoney(): Promise<TodayMoney> {
  const res = await fetch("/api/admin/stats");
  if (!res.ok) throw new Error("Failed to load today's money");
  return todayMoneySchema.parse(await res.json());
}

const rupees = (paise: number) => formatCurrencyAmount(paise, "INR");

/** Today's money on one line; each figure opens its list. */
function Today() {
  const { basePath } = useBackofficeCapability();
  const today = useQuery({
    queryKey: ["backoffice-today-money"],
    queryFn: fetchTodayMoney,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });

  if (!today.data) {
    if (today.isError) {
      return (
        <ErrorState
          title="Today's figures could not be loaded"
          onRetry={() => void today.refetch()}
        />
      );
    }
    return <Skeleton className="h-5 w-full max-w-xl" />;
  }

  const { captured, refunded, disputesOpened, payoutsSent } = today.data;
  // Each link carries the day the figures were counted on and the status each counts.
  const lists = todayListQuery(todayIstKey(new Date(today.data.since)));
  const figures = [
    {
      label: "Captured",
      value: `${rupees(captured.amountPaise)} (${captured.count})`,
      path: `money/payments${lists.payments}`,
    },
    {
      label: "Refunded",
      value: `${rupees(refunded.amountPaise)} (${refunded.count})`,
      path: `money/refunds${lists.refunds}`,
    },
    {
      label: "Disputes opened",
      value: String(disputesOpened),
      path: `money/disputes${lists.disputes}`,
    },
    {
      label: "Payouts sent",
      value: `${rupees(payoutsSent.amountPaise)} (${payoutsSent.count})`,
      path: `money/payouts${lists.payouts}`,
    },
  ];
  return (
    <ul className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
      {figures.map((figure) => (
        <li key={figure.label}>
          <span className="text-muted-foreground">{figure.label} </span>
          <Link
            href={`${basePath}/${figure.path}`}
            className="font-medium tabular-nums text-foreground underline-offset-4 hover:underline"
          >
            {figure.value}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** Admin's landing: find a record, the queues that hold work, and today's money. Staff land on the Support inbox. */
export default function AdminHomePageClient() {
  const openFind = useOpenFind();
  return (
    <>
      <PageHeader title="Home" />
      <DashboardContent>
        {openFind && (
          <div className="max-w-xl">
            <FindButton
              onOpen={openFind}
              label="Find a person, payment, booking or case"
            />
          </div>
        )}
        <Section title="Needs you now">
          <NeedsYouNow />
        </Section>
        <Section title="Today (IST)">
          <Today />
        </Section>
      </DashboardContent>
    </>
  );
}

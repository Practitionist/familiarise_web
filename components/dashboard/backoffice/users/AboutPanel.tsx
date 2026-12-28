"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Lines,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { User360 } from "@/lib/backoffice/user-360";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  casesListHref,
  upcomingBookingsHref,
  type User360Person,
} from "./user-360-links";

const LINK = "font-medium underline underline-offset-4";

/** A count that opens the list it counts, for a viewer who may open that list. */
function CountLink({
  count,
  href,
}: Readonly<{ count: number; href: string | null }>) {
  if (!href) return <span className="tabular-nums">{count}</span>;
  return (
    <Link href={href} className={`${LINK} tabular-nums`}>
      {count}
    </Link>
  );
}

/** What is open for the person now and the profile facts the header leaves out. */
export function AboutPanel({
  data,
  person,
}: Readonly<{ data: User360; person: User360Person }>) {
  const { basePath, can } = useBackofficeCapability();
  const { overview, profile } = data;
  const last = overview.lastPayment;

  let lastPayment: ReactNode = "None";
  if (last) {
    const amount = formatCurrencyAmount(
      Number(last.amountPaise),
      last.currency,
    );
    lastPayment = (
      <span className="flex flex-wrap items-center justify-end gap-2">
        {can("payments.read") ? (
          <Link href={`${basePath}/payments/${last.id}`} className={LINK}>
            {amount}
          </Link>
        ) : (
          amount
        )}
        <StatusBadge {...paymentStatusBadge(last.paymentStatus)} size="sm" />
        <OperatorTime
          value={last.createdAt}
          className="text-muted-foreground"
        />
      </span>
    );
  }

  const staffRole = profile.staffProfile
    ? [profile.staffProfile.position, profile.staffProfile.department]
        .filter(Boolean)
        .join(", ") || "Not set"
    : null;
  const items: (Line | false | null)[] = [
    profile.banned && profile.banReason
      ? ["Ban reason", profile.banReason]
      : null,
    [
      "Lives in",
      [profile.city, profile.country].filter(Boolean).join(", ") || "Not given",
    ],
    [
      "Organisations",
      profile.orgMemberships.length === 0
        ? "None"
        : profile.orgMemberships
            .map(
              (m) =>
                `${m.organization.name} (${humanizeEnum(m.role)}, ${humanizeEnum(m.status)})`,
            )
            .join("; "),
    ],
    ["Signed up fully", profile.onboardingCompleted ? "Yes" : "Not yet"],
    staffRole ? ["Staff role", staffRole] : null,
    [
      "Open cases",
      <CountLink
        key="cases"
        count={overview.openCases}
        href={can("tickets.manage") ? casesListHref(basePath, person) : null}
      />,
    ],
    [
      "Upcoming bookings",
      <CountLink
        key="bookings"
        count={overview.upcomingBookings}
        href={
          can("appointments.manage")
            ? upcomingBookingsHref(basePath, person)
            : null
        }
      />,
    ],
    ["Last payment", lastPayment],
  ];

  return (
    <Panel title="About">
      <Lines items={items} />
    </Panel>
  );
}

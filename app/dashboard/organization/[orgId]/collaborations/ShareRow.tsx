"use client";

import { ChevronRight } from "lucide-react";

import {
  sharePercentOf,
  teamSharePercent,
} from "@/components/collaborators/format";
import type {
  HostedPlanEntry,
  TeamMember,
} from "@/components/collaborators/types";

const listed = (names: string[]) =>
  names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const nameOf = (m: TeamMember) => m.expertProfile.user.name ?? "someone";

/** "Class · Meera Iyer, with Ritu Saxena · Harsh Vora hasn’t answered yet". */
export function teamLine(plan: HostedPlanEntry, host: string): string {
  const names = (status: TeamMember["status"]) =>
    plan.collaborators.filter((c) => c.status === status).map(nameOf);
  const helping = names("ACCEPTED");
  const asked = names("PENDING");
  return [
    plan.planType === "webinar" ? "Webinar" : "Class",
    helping.length > 0 ? `${host}, with ${listed(helping)}` : host,
    asked.length > 0 &&
      `${listed(asked)} ${asked.length === 1 ? "hasn’t" : "haven’t"} answered yet`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "70% and 30%": the host's share first, then each person's. */
export const teamShares = (plan: HostedPlanEntry): string =>
  listed(
    [
      100 - teamSharePercent(plan.collaborators),
      ...plan.collaborators.map((c) => sharePercentOf(c) ?? 0),
    ].map((share) => `${share}%`),
  );

/** A whole row that opens a drawer, with a share at its right. */
export function ShareRow({
  title,
  detail,
  share,
  onOpen,
}: Readonly<{
  title: string;
  detail: string;
  share: string;
  onOpen: () => void;
}>) {
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-[60px] w-full items-center gap-4 px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
      >
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium">{title}</span>
          <span className="block break-words text-[13px] leading-5 text-muted-foreground">
            {detail}
          </span>
        </span>
        <span className="shrink-0 text-right">
          <span className="block text-sm font-semibold tabular-nums">
            {share}
          </span>
          <span className="block text-xs text-muted-foreground">
            of each place
          </span>
        </span>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      </button>
    </li>
  );
}

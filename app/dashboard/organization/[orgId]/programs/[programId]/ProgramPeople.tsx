"use client";

/** Who is on a program, with each person's use, dates and counted sessions. */
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { More, type MoreItem } from "@/components/dashboard/form/parts";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { rupees, shortDay } from "@/lib/dashboard/org-commerce/days";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { isOnIt, type Assignment, type ProgramDetail } from "../program-api";
import { PlaceSheet } from "./PlaceSheet";

const PAGE = 20;
type Show = "on" | "unused" | "full" | "off";

export const nameOf = (a: Assignment) =>
  a.orgMembership.user.name ?? a.orgMembership.user.email;

export function meterOf(a: Assignment, program: ProgramDetail) {
  const unused = a.engagementsUsed === 0 && a.consumedPaise === 0;
  const pool = program.creditPoolConfig;
  if (pool) {
    return {
      used: a.consumedPaise,
      total: pool.creditBudgetPaise,
      label: unused
        ? "Not used yet"
        : `${rupees(a.consumedPaise)} of ${rupees(pool.creditBudgetPaise)}`,
    };
  }
  const each = program.licensedSeatConfig?.coveredEngagementsPerCycle ?? null;
  let label = `${a.engagementsUsed} sessions`;
  if (each !== null) {
    label =
      a.overageCount > 0
        ? `${each} of ${each}, and ${a.overageCount} extra`
        : `${a.engagementsUsed} of ${each} sessions`;
  }
  return {
    used: a.engagementsUsed,
    total: each,
    label: unused ? "Not used yet" : label,
  };
}

function matches(a: Assignment, show: Show, program: ProgramDetail) {
  if (show === "off") return !isOnIt(a);
  if (!isOnIt(a)) return false;
  if (show === "unused")
    return a.engagementsUsed === 0 && a.consumedPaise === 0;
  if (show === "full") {
    const meter = meterOf(a, program);
    return meter.total !== null && meter.used >= meter.total;
  }
  return true;
}

export function ProgramPeople({
  orgId,
  program,
  roster,
  failed,
  onRetry,
  canTakeOff,
  canChangeDates,
  onChanged,
}: Readonly<{
  orgId: string;
  program: ProgramDetail;
  roster: Assignment[] | undefined;
  failed: boolean;
  onRetry: () => void;
  canTakeOff: boolean;
  canChangeDates: boolean;
  onChanged: () => unknown;
}>) {
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<Show>("on");
  const [page, setPage] = useState(1);
  const [opened, setOpened] = useState<Assignment | null>(null);
  const [leaving, setLeaving] = useState<Assignment | null>(null);

  const wanted = search.trim().toLowerCase();
  const rows = (roster ?? []).filter(
    (a) =>
      matches(a, show, program) &&
      (!wanted ||
        `${a.orgMembership.user.name ?? ""} ${a.orgMembership.user.email}`
          .toLowerCase()
          .includes(wanted)),
  );
  const lastPage = Math.max(1, Math.ceil(rows.length / PAGE));
  const current = Math.min(page, lastPage);
  const url = (a: Assignment) =>
    orgApi(orgId, `programs/${program.id}/assignments/${a.id}`);

  const body = () => {
    if (failed && !roster) {
      return <ErrorState title="Couldn’t load the people" onRetry={onRetry} />;
    }
    if (!roster) return <PanelSkeleton />;
    if (roster.length === 0) {
      return (
        <EmptyState
          className="px-5"
          title="Nobody is on it yet"
          description="People you add are listed here with what they have used."
        />
      );
    }
    return (
      <>
        <FilterBar
          className="border-b border-border px-4 py-3 sm:px-5"
          search={{
            label: "Search by name or email",
            value: search,
            onChange: (v) => {
              setSearch(v);
              setPage(1);
            },
          }}
          selects={[
            {
              key: "show",
              label: "Show",
              value: show,
              options: [
                { value: "on", label: "Everyone on it" },
                { value: "unused", label: "Not used yet" },
                { value: "full", label: "Used it all" },
                { value: "off", label: "No longer on it" },
              ],
              onChange: (v) => {
                if (v === "on" || v === "unused" || v === "full" || v === "off")
                  setShow(v);
                setPage(1);
              },
            },
          ]}
        />
        {rows.length === 0 ? (
          <NoResults />
        ) : (
          <PanelRows>
            {rows.slice((current - 1) * PAGE, current * PAGE).map((a) => {
              const on = isOnIt(a);
              const items: MoreItem[] = [
                { label: "See their sessions", onSelect: () => setOpened(a) },
              ];
              if (on && canChangeDates) {
                items.push({
                  label: "Change the dates",
                  onSelect: () => setOpened(a),
                });
              }
              if (on && canTakeOff && a.status === "ACTIVE") {
                items.push({
                  label: "Take off this program",
                  destructive: true,
                  onSelect: () => setLeaving(a),
                });
              }
              return (
                <li
                  key={a.id}
                  className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:flex-nowrap sm:px-5"
                >
                  <Initials name={nameOf(a)} />
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-medium">
                      {nameOf(a)}
                    </p>
                    <p className="text-[13px] leading-5 text-muted-foreground">
                      {shortDay(a.periodStart)} to {shortDay(a.periodEnd)} ·{" "}
                      {rupees(a.consumedPaise)}
                    </p>
                  </div>
                  <div className="order-last w-full sm:order-none sm:w-auto">
                    <UsageMeter {...meterOf(a, program)} />
                  </div>
                  <More label={`More for ${nameOf(a)}`} items={items} />
                </li>
              );
            })}
          </PanelRows>
        )}
        <TablePagination
          page={current}
          pageSize={PAGE}
          total={rows.length}
          onPageChange={setPage}
          className="border-t border-border px-4 py-3 sm:px-5"
        />
      </>
    );
  };

  return (
    <Panel title="People" count={roster?.filter((a) => isOnIt(a)).length}>
      {body()}
      {opened && (
        <PlaceSheet
          url={url(opened)}
          orgId={orgId}
          program={program}
          assignment={opened}
          canChangeDates={canChangeDates && isOnIt(opened)}
          canTakeOff={
            canTakeOff && isOnIt(opened) && opened.status === "ACTIVE"
          }
          onTakeOff={() => {
            setLeaving(opened);
            setOpened(null);
          }}
          onClose={() => setOpened(null)}
          onChanged={onChanged}
        />
      )}
      {leaving && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setLeaving(null)}
          title={`Take ${nameOf(leaving)} off this program?`}
          description={`They can’t book on ${program.name} any more. Sessions already booked and what they have used stay as they are.`}
          confirmLabel="Take off"
          tone="destructive"
          onConfirm={async () => {
            try {
              await sendJson(url(leaving), "PATCH", { cancel: true });
            } catch (error) {
              throw new Error(refusalText(error));
            }
            await onChanged();
          }}
        />
      )}
    </Panel>
  );
}

export function Initials({ name }: Readonly<{ name: string }>) {
  return (
    <span
      aria-hidden
      className="inline-grid h-9 w-9 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
    >
      {name
        .split(" ")
        .map((part) => part[0])
        .slice(0, 2)
        .join("")
        .toUpperCase()}
    </span>
  );
}

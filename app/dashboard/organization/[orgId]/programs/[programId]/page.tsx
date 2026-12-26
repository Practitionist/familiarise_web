"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import {
  Facts,
  More,
  Note,
  type MoreItem,
} from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  dayAndMonth,
  longDay,
  rupees,
  termLabel,
} from "@/lib/dashboard/org-commerce/days";
import { splitUse } from "@/lib/enterprise/program-usage";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { useOrgRole, useRequireOrgAccess } from "../../useOrgRole";
import {
  fetchProgram,
  fetchRoster,
  isEnded,
  isOnIt,
  programKey,
  programsKey,
  rosterKey,
  type Assignment,
  type ProgramDetail,
} from "../program-api";
import { formOf, isUnlimited } from "../program-form";
import { peopleCount, ruleRows, STATE } from "../program-words";
import { DeleteDialog, EndDialog, RenameDialog } from "./ProgramDialogs";
import { ProgramPeople } from "./ProgramPeople";
import { WhatChanged } from "./WhatChanged";

/** Used, spent and extra sessions across the places running now. */
function factsOf(program: ProgramDetail, roster: Assignment[]) {
  const now = Date.now();
  const running = roster.filter(
    (a) => isOnIt(a, now) && Date.parse(a.periodStart) <= now,
  );
  const sum = (pick: (a: Assignment) => number) =>
    running.reduce((total, a) => total + pick(a), 0);
  const nextEnd = running
    .map((a) => a.periodEnd)
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const spent = sum((a) => a.consumedPaise);
  const form = formOf(program);
  const pool = program.creditPoolConfig;
  const each = pool
    ? pool.creditBudgetPaise
    : (program.licensedSeatConfig?.coveredEngagementsPerCycle ?? null);
  const usedBy = (a: Assignment) =>
    splitUse(pool ? a.consumedPaise : a.engagementsUsed, each);
  const included = sum((a) => usedBy(a).included);
  const amount = (v: number) => (pool ? rupees(v) : String(v));
  const first = {
    label: pool ? "Used" : "Sessions used",
    value:
      each === null
        ? amount(included)
        : `${amount(included)} of ${amount(each * running.length)}`,
    hint: nextEnd
      ? `Next one starts again ${dayAndMonth(nextEnd)}`
      : "Nobody is using it now",
  };
  const limit = pool ?? program.licensedSeatConfig;
  const max = limit?.maxOveragePerCyclePaise ?? null;
  let allowed = "Booking stops at the limit";
  if (isUnlimited(form)) allowed = "There is no limit";
  else if (limit?.overageBehavior !== "BLOCK" && max !== null) {
    allowed = `Up to ${rupees(max)} allowed`;
  }
  return [
    first,
    {
      label: "Spent this period",
      value: rupees(spent),
      hint: "At the price when booked",
    },
    {
      label: pool ? "Past the allowance" : "Extra sessions",
      value: amount(sum((a) => usedBy(a).extra)),
      hint: allowed,
    },
  ];
}

export default function OrgProgramPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; programId: string }> }>) {
  const { orgId, programId } = use(params);
  const { can, orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "programs.read",
    canSponsor: true,
  });
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [dialog, setDialog] = useState<"rename" | "end" | "delete" | null>(
    null,
  );
  const program = useQuery({
    queryKey: programKey(orgId, programId),
    queryFn: () => fetchProgram(orgId, programId),
    enabled: allowed,
  });
  const roster = useQuery({
    queryKey: rosterKey(orgId, programId),
    queryFn: () => fetchRoster(orgId, programId),
    enabled: allowed,
  });
  useSetBreadcrumbLabel(program.data?.name);

  if (!allowed) return null;

  const base = `/dashboard/organization/${orgId}/programs`;
  const p = program.data;
  const back = { href: base, label: "Programs" };
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: programsKey(orgId) });

  if (!p) {
    return (
      <>
        <DashboardHeader title="Program" back={back} />
        <DashboardContent>
          {program.isError ? (
            <ErrorState
              title="We couldn’t load this program"
              description={refusalText(program.error)}
              onRetry={() => void program.refetch()}
            />
          ) : (
            <TableSkeleton />
          )}
        </DashboardContent>
      </>
    );
  }

  const ended = isEnded(p);
  const manages = can("programs.manage") && orgActive && !ended;
  const assigns = can("programs.assign") && orgActive && !ended;
  const people = roster.data?.filter((a) => isOnIt(a)).length;
  const [state, tone] = STATE[p.status];
  const url = orgApi(orgId, `programs/${p.id}`);

  const setStatus = async (status: "ACTIVE" | "PAUSED") => {
    try {
      await sendJson(url, "PATCH", { status });
      await refresh();
      toast({
        title:
          status === "PAUSED"
            ? "Paused. Nobody can book on it until you start it again."
            : "Started again.",
      });
    } catch (error) {
      toast({ title: "Not changed", description: refusalText(error) });
    }
  };

  const more: MoreItem[] = manages
    ? [
        { label: "Change what it gives", href: `${base}/${p.id}/change` },
        { label: "Rename", onSelect: () => setDialog("rename") },
        p.status === "PAUSED"
          ? { label: "Start again", onSelect: () => void setStatus("ACTIVE") }
          : { label: "Pause", onSelect: () => void setStatus("PAUSED") },
        // A program nobody was ever on is deleted; any other one ends.
        p._count.assignments === 0
          ? {
              label: "Delete this program",
              destructive: true,
              onSelect: () => setDialog("delete"),
            }
          : {
              label: "End this program",
              destructive: true,
              onSelect: () => setDialog("end"),
            },
      ]
    : [];
  const addsPeople = assigns && p.status === "ACTIVE";

  return (
    <>
      <DashboardHeader
        title={p.name}
        back={back}
        meta={
          <>
            <StatusBadge label={state} tone={tone} size="sm" />
            {people !== undefined && <span>{peopleCount(people)}</span>}
            <span>Started {longDay(p.createdAt)}</span>
          </>
        }
        actions={
          (addsPeople || more.length > 0) && (
            <div className="flex gap-2">
              {addsPeople && (
                <Button asChild className="min-h-10 flex-1">
                  <Link href={`${base}/${p.id}/add`}>Add people</Link>
                </Button>
              )}
              <More items={more} />
            </div>
          )
        }
      />
      <DashboardContent>
        {ended && (
          <Note>
            This program has ended. Past bookings and invoices stay as they
            were.
          </Note>
        )}
        {!ended && roster.data && <Facts items={factsOf(p, roster.data)} />}
        <Panel
          title="Rules"
          padded
          action={
            manages && (
              <Button asChild variant="ghost" className="min-h-10">
                <Link href={`${base}/${p.id}/change`}>Change</Link>
              </Button>
            )
          }
        >
          <KeyValueList
            items={[
              ...ruleRows(formOf(p)),
              {
                label: "Contract",
                value: can("contracts.read") ? (
                  <Link
                    href={`/dashboard/organization/${orgId}/contracts/${p.contract.id}`}
                    className="underline underline-offset-4"
                  >
                    {termLabel(p.contract)}
                  </Link>
                ) : (
                  termLabel(p.contract)
                ),
              },
            ]}
          />
        </Panel>
        <ProgramPeople
          orgId={orgId}
          program={p}
          roster={roster.data}
          failed={roster.isError}
          onRetry={() => void roster.refetch()}
          canTakeOff={assigns}
          canChangeDates={can("programs.seat.period") && orgActive}
          onChanged={refresh}
        />
        {can("audit.read.ops") && (
          <WhatChanged orgId={orgId} programId={p.id} />
        )}
      </DashboardContent>

      {dialog === "rename" && (
        <RenameDialog
          url={url}
          name={p.name}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      )}
      {dialog === "end" && (
        <EndDialog
          url={url}
          name={p.name}
          people={people ?? 0}
          onClose={() => setDialog(null)}
          onDone={async () => {
            await refresh();
            toast({ title: "The program has ended." });
          }}
        />
      )}
      {dialog === "delete" && (
        <DeleteDialog
          url={url}
          name={p.name}
          onClose={() => setDialog(null)}
          onDone={async () => {
            router.push(base);
            await refresh();
          }}
        />
      )}
    </>
  );
}

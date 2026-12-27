"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { IncidentRemedyKind } from "@prisma/client";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Facts,
  plural,
} from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { incidentPhase, isKeyOf } from "@/lib/labels/backoffice-labels";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  fromOperatorWallTime,
  operatorEndKind,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

const QUERY_KEY = ["system-incidents"] as const;
const count = z.number().int().nonnegative();

/** The route's body; a malformed one takes the error path. */
export const incidentsPageSchema = z.object({
  incidents: z.array(
    z.object({
      id: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      reason: z.string(),
      declaredBy: z.string().nullable(),
      createdAt: z.string(),
      enumeratedAt: z.string().nullable(),
      reportedAt: z.string().nullable(),
      settledAt: z.string().nullable(),
      remedies: z.object({
        due: count,
        done: count,
        rebooked: count,
        failed: count,
      }),
      failedRemedies: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          paymentId: z.string().nullable(),
          error: z.string(),
        }),
      ),
    }),
  ),
  total: count,
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  suggestions: z.array(
    z.object({ startsAt: z.string(), endsAt: z.string(), signals: count }),
  ),
});
type IncidentListRow = z.infer<typeof incidentsPageSchema>["incidents"][number];

const ALL = "all";
const STATES = [
  { value: ALL, label: "All outages" },
  { value: "open", label: "Not finished" },
  { value: "resolved", label: "Done" },
];

/** What each remedy gives the learner. */
const REMEDY_KIND: Record<IncidentRemedyKind, string> = {
  REFUND_AT_DUE: "The refund",
  REFUND_NOW: "The refund",
  TRIAL_REOFFER: "A new trial",
  MENTORSHIP_EXTEND: "More time on their plan",
  CLASS_EXISTING: "New class time or refund",
};

const remedyWords = (kind: string): string =>
  isKeyOf(REMEDY_KIND, kind) ? REMEDY_KIND[kind] : "What we owed them";

async function fetchIncidents(page: number, state: string | null) {
  const query = new URLSearchParams({ page: String(page) });
  if (state) query.set("state", state);
  const res = await fetch(`/api/admin/incidents?${query.toString()}`);
  return readListBody(res, incidentsPageSchema, "Outages could not be loaded");
}

/** An IST window as typed, or null while either end is empty or malformed. */
export function incidentWindowBody(startsAt: string, endsAt: string) {
  const start = fromOperatorWallTime(startsAt);
  const end = fromOperatorWallTime(endsAt);
  return start && end
    ? { startsAt: start.toISOString(), endsAt: end.toISOString() }
    : null;
}

/** How the people in it were put right, in words; nothing yet while its sessions are still being found. */
function remedyCounts({ remedies }: IncidentListRow): string {
  const parts = [
    remedies.done > 0 && `${remedies.done} put right`,
    remedies.rebooked > 0 && `${remedies.rebooked} moved for free`,
    remedies.due > 0 && `${remedies.due} on the way`,
    remedies.failed > 0 &&
      `${remedies.failed} ${remedies.failed === 1 ? "needs" : "need"} a person`,
  ].filter(Boolean);
  return parts.join(", ");
}

/** The outage's state, or how many still need a person. */
function incidentState(incident: IncidentListRow) {
  const { failed } = incident.remedies;
  return failed > 0
    ? { label: `${failed} left`, tone: "warning" as const }
    : incidentPhase(incident);
}

/**
 * What broke, what we did about it, and each person we could not put right,
 * with their payment. That list is for a viewer who may act on it; the route
 * sends it to nobody else.
 */
function IncidentFacts({ incident }: Readonly<{ incident: IncidentListRow }>) {
  const { basePath } = useBackofficeCapability();
  const counts = remedyCounts(incident);
  const { failedRemedies } = incident;
  return (
    <>
      <span className="block">{incident.reason}</span>
      <span className="block">
        {[counts, incident.declaredBy && `added by ${incident.declaredBy}`]
          .filter(Boolean)
          .join(" · ")}
      </span>
      {failedRemedies.map((remedy) => (
        <span key={remedy.id} className="block">
          {remedyWords(remedy.kind)} didn’t go
          {remedy.error && `: ${remedy.error}`}
          {remedy.paymentId && (
            <>
              {" · "}
              <Link
                href={`${basePath}/payments/${encodeURIComponent(remedy.paymentId)}`}
                className="underline underline-offset-4"
              >
                Open the payment
              </Link>
            </>
          )}
        </span>
      ))}
      {failedRemedies.length > 0 &&
        incident.remedies.failed > failedRemedies.length && (
          <span className="block">
            These are the oldest {failedRemedies.length} of{" "}
            {incident.remedies.failed}.
          </span>
        )}
    </>
  );
}

const reachSchema = z.object({
  sessions: count,
  learners: count,
  byKind: z.record(z.string(), count),
  capped: z.boolean(),
});

/** "4 calls, 2 webinars", for the sessions in the window. */
const kindsText = (byKind: Record<string, number>) =>
  Object.entries(byKind)
    .map(([kind, n]) =>
      isKeyOf(SESSION_TYPE_LABEL, kind)
        ? plural(
            n,
            SESSION_TYPE_LABEL[kind].toLowerCase(),
            kind === "CLASS" ? "classes" : undefined,
          )
        : `${n} other`,
    )
    .join(", ");

/** What an outage in this window would touch, counted before anything is declared. */
function useReach(window: ReturnType<typeof incidentWindowBody>) {
  return useQuery({
    queryKey: ["incident-reach", window],
    enabled: window !== null,
    retry: false,
    staleTime: 30_000,
    queryFn: async () => {
      if (!window) throw new Error("No window");
      const res = await fetch(
        `/api/admin/incidents/affected?${new URLSearchParams(window).toString()}`,
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const refusal = z.object({ error: z.string() }).safeParse(body);
        throw new Error(
          refusal.success
            ? refusal.data.error
            : "We could not count the sessions. Try again.",
        );
      }
      return reachSchema.parse(body);
    },
  });
}

/** Says our side was broken: every session then is undone and put right by itself. */
function DeclareDialog({
  start,
  onClose,
}: Readonly<{
  /** The hours the page suggests; empty to type them. */
  start: { startsAt: string; endsAt: string } | null;
  onClose: () => void;
}>) {
  const door = useDoor([QUERY_KEY]);
  const [from, setFrom] = useState(() =>
    start ? toOperatorWallTime(start.startsAt) : "",
  );
  const [until, setUntil] = useState(() =>
    start ? toOperatorWallTime(start.endsAt) : "",
  );
  const window = incidentWindowBody(from, until);
  const reach = useReach(window);
  const found = window ? reach.data : undefined;
  // An estimate: the job reads the sessions again when it runs.
  const about = (n: number) => {
    if (n === 0) return "None";
    const shown = n.toLocaleString("en-IN");
    return found?.capped ? `${shown} or more` : `About ${shown}`;
  };
  let problem: string | null = null;
  if (window && reach.isError) problem = reach.error.message;

  return (
    <ConfirmDialog
      open
      wide
      tone="destructive"
      onOpenChange={(open) => !open && onClose()}
      title="Was our side broken?"
      description="Everyone in a session during this time gets it back: a refund, or a free new time."
      confirmLabel="Add it"
      canConfirm={found !== undefined}
      requireReason={{ label: "What broke" }}
      requireTyped={TYPED_CONFIRM_WORDS.refund}
      confirmFor={`${from}:${until}`}
      warning="Every session our job finds in this time is undone, within about an hour. The money for a consultation or a paid trial goes back 48 hours after that, unless they take a free new time first. Other refunds go right away. It can’t be undone or edited."
      onConfirm={async ({ reason, typed }) => {
        await door(
          "/api/admin/incidents",
          { ...window, reason, confirm: typed },
          "Outage added. Its sessions are undone within about an hour",
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="incident-starts"
          label="From (India time)"
          type="datetime-local"
          value={from}
          onChange={setFrom}
        />
        <TextField
          id="incident-ends"
          label="Until"
          type="datetime-local"
          value={until}
          onChange={setUntil}
        />
      </div>
      {problem && (
        <p role="alert" className="text-sm text-rose-700">
          {problem}
        </p>
      )}
      {!window && (
        <p className="text-[13px] text-muted-foreground">
          It has to be over, start in the last 7 days, and last a day at most.
        </p>
      )}
      {window && reach.isPending && (
        <p className="text-sm text-muted-foreground">
          Counting the sessions in this time…
        </p>
      )}
      {found && (
        <Facts
          items={[
            [
              "Sessions in this time",
              about(found.sessions),
              found.sessions > 0 && kindsText(found.byKind),
            ],
            [
              "People booked on them",
              about(found.learners),
              "Counted now. The job counts again when it runs.",
            ],
          ]}
        />
      )}
    </ConfirmDialog>
  );
}

/** Puts right what is left of an outage now, and tries again what failed. */
function FinishDialog({
  incident,
  onClose,
}: Readonly<{ incident: IncidentListRow; onClose: () => void }>) {
  const door = useDoor([QUERY_KEY]);
  const { due, failed } = incident.remedies;
  return (
    <ConfirmDialog
      open
      wide
      tone="destructive"
      onOpenChange={(open) => !open && onClose()}
      title="Finish this outage?"
      description="If it is already being finished, nothing starts twice."
      confirmLabel="Finish it"
      requireReason={{}}
      requireTyped={TYPED_CONFIRM_WORDS.refund}
      warning="Every session in this time is undone, and what is due goes out now. A refund still inside its 48 hours goes out when they are over. It can’t be undone."
      onConfirm={async ({ reason, typed }) => {
        await door(
          `/api/admin/incidents/${incident.id}/settle`,
          { reason, confirm: typed },
          "Done. Look at the list for anything left",
        );
      }}
    >
      <Facts
        items={[
          ["Outage", <OutageTime key="when" incident={incident} />],
          ["What broke", incident.reason],
          incident.enumeratedAt === null
            ? ["Sessions", "Still being counted"]
            : ["Still to do", `${due} on the way, ${failed} to try again`],
        ]}
      />
    </ConfirmDialog>
  );
}

function OutageTime({
  incident,
}: Readonly<{ incident: { startsAt: string; endsAt: string } }>) {
  return (
    <>
      <OperatorTime value={incident.startsAt} /> to{" "}
      <OperatorTime
        value={incident.endsAt}
        kind={operatorEndKind(incident.startsAt, incident.endsAt)}
      />
    </>
  );
}

/**
 * Times our side broke, newest first, and the hours that look like one. The
 * suggestions never declare anything; an admin says so here.
 */
export function IncidentsTab({
  canDeclare,
}: Readonly<{ canDeclare: boolean }>) {
  const { page, filters, setPage, setFilter } = useListParams({
    filterKeys: ["state"] as const,
  });
  const state = filters.state;
  const [declaring, setDeclaring] = useState<
    { startsAt: string; endsAt: string } | "new" | null
  >(null);
  const [finishing, setFinishing] = useState<IncidentListRow | null>(null);
  const { data, isPending, isPlaceholderData, isError, refetch } = useQuery({
    queryKey: [...QUERY_KEY, state, page],
    queryFn: () => fetchIncidents(page, state),
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
  const incidents = data?.incidents ?? [];
  const suggestions = data?.suggestions ?? [];

  return (
    <>
      {suggestions.length > 0 && (
        <Panel title="This looks like an outage">
          <PanelRows>
            {suggestions.map((s) => (
              <ListRow
                roomy
                key={s.startsAt}
                title={<OutageTime incident={s} />}
                detail={`${s.signals} signs that something broke: sessions nobody could prove, calls that dropped, or messages that failed`}
                actions={
                  canDeclare && (
                    <Button variant="outline" onClick={() => setDeclaring(s)}>
                      Say it was one
                    </Button>
                  )
                }
              />
            ))}
          </PanelRows>
        </Panel>
      )}
      <ListPanel
        title="Outages"
        action={
          canDeclare && (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() => setDeclaring("new")}
            >
              Add one
            </Button>
          )
        }
        filters={
          <FilterBar
            selects={[
              {
                key: "state",
                label: "State",
                value: state ?? ALL,
                options: STATES,
                onChange: (value) =>
                  setFilter("state", value === ALL ? null : value),
              },
            ]}
            canClear={Boolean(state)}
            onClear={() => setFilter("state", null)}
          />
        }
        loading={isPending}
        failed={isError && !data}
        onRetry={() => void refetch()}
        errorTitle="Outages could not be loaded"
        isEmpty={incidents.length === 0}
        empty={
          state ? (
            <NoResults
              title={state === "open" ? "None is open" : "None is finished yet"}
              onClear={() => setFilter("state", null)}
            />
          ) : (
            <EmptyState
              title="No outages"
              description="When we say our side broke, it shows here with what we did about it."
            />
          )
        }
        stale={isPlaceholderData}
        pagination={{
          page,
          pageSize: data?.pageSize ?? 20,
          total: data?.total ?? 0,
          onPageChange: setPage,
        }}
      >
        {incidents.map((incident) => (
          <ListRow
            roomy
            key={incident.id}
            title={<OutageTime incident={incident} />}
            detail={<IncidentFacts incident={incident} />}
            meta={<StatusBadge {...incidentState(incident)} />}
            actions={
              canDeclare &&
              !(incident.settledAt && incident.remedies.failed === 0) && (
                <Button
                  variant="outline"
                  onClick={() => setFinishing(incident)}
                >
                  Finish it
                </Button>
              )
            }
          />
        ))}
      </ListPanel>
      {!canDeclare && (
        <p className="px-1 text-[13px] text-muted-foreground">
          Only an admin can say there was an outage, because it refunds people.
        </p>
      )}
      {declaring && (
        <DeclareDialog
          start={declaring === "new" ? null : declaring}
          onClose={() => setDeclaring(null)}
        />
      )}
      {finishing && (
        <FinishDialog incident={finishing} onClose={() => setFinishing(null)} />
      )}
    </>
  );
}

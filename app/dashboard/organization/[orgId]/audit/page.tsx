"use client";

/**
 * Activity log: every change this reader's role may see, newest first. The
 * server scopes the rows, the filter values and the download the same way.
 */
import { use, useState } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import type { OrgAuditCategory } from "@prisma/client";

import {
  DateRangeMenu,
  dateRangeBounds,
  type DateRange,
} from "@/components/dashboard/DateRangeMenu";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Refreshing } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { downloadCsv } from "@/lib/csv/download-csv";
import { visibleAuditCategories } from "@/lib/enterprise/audit-visibility";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone, zoneLabel } from "@/lib/time/viewer-zone";

import { ActivityLogTabs } from "../PageTabs";
import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { ABOUT, aboutLabel, actionLabel } from "./log-words";

const ANY = "ALL";

type AuditRow = {
  id: string;
  category: OrgAuditCategory;
  description: string;
  createdAt: string;
  actor: { user: { name: string | null; email: string } } | null;
  actorKind?: "member" | "platform_admin" | "former_member" | "system";
};

type AuditResponse = { rows: AuditRow[]; nextCursor: string | null };

type FilterOptions = {
  people?: { id: string; name: string }[];
  actions?: { category: OrgAuditCategory; action: string }[];
};

async function read<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return (await res.json()) as T;
}

function who(row: AuditRow): string {
  if (row.actor) return row.actor.user.name ?? row.actor.user.email;
  if (row.actorKind === "platform_admin") return "Familiarise";
  if (row.actorKind === "former_member") return "A former member";
  return "Done automatically";
}

export default function AuditLogPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = use(params);
  const { zone } = useViewerZone();
  const { allowed } = useRequireOrgAccess(orgId, { permission: "audit.read" });
  const { can, role } = useOrgRole(orgId);
  const { toast } = useToast();

  const [search, setSearch] = useState("");
  const [about, setAbout] = useState(ANY);
  const [action, setAction] = useState(ANY);
  const [person, setPerson] = useState(ANY);
  const [range, setRange] = useState<DateRange>({ from: "", to: "" });
  // The cursors of the pages passed on the way to this one.
  const [cursors, setCursors] = useState<string[]>([]);

  const visible = visibleAuditCategories(
    role,
    ABOUT.flatMap((a) => a.categories),
  );
  const groups = ABOUT.filter((a) =>
    a.categories.some((c) => visible.includes(c)),
  );
  const picked = groups.find((a) => a.value === about)?.categories ?? null;

  const filters = new URLSearchParams();
  if (picked) filters.set("categories", picked.join(","));
  if (action !== ANY) filters.set("actions", action);
  if (person !== ANY) filters.set("actorOrgMembershipId", person);
  if (search.trim()) filters.set("q", search.trim());
  // Viewer-zone day bounds: the first day from its start, the last through its final millisecond.
  const { fromMs, toMs } = dateRangeBounds(range, zone);
  if (fromMs !== null) filters.set("from", new Date(fromMs).toISOString());
  if (toMs !== null) filters.set("to", new Date(toMs).toISOString());
  const isFiltered = filters.size > 0;
  const page = new URLSearchParams(filters);
  const cursor = cursors.at(-1);
  if (cursor) page.set("cursor", cursor);
  const query = page.toString();

  const log = useQuery({
    queryKey: ["org-audit-log", orgId, query],
    queryFn: () =>
      read<AuditResponse>(`/api/organizations/${orgId}/audit?${query}`),
    enabled: allowed,
    placeholderData: keepPreviousData,
  });
  const options = useQuery({
    queryKey: ["org-audit-options", orgId],
    queryFn: () =>
      read<FilterOptions>(`/api/organizations/${orgId}/audit?options=1`),
    enabled: allowed,
    staleTime: 60_000,
  });

  const download = useMutation({
    mutationFn: () =>
      downloadCsv(`/api/organizations/${orgId}/audit/export?${filters}`),
    onError: () =>
      toast({
        title: "Not downloaded",
        description: "Try again.",
        variant: "destructive",
      }),
  });

  if (!allowed) return null;

  /** A changed filter starts again from the newest page. */
  const change =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setCursors([]);
    };
  const clear = () => {
    setSearch("");
    setAbout(ANY);
    setAction(ANY);
    setPerson(ANY);
    setRange({ from: "", to: "" });
    setCursors([]);
  };
  const actions = (options.data?.actions ?? [])
    .filter((a) => !picked || picked.includes(a.category))
    .map((a) => ({ value: a.action, label: actionLabel(a.action) }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const data = log.data;
  const rows = data?.rows ?? [];

  const list = () => {
    if (log.isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load the log"
          description="This doesn’t mean nothing happened. Check your connection and try again."
          onRetry={() => void log.refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    if (rows.length === 0) {
      return isFiltered ? (
        <NoResults onClear={clear} />
      ) : (
        <EmptyState
          className="px-5"
          title="Nothing has changed yet"
          description="Invitations, programs, bills and settings show here as people change them."
        />
      );
    }
    return (
      <Refreshing when={log.isPlaceholderData}>
        <PanelRows>
          {rows.map((row) => (
            <PanelRow
              key={row.id}
              title={<span className="font-normal">{row.description}</span>}
              detail={[
                aboutLabel(row.category),
                `${formatInViewerZone(row.createdAt, zone, "d MMM yyyy, h:mm a")} ${zoneLabel(row.createdAt, zone)}`,
                who(row),
              ].join(" · ")}
            />
          ))}
        </PanelRows>
      </Refreshing>
    );
  };

  return (
    <>
      <DashboardHeader
        title="Activity log"
        description="Every change, who made it and when."
        actions={
          // The download is part of the people export; other roles only read.
          can("dataExports.people") && (
            <Button
              variant="outline"
              className="min-h-10"
              disabled={download.isPending}
              onClick={() => download.mutate()}
            >
              Download CSV
            </Button>
          )
        }
      />
      <ActivityLogTabs orgId={orgId} current="log" />
      <DashboardContent>
        <Panel>
          <FilterBar
            className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10 [&_input]:min-h-10"
            search={{
              label: "Search the log",
              value: search,
              onChange: change(setSearch),
            }}
            selects={[
              {
                key: "about",
                label: "About",
                value: about,
                options: [{ value: ANY, label: "Everything" }, ...groups],
                onChange: (v) => {
                  change(setAbout)(v);
                  setAction(ANY);
                },
              },
              {
                key: "action",
                label: "Action",
                value: action,
                options: [{ value: ANY, label: "Any action" }, ...actions],
                onChange: change(setAction),
              },
              {
                key: "person",
                label: "Who",
                value: person,
                options: [
                  { value: ANY, label: "Anyone" },
                  ...(options.data?.people ?? []).map((p) => ({
                    value: p.id,
                    label: p.name,
                  })),
                ],
                onChange: change(setPerson),
              },
            ]}
            onClear={clear}
            canClear={isFiltered}
          >
            <DateRangeMenu
              value={range}
              onChange={change(setRange)}
              zone={zone}
              direction="past"
            />
          </FilterBar>
          {options.isError && !options.data && data && (
            <p
              role="alert"
              className="border-b border-border px-4 py-2 text-sm text-muted-foreground sm:px-5"
            >
              We couldn’t load the people and actions to filter by.{" "}
              <button
                type="button"
                className="min-h-10 font-medium text-foreground underline underline-offset-4"
                onClick={() => void options.refetch()}
              >
                Try again
              </button>
            </p>
          )}
          {list()}
          {(cursors.length > 0 || data?.nextCursor) && (
            <nav
              aria-label="Pages"
              className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 sm:px-5"
            >
              <Button
                variant="outline"
                className="min-h-10"
                disabled={cursors.length === 0}
                onClick={() => setCursors((c) => c.slice(0, -1))}
              >
                Newer
              </Button>
              <span className="text-sm text-muted-foreground">
                Page {cursors.length + 1}
              </span>
              <Button
                variant="outline"
                className="min-h-10"
                disabled={!data?.nextCursor}
                onClick={() => {
                  const next = data?.nextCursor;
                  if (next) setCursors((c) => [...c, next]);
                }}
              >
                Older
              </Button>
            </nav>
          )}
        </Panel>
      </DashboardContent>
    </>
  );
}

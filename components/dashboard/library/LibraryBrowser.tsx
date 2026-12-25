"use client";

/**
 * The Library list: one page of bookings, each a panel, with search, type,
 * person, status, date and source filters, a sort and By appointment or By
 * type. Every value lives in the URL (`useListParams`) and is applied by the
 * server across all pages. All other work happens on the booking's page.
 */

import Link from "next/link";
import { useState, type ReactNode } from "react";
import {
  keepPreviousData,
  useQuery,
  type QueryKey,
} from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";

import { DateRangeMenu } from "@/components/dashboard/DateRangeMenu";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { FilterChips } from "@/components/dashboard/FilterChips";
import { Panel } from "@/components/dashboard/Panel";
import { Segmented } from "@/components/dashboard/Segmented";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  RecordingPlayerModal,
  type RecordingPlayerItem,
} from "@/components/recordings/RecordingPlayerModal";
import { RecordingTimelineCard } from "@/components/recordings/RecordingTimeline";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import {
  libraryStatusLabel,
  type LibrarySide,
} from "@/lib/documents/thread-copy";
import {
  LIBRARY_DOC_STATUSES,
  LIBRARY_KIND_PLURAL,
  LIBRARY_KINDS,
  LIBRARY_ORGANISE,
  LIBRARY_SORTS,
  libraryQueryString,
  type DocumentSource,
  type LibraryDocument,
  type LibraryGroup,
  type LibraryPage,
  type LibraryRecording,
  type LibraryRecordingPart,
  type LibrarySession,
  type LibrarySort,
} from "@/lib/library/library-query";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { DocumentBookingCard } from "./DocumentBookingCard";
import { LibrarySkeleton } from "./LibrarySkeleton";

type Artifact = "documents" | "recordings";
type LibraryFile = LibraryDocument | LibraryRecording;

/** The filters; `sort` and `organise` are settings, so they never count as filtering. */
const FILTERS = ["kind", "from", "to", "source", "person", "status"] as const;
const PARAM_KEYS = [...FILTERS, "sort", "organise"] as const;

const DOCUMENT_KINDS: ReadonlySet<string> = new Set([
  "CONSULTATION",
  "MENTORSHIP",
  "TRIAL",
]);
const ALL = "all";

export interface LibraryBrowserProps {
  artifact: Artifact;
  /** The read, without a query string; the browser appends its URL state. */
  endpoint: string;
  /** Fixed params sent on every read, e.g. `{ scope: "mine" }`. */
  fixedParams?: Record<string, string>;
  queryKey: readonly unknown[];
  /** The booking's Documents or Recordings page. */
  sessionHref: (appointmentId: string) => string;
  /** The booking itself, for a recordings card's "Open booking". */
  bookingHref: (appointmentId: string) => string;
  /** Recordings the viewer hosts get a Manage link to the booking's Recordings page. */
  hostActions?: boolean;
  /** Whose words the status filter uses; org views mix both sides. */
  side: LibrarySide;
  /** Documents only: the "Started by" filter's options. */
  sources?: DocumentSource[];
  /** The person filter's label ("Learner", "Expert" or "Person"). */
  personLabel: string;
  emptyDescription: string;
  /** Extra controls in the filter row (e.g. a sync action). */
  actions?: ReactNode;
}

export function toPlayerItem(
  part: LibraryRecordingPart,
  session: Pick<LibrarySession, "title" | "kind"> | null,
  href: string | null,
): RecordingPlayerItem {
  return {
    id: part.id,
    title: part.partLabel ? `${part.title} · ${part.partLabel}` : part.title,
    recordedAt: part.recordedAt,
    durationInMinutes: part.durationInMinutes,
    planTitle: session?.title ?? null,
    planType: session?.kind ?? null,
    appointmentHref: href,
  };
}

/** True when `key` is `base` plus a query string, i.e. the same list. */
function sameList(key: QueryKey, base: QueryKey) {
  return (
    key.length === base.length + 1 && base.every((part, i) => key[i] === part)
  );
}

/** The unfolded document: the newest one on the page that waits on the viewer. */
function firstToOpen(groups: LibraryGroup<LibraryDocument>[]): string | null {
  const waiting = groups
    .flatMap((g) => g.files)
    .filter((thread) => thread.needsYou)
    .sort((a, b) => b.latest.uploadedAt.localeCompare(a.latest.uploadedAt));
  return waiting[0]?.id ?? null;
}

function sortLabel(sort: LibrarySort, personLabel: string): string {
  if (sort === "newest") return "Newest first";
  return sort === "oldest" ? "Oldest first" : `${personLabel} name`;
}

export function LibraryBrowser({
  artifact,
  endpoint,
  fixedParams,
  queryKey,
  sessionHref,
  bookingHref,
  hostActions = false,
  side,
  sources,
  personLabel,
  emptyDescription,
  actions,
}: Readonly<LibraryBrowserProps>) {
  const [activeRecording, setActiveRecording] =
    useState<RecordingPlayerItem | null>(null);
  const list = useListParams({ filterKeys: PARAM_KEYS });
  const { q, page, filters } = list;
  const { zone } = useViewerZone();
  const docs = artifact === "documents";
  const organise =
    LIBRARY_ORGANISE.find((o) => o === filters.organise) ?? "appointment";
  const byType = organise === "type";

  const qs = libraryQueryString(fixedParams, { q, page, filters });

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: [...queryKey, qs],
    queryFn: async (): Promise<LibraryPage<LibraryFile>> => {
      const res = await fetch(qs ? `${endpoint}?${qs}` : endpoint);
      if (!res.ok) throw new Error(`Request failed: ${res.status}`);
      return res.json();
    },
    // Keep the last page only across this list's own page and filter changes;
    // another list's rows have a different shape.
    placeholderData: (previous, previousQuery) =>
      previousQuery && sameList(previousQuery.queryKey, queryKey)
        ? keepPreviousData(previous)
        : undefined,
  });

  // The Everyone read ignores text, person and source, so they never explain an empty list.
  const everyone = fixedParams?.scope === "everyone";
  const filtered =
    (!everyone && !!q) ||
    FILTERS.some(
      (k) =>
        !(everyone && (k === "source" || k === "person")) &&
        filters[k] !== null,
    );
  const noun = docs ? "documents" : "recordings";
  const clear = () =>
    list.setParams({
      q: "",
      filters: {
        kind: null,
        from: null,
        to: null,
        source: null,
        person: null,
        status: null,
      },
    });

  const manageLink = (session: LibrarySession) => (row: LibraryRecording) => {
    if (row.parts.length === 0) return null;
    return (
      <Button asChild variant="ghost" className="h-10">
        <Link
          href={`${sessionHref(session.appointmentId)}?slot=${row.slotOrdinal ?? ""}`}
          aria-label={`Manage ${row.title}`}
        >
          Manage
        </Link>
      </Button>
    );
  };

  const play = (
    part: LibraryRecordingPart,
    session: LibrarySession,
    slot: number | null,
  ) =>
    setActiveRecording(
      toPlayerItem(
        part,
        session,
        `${sessionHref(session.appointmentId)}${slot ? `?slot=${slot}` : ""}`,
      ),
    );

  const groups = data?.groups ?? [];
  const openThreadId = docs
    ? firstToOpen(groups as LibraryGroup<LibraryDocument>[])
    : null;
  const headingLevel = byType ? 3 : 2;

  const card = (group: LibraryGroup<LibraryFile>) => {
    const { session, timeline } = group;
    if (!docs && timeline) {
      const own =
        (session.bookingId ?? session.appointmentId) === session.appointmentId;
      return (
        <RecordingTimelineCard
          key={session.appointmentId}
          title={session.title}
          who={session.counterpartName}
          kind={session.kind}
          timeline={timeline}
          headingLevel={headingLevel}
          weekly={
            own && (session.kind === "CLASS" || session.kind === "MENTORSHIP")
          }
          latestFirst
          bookingHref={bookingHref(session.bookingId ?? session.appointmentId)}
          rows={group.files as LibraryRecording[]}
          manage={hostActions ? manageLink(session) : undefined}
          onPlay={(part, row) => play(part, session, row.slotOrdinal)}
        />
      );
    }
    return (
      <DocumentBookingCard
        key={session.appointmentId}
        // A recordings booking without a timeline is counts only: header, no rows.
        group={
          docs
            ? (group as LibraryGroup<LibraryDocument>)
            : { ...group, files: [] }
        }
        href={sessionHref(session.appointmentId)}
        openThreadId={openThreadId}
        headingLevel={headingLevel}
      />
    );
  };

  let body: ReactNode;
  if (error && !data) {
    body = (
      <ErrorState
        title={`Couldn't load ${noun}`}
        description="This is a loading problem, not an empty library."
        onRetry={() => void refetch()}
      />
    );
  } else if (isLoading && !data) {
    body = <LibrarySkeleton toolbar={false} />;
  } else if (groups.length === 0) {
    body = (
      <Panel>
        {filtered ? (
          <NoResults title={`No ${noun} match`} onClear={clear} />
        ) : (
          <EmptyState
            icon={FolderOpen}
            title={`No ${noun} yet`}
            description={emptyDescription}
          />
        )}
      </Panel>
    );
  } else if (byType) {
    body = LIBRARY_KINDS.map((kind) => {
      const ofKind = groups.filter((g) => g.session.kind === kind);
      return ofKind.length === 0 ? null : (
        <section key={kind} className="space-y-3">
          <h2 className="text-sm font-semibold text-foreground">
            {LIBRARY_KIND_PLURAL[kind]}
            <span className="ml-2 font-normal tabular-nums text-muted-foreground">
              {data?.typeCounts?.[kind] ?? ofKind.length}
            </span>
          </h2>
          {ofKind.map(card)}
        </section>
      );
    });
  } else {
    body = groups.map(card);
  }

  const people = data?.facets?.people ?? [];
  const chosenPerson = people.find((p) => p.id === filters.person)?.name;
  const sourceLabel = (source: DocumentSource): string => {
    if (source === "materials") return "Plan materials only";
    if (source === "mine") return "Started by you";
    return `Started by ${chosenPerson ?? `the ${source}`}`;
  };
  // The Everyone view names nobody, so it has no person order.
  const sorts = LIBRARY_SORTS.filter((s) => !(everyone && s === "person"));
  const selects = [
    ...(people.length > 0
      ? [
          {
            key: "person",
            label: personLabel,
            value: filters.person ?? ALL,
            options: [
              { value: ALL, label: `Every ${personLabel.toLowerCase()}` },
              ...people.map((p) => ({ value: p.id, label: p.name })),
            ],
            onChange: (v: string) =>
              list.setFilter("person", v === ALL ? null : v),
          },
        ]
      : []),
    ...(sources
      ? [
          {
            key: "source",
            label: "Started by",
            value: filters.source ?? ALL,
            options: [
              { value: ALL, label: "Started by anyone" },
              ...sources.map((s) => ({ value: s, label: sourceLabel(s) })),
            ],
            onChange: (v: string) =>
              list.setFilter("source", v === ALL ? null : v),
          },
        ]
      : []),
    {
      key: "sort",
      label: "Sort",
      value: sorts.find((s) => s === filters.sort) ?? "newest",
      options: sorts.map((s) => ({
        value: s,
        label: sortLabel(s, personLabel),
      })),
      onChange: (v: string) =>
        list.setFilter("sort", v === "newest" ? null : v),
    },
  ];

  return (
    <div className="space-y-4">
      {docs && (
        <Segmented
          label="Status"
          value={LIBRARY_DOC_STATUSES.find((s) => s === filters.status) ?? ALL}
          options={[
            { value: ALL, label: "All" },
            ...LIBRARY_DOC_STATUSES.map((s) => ({
              value: s,
              label: libraryStatusLabel(s, side),
            })),
          ]}
          onChange={(v) => list.setFilter("status", v === ALL ? null : v)}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <FilterChips
          label="Booking type"
          value={filters.kind ?? ALL}
          options={[
            { value: ALL, label: "All types" },
            ...LIBRARY_KINDS.filter((k) => !docs || DOCUMENT_KINDS.has(k)).map(
              (k) => ({ value: k, label: LIBRARY_KIND_PLURAL[k] }),
            ),
          ]}
          onChange={(v) => list.setFilter("kind", v === ALL ? null : v)}
          className="max-w-full"
        />
        <div className="flex items-center gap-2">
          <span className="text-sm text-muted-foreground" aria-hidden>
            Organise
          </span>
          <Segmented
            label="Organise"
            value={organise}
            options={[
              { value: "appointment", label: "By appointment" },
              { value: "type", label: "By type" },
            ]}
            onChange={(v) =>
              list.setFilter("organise", v === "appointment" ? null : v)
            }
          />
        </div>
      </div>
      <FilterBar
        search={
          everyone
            ? undefined
            : {
                label: `Search ${noun}`,
                placeholder: "Name, plan or file",
                value: q,
                onChange: list.setQ,
              }
        }
        selects={selects}
        onClear={clear}
        canClear={filtered}
      >
        <DateRangeMenu
          direction="past"
          zone={zone}
          value={{ from: filters.from ?? "", to: filters.to ?? "" }}
          onChange={(range) =>
            list.setParams({
              filters: { from: range.from || null, to: range.to || null },
            })
          }
        />
        {actions}
      </FilterBar>

      {data?.cappedAt && (
        <p className="text-[13px] text-muted-foreground">
          This list reads your {data.cappedAt} most recently created bookings.
          Search or filter to reach older ones.
        </p>
      )}

      {body}

      {data && data.total > data.pageSize && (
        <TablePagination
          page={page}
          pageSize={data.pageSize}
          total={data.total}
          onPageChange={list.setPage}
        />
      )}

      {!docs && (
        <RecordingPlayerModal
          open={Boolean(activeRecording)}
          onOpenChange={(open) => {
            if (!open) setActiveRecording(null);
          }}
          recording={activeRecording}
        />
      )}
    </div>
  );
}

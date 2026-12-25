"use client";

/**
 * One booking in the Documents library: a row per document thread that unfolds
 * into every version, then the plan's materials, which have no versions. An
 * organisation's Everyone view gets the same header with counts only.
 */

import Link from "next/link";
import { useId, useState } from "react";
import { ChevronRight, ExternalLink } from "lucide-react";

import { KindChip } from "@/components/dashboard/KindChip";
import { Panel, PanelLink } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { formatFileSize } from "@/lib/documents/document-utils";
import { VERSION_STATUS_CHIP } from "@/lib/documents/thread-copy";
import type {
  LibraryDocument,
  LibraryGroup,
  LibrarySession,
  LibraryThreadVersion,
} from "@/lib/library/library-query";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { cn } from "@/utils/tailwind";

function useDay() {
  const format = useZonedFormat();
  return (iso: string | null) => (iso ? format(iso, "d MMM yyyy") : "—");
}

/** A file opened in a new tab, as a button-sized link. */
function OpenLink({
  href,
  label,
  text,
  variant = "ghost",
}: Readonly<{
  href: string;
  label: string;
  text: string;
  variant?: "ghost" | "outline";
}>) {
  return (
    <Button asChild variant={variant} className="h-10 gap-2 whitespace-nowrap">
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${label} (opens in a new tab)`}
      >
        {text}
        <ExternalLink className="h-4 w-4" aria-hidden />
      </a>
    </Button>
  );
}

function versionChip(version: LibraryThreadVersion) {
  if (version.reviewStatus) return VERSION_STATUS_CHIP[version.reviewStatus];
  if (!version.isExpertReply) {
    return { label: "Shared", tone: "neutral" as const };
  }
  return {
    label: version.uploadedBy === "You" ? "Your reply" : "Expert reply",
    tone: "neutral" as const,
  };
}

function VersionItem({
  thread,
  version,
}: Readonly<{ thread: LibraryDocument; version: LibraryThreadVersion }>) {
  const day = useDay();
  const chip = versionChip(version);
  const latest = version.id === thread.latest.id && thread.versionCount > 1;
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-1 border-b border-border py-2.5 text-sm last:border-0">
      <p className="w-20 shrink-0 font-medium text-foreground">
        Version {version.versionNo}
        {latest && (
          <span className="block text-xs font-normal text-muted-foreground">
            Latest
          </span>
        )}
      </p>
      <div className="min-w-0 flex-1 basis-52">
        <p className="break-words text-foreground">{version.originalName}</p>
        <p className="text-[13px] text-muted-foreground">
          Added by {version.uploadedBy === "You" ? "you" : version.uploadedBy},{" "}
          {day(version.uploadedAt)}
        </p>
        {version.reviewNotesExcerpt && (
          <p className="mt-1 break-words text-[13px] text-foreground/80">
            {thread.noteBy}: {version.reviewNotesExcerpt}
          </p>
        )}
      </div>
      <StatusBadge label={chip.label} tone={chip.tone} size="sm" />
      <OpenLink
        href={version.url}
        label={`Open v${version.versionNo} of ${thread.title}`}
        text="Open"
      />
    </li>
  );
}

const ACTION_LABEL = {
  review: "Review",
  upload_version: "Upload new version",
} as const;

function ThreadItem({
  thread,
  workspaceHref,
  startOpen,
}: Readonly<{
  thread: LibraryDocument;
  /** The booking's Documents page. */
  workspaceHref: string;
  startOpen: boolean;
}>) {
  const versionsId = useId();
  const day = useDay();
  const [open, setOpen] = useState(startOpen);
  const by = thread.startedBy === "You" ? "you" : thread.startedBy;
  const count = `${thread.versionCount} version${thread.versionCount === 1 ? "" : "s"}`;
  return (
    <li>
      <div className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 sm:px-5">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={versionsId}
          onClick={() => setOpen(!open)}
          className="flex min-h-10 min-w-0 flex-1 basis-56 items-start gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight
            className={cn(
              "mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
            aria-hidden
          />
          <span className="min-w-0 break-words">
            <span className="block text-sm font-medium text-foreground">
              {thread.title}
            </span>
            <span className="block text-[13px] text-muted-foreground">
              {count} · started by {by} · updated{" "}
              {day(thread.latest.uploadedAt)}
            </span>
            {thread.latest.originalName !== thread.title && (
              <span className="block text-[13px] text-muted-foreground">
                Latest: {thread.latest.originalName}
              </span>
            )}
          </span>
        </button>
        <span className="flex flex-wrap items-center gap-1">
          <StatusBadge
            label={thread.chip.label}
            tone={thread.chip.tone}
            size="sm"
          />
          {thread.removalRequested && (
            <StatusBadge label="Removal requested" tone="warning" size="sm" />
          )}
        </span>
        {thread.action ? (
          <Button asChild className="h-10 whitespace-nowrap">
            <Link
              href={`${workspaceHref}?thread=${thread.id}`}
              aria-label={`${ACTION_LABEL[thread.action]}: ${thread.title}`}
            >
              {ACTION_LABEL[thread.action]}
            </Link>
          </Button>
        ) : (
          <OpenLink
            href={thread.latest.url}
            label={`Open latest version of ${thread.title}`}
            text="Open latest"
            variant="outline"
          />
        )}
      </div>
      <ol
        id={versionsId}
        hidden={!open}
        aria-label={`Versions of ${thread.title}, newest first`}
        className="border-t border-border bg-muted/40 px-4 py-1 sm:px-5"
      >
        {thread.versions.map((version) => (
          <VersionItem key={version.id} thread={thread} version={version} />
        ))}
      </ol>
    </li>
  );
}

function summaryText(group: LibraryGroup<unknown>): string | null {
  const s = group.summary;
  if (s?.documents) {
    return `${s.documents.threads} documents · ${s.documents.open} open · ${s.documents.done} done`;
  }
  if (s?.recordings) {
    const noun = s.recordings.count === 1 ? "recording" : "recordings";
    return `${s.recordings.count} ${noun} · ${s.recordings.minutes} min`;
  }
  return null;
}

/** "Started 7 Sept 2026 · 6 sessions". */
function sessionLine(
  session: LibrarySession,
  day: (iso: string | null) => string,
): string {
  const date =
    session.kind === "MENTORSHIP" && session.startsAt
      ? `Started ${day(session.startsAt)}`
      : day(session.startsAt);
  const count =
    session.sessionCount && session.sessionCount > 1
      ? `${session.sessionCount} sessions`
      : null;
  return [date, count].filter(Boolean).join(" · ");
}

export function DocumentBookingCard({
  group,
  href,
  openThreadId,
  headingLevel = 2,
}: Readonly<{
  group: LibraryGroup<LibraryDocument>;
  /** The booking's Documents page. */
  href: string;
  /** The thread that starts unfolded, when it is on this booking. */
  openThreadId?: string | null;
  headingLevel?: 2 | 3;
}>) {
  const bodyId = useId();
  const day = useDay();
  const [open, setOpen] = useState(true);
  const { session } = group;
  const materials = group.materials ?? [];
  const hasRows = group.files.length > 0 || materials.length > 0;
  const Heading = headingLevel === 3 ? "h3" : "h2";
  const facts = [
    session.counterpartName,
    sessionLine(session, day),
    summaryText(group),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Panel>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 basis-60 items-start gap-1">
          {hasRows && (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={bodyId}
              aria-label={`${open ? "Hide" : "Show"} the documents of ${session.title}`}
              onClick={() => setOpen(!open)}
              className="-ml-2 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRight
                className={cn(
                  "h-4 w-4 transition-transform",
                  open && "rotate-90",
                )}
                aria-hidden
              />
            </button>
          )}
          <div className="min-w-0 py-1">
            <div className="flex flex-wrap items-center gap-2">
              <Heading className="min-w-0 break-words font-semibold text-foreground">
                {session.title}
              </Heading>
              <KindChip kind={session.kind} />
            </div>
            <p className="text-[13px] text-muted-foreground">{facts}</p>
          </div>
        </div>
        {hasRows && <PanelLink href={href}>Open documents</PanelLink>}
      </div>
      {hasRows && (
        <ul
          id={bodyId}
          hidden={!open}
          className="divide-y divide-border border-t border-border"
        >
          {group.files.map((thread) => (
            <ThreadItem
              key={thread.id}
              thread={thread}
              workspaceHref={href}
              startOpen={thread.id === openThreadId}
            />
          ))}
          {materials.map((material) => (
            <li
              key={material.id}
              className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 sm:px-5"
            >
              <div className="min-w-0 flex-1 basis-56">
                <p className="break-words text-sm font-medium text-foreground">
                  {material.title}
                </p>
                <p className="text-[13px] text-muted-foreground">
                  Plan material · {material.fileType} ·{" "}
                  {formatFileSize(material.fileSize)} · no versions
                </p>
              </div>
              <OpenLink
                href={material.url}
                label={`Open ${material.title}`}
                text="Open"
                variant="outline"
              />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

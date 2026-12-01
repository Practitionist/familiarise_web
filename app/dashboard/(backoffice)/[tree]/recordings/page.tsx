import type {
  MultipartUploadPurpose,
  MultipartUploadStatus,
  RecordingOrigin,
  RecordingRemovalReason,
  RecordingStatus,
  RecordingStorageType,
} from "@prisma/client";
import type { Metadata } from "next";

import { BookingCell } from "@/components/dashboard/backoffice/BookingCell";
import { ListFilterForm } from "@/components/dashboard/backoffice/ListFilterForm";
import { ListPager } from "@/components/dashboard/backoffice/ListPager";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { RefusedOrphanPagesPanel } from "@/components/dashboard/backoffice/recordings/RefusedOrphanPagesPanel";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { requireBackofficePage } from "@/lib/auth-guard";
import { pageNumberSchema } from "@/lib/backoffice/list-paging";
import {
  readRecordings,
  readUploadSessions,
  recordingFiltersSchema,
  RECORDINGS_PAGE_SIZE,
  UPLOAD_SESSIONS_PAGE_SIZE,
  uploadListParamsSchema,
  type BackofficeUploadSession,
  type RecordingAttention,
} from "@/lib/backoffice/recordings-read";
import { can } from "@/lib/backoffice/capability";
import {
  ORPHAN_DELETE_SURFACE,
  refusedOrphanCursors,
} from "@/lib/backoffice/refused-orphan-pages";
import { formatFileSize } from "@/lib/documents/document-utils";
import { reportSentryError } from "@/lib/observability/report";
import { keptUntilText } from "@/lib/stream/recording-copy";
import { auditOperatorRecordingAccess } from "@/lib/stream/recording-operator-access";
import { OperatorTimeStack } from "@/lib/time/operator-time";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import type { Tone } from "@/lib/ui/tone";

export const metadata: Metadata = { title: "Recordings — Familiarise" };

const STATUS: Record<RecordingStatus, { label: string; tone: Tone }> = {
  RECORDING: { label: "Recording", tone: "info" },
  PROCESSING: { label: "Processing", tone: "info" },
  READY: { label: "Ready, not copied", tone: "caution" },
  TRANSFERRING: { label: "Copying", tone: "info" },
  AVAILABLE: { label: "Copied", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
  EXPIRED: { label: "Removed", tone: "neutral" },
};
const STORAGE: Record<RecordingStorageType, string> = {
  STREAM_S3: "Stream",
  PLATFORM: "Ours (R2)",
};
const ORIGIN: Record<RecordingOrigin, string> = {
  STREAM: "Live",
  UPLOAD: "Uploaded",
};
const REMOVED: Record<RecordingRemovalReason, string> = {
  EXPERT_DELETED: "Deleted by the expert",
  RETENTION: "Retention",
  DECLINED: "Consent declined",
  COPY_LAPSED: "Stream copy lapsed",
  SUPPORT_ACTION: "Support",
  ORG_ACTION: "Organisation",
};
const ATTENTION: Record<RecordingAttention, string> = {
  FAILED: "Failed",
  COPY_EXPIRING: "Stream copy expires within 3 days",
  NEAR_ATTEMPT_CAP: "Copy attempts near the cap",
};
const PURPOSE: Record<MultipartUploadPurpose, string> = {
  SESSION_RECORDING: "Session recording",
  PRODUCT_ASSET: "Product file",
};
const UPLOAD_STATUS: Record<
  MultipartUploadStatus,
  { label: string; tone: Tone }
> = {
  OPEN: { label: "Uploading", tone: "info" },
  ASSEMBLED: { label: "Checking", tone: "info" },
  DONE: { label: "Done", tone: "success" },
  REJECTED: { label: "Rejected", tone: "critical" },
  ABORTED: { label: "Aborted", tone: "neutral" },
};

const options = (labels: Readonly<Record<string, string>>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));
const STATUS_OPTIONS = Object.entries(STATUS).map(([value, s]) => ({
  value,
  label: s.label,
}));

const day = (iso: string) => formatOperatorInstant(iso, "date");
const size = (bytes: number | null) =>
  bytes && bytes > 0 ? formatFileSize(bytes) : "—";
const pageText = (page: number) => (page > 1 ? String(page) : undefined);

function UploadTable({
  rows,
  empty,
}: Readonly<{ rows: BackofficeUploadSession[]; empty: string }>) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>File</TableHead>
          <TableHead>For</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Uploader</TableHead>
          <TableHead>Size</TableHead>
          <TableHead>Started</TableHead>
          <TableHead>Expires</TableHead>
          <TableHead>Reject reason</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length === 0 ? (
          <TableRow>
            <TableCell colSpan={8} className="text-muted-foreground">
              {empty}
            </TableCell>
          </TableRow>
        ) : null}
        {rows.map((u) => (
          <TableRow key={u.id}>
            <TableCell className="[overflow-wrap:anywhere]">
              {u.originalName}
            </TableCell>
            <TableCell>{PURPOSE[u.purpose]}</TableCell>
            <TableCell>
              <StatusBadge {...UPLOAD_STATUS[u.status]} />
            </TableCell>
            <TableCell>
              <PersonCell person={u.uploader} />
            </TableCell>
            <TableCell>{size(u.sizeBytes)}</TableCell>
            <TableCell>
              <OperatorTimeStack value={u.createdAt} />
            </TableCell>
            <TableCell>
              <OperatorTimeStack value={u.expiresAt} />
            </TableCell>
            <TableCell>{u.rejectReason ?? "—"}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** The state of every recording and upload session, read-only, and the refused bucket pages' review; playback stays on the audited route. */
export default async function BackofficeRecordingsPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ tree: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { session, cap } = await requireBackofficePage(
    "recordings.read",
    (await params).tree,
  );
  const sp = await searchParams;
  const filters = recordingFiltersSchema.parse(sp);
  const page = pageNumberSchema.parse(
    Array.isArray(sp.page) ? sp.page[0] : sp.page,
  );
  const uploadParams = uploadListParamsSchema.parse(sp);
  const now = new Date();
  const { rows, total } = await readRecordings({ filters, page }, now);
  const uploads = await readUploadSessions(uploadParams, now);
  // Every tenant with a row in view sees the read, and the platform trail records it, before anything renders.
  await auditOperatorRecordingAccess({
    actorUserId: session.user.id,
    actorRole: String(cap.role),
    surface: "backoffice.recordings",
    played: false,
    organizationIds: [
      ...rows,
      ...uploads.live.rows,
      ...uploads.settled.rows,
    ].flatMap((r) => (r.organizationId ? [r.organizationId] : [])),
  });
  // Only the review degrades on an unreadable checkpoint; the lists and their audit above stay fail-closed.
  const refusedPages = await refusedOrphanCursors().catch((error: unknown) => {
    reportSentryError(error, {
      subsystem: "stream",
      op: "recording-orphans.checkpoint",
    });
    return null;
  });
  const here = `${cap.basePath}/recordings`;
  // Every list's filters and page, so paging one list keeps the others where they are.
  const state = {
    status: filters.status,
    storage: filters.storage,
    origin: filters.origin,
    attention: filters.attention ? "1" : undefined,
    purpose: uploadParams.purpose,
    page: pageText(page),
    livePage: pageText(uploadParams.livePage),
    settledPage: pageText(uploadParams.settledPage),
  };
  const queryWithout = (param: keyof typeof state) => ({
    ...state,
    [param]: undefined,
  });
  // Each filter form keeps the other lists' filters and pages, and restarts only its own lists at page 1.
  const recordingQuery = {
    status: state.status,
    storage: state.storage,
    origin: state.origin,
    attention: state.attention,
    page: state.page,
  };
  const uploadQuery = {
    purpose: state.purpose,
    livePage: state.livePage,
    settledPage: state.settledPage,
  };

  return (
    <>
      <PageHeader
        title="Recordings"
        description="Every session recording, newest first, and the upload sessions in flight. No recording can be changed or played here."
      />
      <DashboardContent>
        {refusedPages === null ? (
          <p role="alert" className="mb-6 text-sm text-destructive">
            The bucket pages the sweep refused could not be read. Reload to try
            again.
          </p>
        ) : null}
        {refusedPages && refusedPages.length > 0 ? (
          <RefusedOrphanPagesPanel
            canDelete={can(cap, ORPHAN_DELETE_SURFACE)}
          />
        ) : null}
        <ListFilterForm
          action={here}
          keep={uploadQuery}
          selects={[
            {
              name: "status",
              label: "Status",
              value: filters.status,
              options: STATUS_OPTIONS,
            },
            {
              name: "storage",
              label: "Storage",
              value: filters.storage,
              options: options(STORAGE),
            },
            {
              name: "origin",
              label: "Origin",
              value: filters.origin,
              options: options(ORIGIN),
            },
          ]}
          flags={[
            {
              name: "attention",
              label: "Needs attention",
              checked: filters.attention,
            },
          ]}
        />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Session</TableHead>
              <TableHead>Host</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Storage</TableHead>
              <TableHead>Origin</TableHead>
              <TableHead>Size</TableHead>
              <TableHead>Length</TableHead>
              <TableHead>Copy attempts</TableHead>
              <TableHead>Stream copy expires</TableHead>
              <TableHead>Kept until</TableHead>
              <TableHead>Removed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={11} className="text-muted-foreground">
                  No recordings match.
                </TableCell>
              </TableRow>
            ) : null}
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>
                  <BookingCell booking={row.session} basePath={cap.basePath} />
                  <div className="mt-1 text-xs text-muted-foreground">
                    <OperatorTimeStack value={row.sessionAt} />
                    {row.organizationName ? (
                      <span>{row.organizationName}</span>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell>
                  {row.host ? <PersonCell person={row.host} /> : "—"}
                </TableCell>
                <TableCell>
                  <StatusBadge {...STATUS[row.status]} />
                  {row.attention ? (
                    <div className="mt-1 text-xs text-destructive">
                      {ATTENTION[row.attention]}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>{STORAGE[row.storageType]}</TableCell>
                <TableCell>{ORIGIN[row.origin]}</TableCell>
                <TableCell>{size(row.sizeBytes)}</TableCell>
                <TableCell>{row.durationMinutes} min</TableCell>
                <TableCell>
                  {row.transferAttempts}
                  {row.lastTransferError ? (
                    <div className="max-w-56 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {row.lastTransferError}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>
                  <OperatorTimeStack value={row.streamCopyExpiresAt} />
                </TableCell>
                <TableCell>
                  {keptUntilText(row.keptUntil, day) ?? "—"}
                </TableCell>
                <TableCell>
                  {row.removalReason ? REMOVED[row.removalReason] : "—"}
                  {row.removedAt ? (
                    <div className="text-xs text-muted-foreground">
                      <OperatorTimeStack value={row.removedAt} />
                    </div>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <ListPager
          base={here}
          query={queryWithout("page")}
          page={page}
          total={total}
          pageSize={RECORDINGS_PAGE_SIZE}
        />

        <Section
          title="Upload sessions"
          description="Live uploads, oldest first, and the uploads that settled in the last 7 days, the most recently settled first."
          className="mt-8"
        >
          <ListFilterForm
            action={here}
            keep={recordingQuery}
            selects={[
              {
                name: "purpose",
                label: "For",
                value: uploadParams.purpose,
                options: options(PURPOSE),
              },
            ]}
            flags={[]}
          />
          <Section
            title="Live uploads"
            description="Still uploading or being checked."
          >
            <UploadTable rows={uploads.live.rows} empty="No live uploads." />
            <ListPager
              base={here}
              query={queryWithout("livePage")}
              page={uploads.live.page}
              total={uploads.live.total}
              pageSize={UPLOAD_SESSIONS_PAGE_SIZE}
              param="livePage"
            />
          </Section>
          <Section
            title="Recently settled"
            description="Done, rejected or aborted in the last 7 days."
            className="mt-6"
          >
            <UploadTable
              rows={uploads.settled.rows}
              empty="No uploads settled in the last 7 days."
            />
            <ListPager
              base={here}
              query={queryWithout("settledPage")}
              page={uploads.settled.page}
              total={uploads.settled.total}
              pageSize={UPLOAD_SESSIONS_PAGE_SIZE}
              param="settledPage"
            />
          </Section>
        </Section>
      </DashboardContent>
    </>
  );
}

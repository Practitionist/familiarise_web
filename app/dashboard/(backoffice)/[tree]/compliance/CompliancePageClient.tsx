"use client";

import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { useSearchParams } from "next/navigation";
import { useId, useState } from "react";
import * as z from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { UrlTabs } from "@/components/dashboard/UrlTabs";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { BREACH_REPORTING_DEADLINE_HOURS } from "@/lib/backoffice/queue-predicates";
import {
  EMAIL_REPLAY_EXPLANATIONS,
  emailReplayRefusalSchema,
} from "@/lib/email/replay-policy";
import { OperatorTime } from "@/lib/time/operator-time";
import {
  fromOperatorWallTime,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";
import {
  BREACH_NOTICE_CHANNELS,
  BREACH_NOTICE_CHANNEL_LABEL,
  BREACH_STEPS,
  type BreachNoticeChannel,
  type BreachStep,
} from "@/schemas/backoffice/data-breach";
import { GstRegisterDownload } from "./GstRegisterDownload";

const PAGE_SIZE = 20;

/** A compliance list page: its rows, the total behind them, and where it is. */
export const pageOf = <T extends z.ZodTypeAny>(row: T) =>
  z.object({
    data: z.array(row),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  });

async function getPage<T extends z.ZodTypeAny>(
  url: string,
  row: T,
  page: number,
) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}page=${page}&limit=${PAGE_SIZE}`);
  return readListBody(res, pageOf(row), "Failed to load");
}

function Pager({
  page,
  total,
  onPageChange,
}: Readonly<{
  page: number;
  total: number | undefined;
  onPageChange: (page: number) => void;
}>) {
  return (
    <TablePagination
      className="pt-2"
      page={page}
      pageSize={PAGE_SIZE}
      total={total ?? 0}
      onPageChange={onPageChange}
    />
  );
}

async function postJson(
  url: string,
  body?: Record<string, unknown>,
  method: "POST" | "PATCH" = "POST",
) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(json.error ?? "That did not go through.");
}

const ago = (iso: string) =>
  formatDistanceToNow(new Date(iso), { addSuffix: true });

function useInvalidate() {
  const queryClient = useQueryClient();
  return (key: string) => {
    void queryClient.invalidateQueries({ queryKey: [key] });
    void queryClient.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
  };
}

// ── Open work or history ────────────────────────────────────────────────

/** A queue tab opens on what the nav badge counts; History is everything decided. */
type QueueView = "open" | "history";
const QUEUE_VIEWS: { value: QueueView; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "history", label: "History" },
];
/** The list routes' `open` parameter for each view. */
const QUEUE_VIEW_PARAM: Record<QueueView, "1" | "0"> = {
  open: "1",
  history: "0",
};

function QueueViewFilter({
  view,
  onChange,
}: Readonly<{ view: QueueView; onChange: (view: QueueView) => void }>) {
  return (
    <FilterBar
      selects={[
        {
          key: "view",
          label: "Show",
          value: view,
          options: QUEUE_VIEWS,
          onChange: (value) =>
            onChange(value === "history" ? "history" : "open"),
        },
      ]}
    />
  );
}

// ── Erasure requests ────────────────────────────────────────────────────

export const erasureSchema = z.object({
  id: z.string(),
  status: z.string(),
  requestedAt: z.string(),
  reason: z.string().nullable(),
  owedSteps: z.array(z.string()),
  /** The account holder deleted their own account; nothing waits on an admin. */
  selfService: z.boolean(),
  /** Null once the account row has been removed. */
  user: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string(),
    })
    .nullable(),
});
type Erasure = z.infer<typeof erasureSchema>;

const ERASURE_TONE: Record<string, Tone> = {
  PENDING: "warning",
  IN_PROGRESS: "info",
  COMPLETED: "success",
  REJECTED: "neutral",
};

function ErasureTab() {
  const invalidate = useInvalidate();
  const [view, setView] = useState<QueueView>("open");
  const [page, setPage] = useState(1);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["compliance-erasure", view, page],
    queryFn: () =>
      getPage(
        `/api/admin/erasure-requests?open=${QUEUE_VIEW_PARAM[view]}`,
        erasureSchema,
        page,
      ),
    placeholderData: keepPreviousData,
  });
  const open = (e: Erasure) =>
    e.status === "PENDING" || e.status === "IN_PROGRESS";
  const gaveUp = (e: Erasure) =>
    e.owedSteps.some((step) => step.includes("(DEAD_LETTER)"));
  const columns: ResponsiveColumn<Erasure>[] = [
    {
      key: "user",
      header: "Person",
      primary: true,
      cell: (e) =>
        e.user ? (
          <PersonCell person={e.user} />
        ) : (
          <span className="text-muted-foreground">Account removed</span>
        ),
    },
    {
      key: "status",
      header: "Status",
      cell: (e) => (
        <div>
          <StatusBadge
            label={humanizeEnum(e.status)}
            tone={ERASURE_TONE[e.status] ?? "neutral"}
          />
          {e.selfService && (
            <p className="mt-1 text-xs text-muted-foreground">
              Deleted by the account holder
              {open(e) &&
                (gaveUp(e)
                  ? "; a step stopped retrying"
                  : "; finishing on its own")}
            </p>
          )}
          {open(e) && e.owedSteps.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
              {e.owedSteps.map((step) => (
                <li key={step}>Waiting on {step}</li>
              ))}
            </ul>
          )}
        </div>
      ),
    },
    // No statutory erasure deadline is encoded anywhere yet, so the page
    // shows how long a request has been open instead of inventing one.
    {
      key: "age",
      header: "Requested",
      cell: (e) => (
        <div>
          <p>{ago(e.requestedAt)}</p>
          <OperatorTime
            value={e.requestedAt}
            className="text-xs text-muted-foreground"
          />
        </div>
      ),
    },
  ];
  return (
    <div className="space-y-2">
      <ResponsiveTable<Erasure>
        columns={columns}
        rows={data?.data ?? []}
        getRowId={(e) => e.id}
        isLoading={isLoading && !data}
        error={error && !data ? error : undefined}
        onRetry={() => void refetch()}
        toolbar={
          <QueueViewFilter
            view={view}
            onChange={(next) => {
              setView(next);
              setPage(1);
            }}
          />
        }
        rowActions={(e) =>
          open(e) && e.user ? (
            <div className="flex gap-2">
              <ConfirmDialog
                trigger={
                  <Button size="sm">
                    {e.selfService ? "Retry now" : "Process"}
                  </Button>
                }
                {...(e.selfService
                  ? {
                      title: "Retry what is still owed?",
                      description:
                        "Their personal data is already scrubbed. This asks each service again and restarts any step that stopped retrying.",
                      confirmLabel: "Retry",
                    }
                  : {
                      title: `Erase ${e.user.email}?`,
                      description:
                        "Their personal data is scrubbed for good. Refused while money is still moving for them or they still hold a live booking.",
                      confirmLabel: "Erase",
                      tone: "destructive" as const,
                      requireTyped: "ERASE",
                    })}
                onConfirm={async () => {
                  await postJson(`/api/admin/erasure-requests/${e.id}/process`);
                  invalidate("compliance-erasure");
                }}
              />
              {!e.selfService && e.status === "PENDING" && (
                <ConfirmDialog
                  trigger={
                    <Button size="sm" variant="outline">
                      Reject
                    </Button>
                  }
                  title="Reject this erasure request?"
                  description="The reason is stored on the request; the law allows a refusal only on a lawful ground."
                  confirmLabel="Reject"
                  requireReason={{ label: "Lawful ground for refusing" }}
                  onConfirm={async ({ reason }) => {
                    await postJson(
                      `/api/admin/erasure-requests/${e.id}/reject`,
                      {
                        reason,
                      },
                    );
                    invalidate("compliance-erasure");
                  }}
                />
              )}
            </div>
          ) : null
        }
        empty={
          <p className="py-10 text-center text-sm text-muted-foreground">
            {view === "open"
              ? "No open erasure requests."
              : "No decided erasure requests."}
          </p>
        }
      />
      <Pager page={page} total={data?.total} onPageChange={setPage} />
    </div>
  );
}

// ── Data breaches ───────────────────────────────────────────────────────

export const breachSchema = z.object({
  id: z.string(),
  detectedAt: z.string(),
  boardInitialNoticeAt: z.string().nullable(),
  reportedAt: z.string().nullable(),
  rootCause: z.string(),
  dpbReference: z.string().nullable(),
  principalsNotifiedAt: z.string().nullable(),
  principalNotificationChannel: z.string().nullable(),
  affectedCount: z.number().int().nonnegative(),
});
type Breach = z.infer<typeof breachSchema>;

const HOUR_MS = 3_600_000;

const noticeChannelLabel = (value: string) => {
  const known = BREACH_NOTICE_CHANNELS.find((c) => c === value);
  return known ? BREACH_NOTICE_CHANNEL_LABEL[known] : humanizeEnum(value);
};

/** The Board's detailed report: filed, or how far it is from its 72-hour deadline. */
function reportDeadline(b: Breach) {
  if (b.reportedAt) {
    return <StatusBadge label="Report filed" tone="success" />;
  }
  const due =
    new Date(b.detectedAt).getTime() +
    BREACH_REPORTING_DEADLINE_HOURS * HOUR_MS;
  const when = formatDistanceToNow(due, { addSuffix: true });
  return due < Date.now() ? (
    <StatusBadge label={`Overdue, was due ${when}`} tone="critical" />
  ) : (
    <StatusBadge label={`Report due ${when}`} tone="warning" />
  );
}

/** When each of a breach's three duties was done; null while it is open. */
const stepTime = (b: Breach, step: BreachStep): string | null =>
  ({
    "board-notice": b.boardInitialNoticeAt,
    "board-report": b.reportedAt,
    people: b.principalsNotifiedAt,
  })[step];

const STEP_COPY: Record<
  BreachStep,
  { button: string; title: string; reasonLabel: string }
> = {
  "board-notice": {
    button: "Record first notice",
    title: "Record the first notice to the Data Protection Board",
    reasonLabel: "Note for the audit log",
  },
  "board-report": {
    button: "Record detailed report",
    title: "Record the detailed report to the Data Protection Board",
    reasonLabel: "Note for the audit log",
  },
  people: {
    button: "Record notice to people",
    title: "Record the notice to the affected people",
    reasonLabel: "What they were told",
  },
};

/** An IST date and time, to the second. */
function WallTimeField({
  id,
  label,
  value,
  onChange,
}: Readonly<{
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}>) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="datetime-local"
        step={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** Records one of a breach's three duties; each is recorded once. */
function RecordBreachStep({
  breach,
  step,
  onRecorded,
}: Readonly<{
  breach: Breach;
  step: BreachStep;
  onRecorded: () => void;
}>) {
  const [wallTime, setWallTime] = useState("");
  const [reference, setReference] = useState(breach.dpbReference ?? "");
  const [channel, setChannel] = useState<BreachNoticeChannel>("EMAIL");
  const fieldId = useId();
  const copy = STEP_COPY[step];
  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" size="sm">
          {copy.button}
        </Button>
      }
      title={copy.title}
      description="This is recorded once and cannot be changed afterwards."
      confirmLabel="Record"
      requireReason={{ label: copy.reasonLabel, minLength: 5 }}
      onConfirm={async ({ reason }) => {
        const notifiedAt = fromOperatorWallTime(wallTime);
        if (!notifiedAt) {
          throw new Error("Enter the date and time it was given.");
        }
        const dpbReference = reference.trim();
        if (step === "board-report" && !dpbReference) {
          throw new Error("Enter the Board's acknowledgement reference.");
        }
        const boardDetail = dpbReference ? { dpbReference } : {};
        const detail =
          step === "people" ? { channel, note: reason } : boardDetail;
        await postJson(
          `/api/admin/data-breaches/${breach.id}`,
          { step, notifiedAt: notifiedAt.toISOString(), reason, ...detail },
          "PATCH",
        );
        onRecorded();
      }}
    >
      <div className="space-y-3">
        <WallTimeField
          id={`${fieldId}-at`}
          label="Given at (IST)"
          value={wallTime}
          onChange={setWallTime}
        />
        {step === "people" ? (
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-channel`}>How they were told</Label>
            <Select
              value={channel}
              onValueChange={(value) => {
                const next = BREACH_NOTICE_CHANNELS.find((c) => c === value);
                if (next) setChannel(next);
              }}
            >
              <SelectTrigger id={`${fieldId}-channel`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BREACH_NOTICE_CHANNELS.map((c) => (
                  <SelectItem key={c} value={c}>
                    {BREACH_NOTICE_CHANNEL_LABEL[c]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-ref`}>
              {step === "board-report"
                ? "Board reference"
                : "Board reference, if one was given"}
            </Label>
            <Input
              id={`${fieldId}-ref`}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="The acknowledgement number the Board gave"
            />
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}

const stamp = (iso: string | null) =>
  iso ? <OperatorTime value={iso} /> : "Not yet";

/** The breach table's columns; `highlight` is the row an alert email linked to. */
function breachColumns(
  highlight: string | null,
  onRecorded: () => void,
): ResponsiveColumn<Breach>[] {
  return [
    {
      key: "cause",
      header: "Breach",
      primary: true,
      cell: (b) => (
        <div>
          <p className={b.id === highlight ? "font-semibold" : "font-medium"}>
            {b.rootCause.slice(0, 80)}
          </p>
          <p className="text-xs text-muted-foreground">
            Aware <OperatorTime value={b.detectedAt} /> ({ago(b.detectedAt)}) ·{" "}
            {b.affectedCount} people
          </p>
        </div>
      ),
    },
    {
      key: "board-notice",
      header: "Board first notice",
      cell: (b) => stamp(b.boardInitialNoticeAt),
    },
    {
      key: "board-report",
      header: "Board report (72 h)",
      cell: reportDeadline,
    },
    {
      key: "people",
      header: "People notified",
      cell: (b) =>
        b.principalsNotifiedAt ? (
          <span>
            <OperatorTime value={b.principalsNotifiedAt} />
            {b.principalNotificationChannel &&
              ` · ${noticeChannelLabel(b.principalNotificationChannel)}`}
          </span>
        ) : (
          "Not yet"
        ),
    },
    {
      key: "ref",
      header: "Board reference",
      cell: (b) => b.dpbReference ?? "—",
    },
    {
      key: "actions",
      header: "",
      cell: (b) => (
        <div className="flex flex-wrap items-center gap-2">
          {b.reportedAt && b.principalsNotifiedAt && (
            <StatusBadge label="Closed" tone="neutral" />
          )}
          {BREACH_STEPS.filter((step) => !stepTime(b, step)).map((step) => (
            <RecordBreachStep
              key={step}
              breach={b}
              step={step}
              onRecorded={onRecorded}
            />
          ))}
        </div>
      ),
    },
  ];
}

function BreachesTab() {
  const invalidate = useInvalidate();
  // The breach alert email links `?tab=breaches&id=…`; that row is marked.
  const highlight = useSearchParams().get("id");
  const [affected, setAffected] = useState("");
  const [awareAt, setAwareAt] = useState("");
  const [view, setView] = useState<QueueView>("open");
  const [page, setPage] = useState(1);
  const awareId = useId();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["compliance-breaches", view, page],
    queryFn: () =>
      getPage(
        `/api/admin/data-breaches?open=${QUEUE_VIEW_PARAM[view]}`,
        breachSchema,
        page,
      ),
    placeholderData: keepPreviousData,
  });
  const columns = breachColumns(highlight, () =>
    invalidate("compliance-breaches"),
  );
  return (
    <div className="space-y-4">
      <ConfirmDialog
        trigger={<Button variant="outline">Report a breach</Button>}
        title="Report a personal-data breach"
        description={`The Board's detailed report is due ${BREACH_REPORTING_DEADLINE_HOURS} hours after the team became aware, so enter that time, not the time now.`}
        confirmLabel="Record breach"
        tone="destructive"
        requireReason={{ label: "Root cause", minLength: 10 }}
        onConfirm={async ({ reason }) => {
          const ids = affected
            .split(/[\s,]+/)
            .map((v) => v.trim())
            .filter(Boolean);
          if (ids.length === 0) {
            throw new Error("List at least one affected user id.");
          }
          const detectedAt = fromOperatorWallTime(awareAt);
          if (!detectedAt) {
            throw new Error("Enter when the team became aware of the breach.");
          }
          await postJson("/api/admin/data-breaches", {
            affectedUserIds: ids,
            rootCause: reason,
            detectedAt: detectedAt.toISOString(),
          });
          setAffected("");
          setAwareAt("");
          invalidate("compliance-breaches");
        }}
      >
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="breach-users">Affected user ids</Label>
            <Input
              id="breach-users"
              value={affected}
              onChange={(e) => setAffected(e.target.value)}
              placeholder="Comma or space separated"
            />
          </div>
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <WallTimeField
                id={awareId}
                label="Team became aware (IST)"
                value={awareAt}
                onChange={setAwareAt}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => setAwareAt(toOperatorWallTime(new Date()))}
            >
              Now
            </Button>
          </div>
        </div>
      </ConfirmDialog>
      <ResponsiveTable<Breach>
        columns={columns}
        rows={data?.data ?? []}
        getRowId={(b) => b.id}
        isLoading={isLoading && !data}
        error={error && !data ? error : undefined}
        onRetry={() => void refetch()}
        toolbar={
          <QueueViewFilter
            view={view}
            onChange={(next) => {
              setView(next);
              setPage(1);
            }}
          />
        }
        empty={
          <p className="py-10 text-center text-sm text-muted-foreground">
            {view === "open" ? "No open breaches." : "No closed breaches."}
          </p>
        }
      />
      <Pager page={page} total={data?.total} onPageChange={setPage} />
    </div>
  );
}

// ── Failed emails ───────────────────────────────────────────────────────

export const failedEmailSchema = z.object({
  id: z.string(),
  recipient: z.string(),
  subject: z.string(),
  emailType: z.string(),
  status: z.string(),
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  replayRefusal: emailReplayRefusalSchema.nullable(),
});
type FailedEmail = z.infer<typeof failedEmailSchema>;

const EMAIL_STATUSES = ["DEAD_LETTER", "RETRY", "PENDING", "SENT"];
const EMAIL_TONE: Record<string, Tone> = {
  DEAD_LETTER: "critical",
  RETRY: "caution",
  PENDING: "info",
  SENT: "success",
};

function FailedEmailsTab() {
  const invalidate = useInvalidate();
  const [status, setStatus] = useState<string | null>("DEAD_LETTER");
  const [page, setPage] = useState(1);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["compliance-emails", status, page],
    queryFn: () =>
      getPage(
        status
          ? `/api/admin/failed-emails?status=${encodeURIComponent(status)}`
          : "/api/admin/failed-emails",
        failedEmailSchema,
        page,
      ),
    placeholderData: keepPreviousData,
  });
  const columns: ResponsiveColumn<FailedEmail>[] = [
    {
      key: "subject",
      header: "Email",
      primary: true,
      cell: (m) => (
        <div>
          <p className="font-medium">{m.subject}</p>
          <p className="text-xs text-muted-foreground">
            {m.recipient} · {humanizeEnum(m.emailType)}
          </p>
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (m) => (
        <StatusBadge
          label={humanizeEnum(m.status)}
          tone={EMAIL_TONE[m.status] ?? "neutral"}
        />
      ),
    },
    { key: "attempts", header: "Attempts", cell: (m) => `${m.attempts}` },
    {
      key: "error",
      header: "Last error",
      cell: (m) => (
        <span className="line-clamp-2 text-sm text-muted-foreground">
          {m.lastError ?? "—"}
        </span>
      ),
    },
  ];
  return (
    <div className="space-y-2">
      <ResponsiveTable<FailedEmail>
        columns={columns}
        rows={data?.data ?? []}
        getRowId={(m) => m.id}
        isLoading={isLoading && !data}
        error={error && !data ? error : undefined}
        onRetry={() => void refetch()}
        toolbar={
          <FilterBar
            chips={{
              label: "Status",
              options: EMAIL_STATUSES.map((value) => ({
                value,
                label: humanizeEnum(value),
              })),
              value: status,
              onChange: (v) => {
                setStatus(v);
                setPage(1);
              },
              clearable: true,
            }}
          />
        }
        rowActions={(m) => {
          if (m.status !== "DEAD_LETTER") return null;
          if (m.replayRefusal) {
            return (
              <span className="max-w-xs text-xs text-muted-foreground">
                {EMAIL_REPLAY_EXPLANATIONS[m.replayRefusal]}
              </span>
            );
          }
          return (
            <ConfirmDialog
              trigger={
                <Button size="sm" variant="outline">
                  Replay
                </Button>
              }
              title="Send this email again?"
              description={`"${m.subject}" to ${m.recipient}, exactly as it was rendered.`}
              confirmLabel="Replay"
              requireReason={{ label: "Reason for replay", minLength: 5 }}
              onConfirm={async ({ reason }) => {
                await postJson("/api/admin/failed-emails", {
                  ids: [m.id],
                  reason,
                });
                invalidate("compliance-emails");
              }}
            />
          );
        }}
        empty={
          <p className="py-10 text-center text-sm text-muted-foreground">
            No emails in this state.
          </p>
        }
      />
      <Pager page={page} total={data?.total} onPageChange={setPage} />
    </div>
  );
}

/**
 * #1527 Q5 — the compliance queues that only had APIs: DPDP erasure
 * requests, data breaches (72-hour Board clock) and the failed-email
 * dead-letter queue.
 */
export function CompliancePageClient() {
  return (
    <div className="space-y-6">
      <PageHeader
        title="Compliance"
        description="Erasure requests, data breaches, emails that never arrived, and the monthly GST outward-supplies register."
      />
      <UrlTabs
        tabs={[
          {
            value: "erasure",
            label: "Erasure requests",
            content: <ErasureTab />,
          },
          {
            value: "breaches",
            label: "Data breaches",
            content: <BreachesTab />,
          },
          {
            value: "emails",
            label: "Failed emails",
            content: <FailedEmailsTab />,
          },
          {
            value: "gst-register",
            label: "GST register",
            content: <GstRegisterDownload />,
          },
        ]}
      />
    </div>
  );
}

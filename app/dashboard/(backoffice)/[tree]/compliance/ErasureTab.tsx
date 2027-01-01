"use client";

import { ErasureStatus, ErasureVendor, OutboxStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import {
  holderNotTold,
  needsColleague,
  SecondCheckActions,
  SecondCheckFacts,
  staffRequestSchema,
  type StaffRequest,
} from "@/components/dashboard/backoffice/users/SecondCheck";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import { ERASURE_TARGET_DAYS } from "@/lib/backoffice/queue-predicates";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

import {
  ago,
  COMPLIANCE_PAGE_SIZE,
  getPage,
  postJson,
  useInvalidate,
} from "./compliance-list";

const ERASURE_ROUTE = "/api/admin/erasure-requests";
const QUERY_KEY = "compliance-erasure";
const FILTER_KEYS = ["status"] as const;
/** The default view: the requests the Compliance badge counts. */
const OPEN = "open";
const ALL = "all";

export const erasureSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(ErasureStatus),
  requestedAt: z.string(),
  /** When the request was completed, refused or taken back. */
  completedAt: z.string().nullable(),
  reason: z.string().nullable(),
  /** Set on a request support opened: it cannot start before this. */
  processAfter: z.string().nullable(),
  /** By support for a person who cannot sign in, or by the clean-up of unused accounts. */
  openedFor: z.enum(["locked-out", "unused"]).nullable(),
  /** Whether the mail that tells the account's owner arrived; null when they asked themselves. */
  warning: z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("sent") }),
      z.object({ state: z.literal("waiting") }),
      z.object({ state: z.literal("undelivered"), why: z.string() }),
      z.object({ state: z.literal("unrecorded") }),
    ])
    .nullable(),
  /** When a request staff opened may start, and who still has to agree. */
  staffOpened: staffRequestSchema.nullable(),
  /** Why the clean-up closed a request, or could not carry it out yet. */
  notes: z.string().nullable(),
  /** Why an open request is still open, one line per step. */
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

const ERASURE_BADGE: Record<ErasureStatus, { label: string; tone: Tone }> = {
  PENDING: { label: "Pending", tone: "warning" },
  IN_PROGRESS: { label: "In progress", tone: "info" },
  COMPLETED: { label: "Completed", tone: "success" },
  REJECTED: { label: "Rejected", tone: "neutral" },
  WITHDRAWN: { label: "Withdrawn", tone: "neutral" },
};

const STATUSES = Object.values(ErasureStatus);
const viewParam = z.enum([OPEN, ALL, ...STATUSES]).catch(OPEN);
type ErasureView = z.infer<typeof viewParam>;

const VIEW_OPTIONS = [
  { value: OPEN, label: "Open" },
  ...STATUSES.map((status) => ({
    value: status,
    label: ERASURE_BADGE[status].label,
  })),
  { value: ALL, label: "All" },
];

/** The list route's filter for a view: the open queue, every request, or one status. */
function listUrl(view: ErasureView): string {
  if (view === OPEN) return `${ERASURE_ROUTE}?open=1`;
  if (view === ALL) return ERASURE_ROUTE;
  return `${ERASURE_ROUTE}?status=${view}`;
}

const isOpen = (erasure: Erasure) =>
  erasure.status === "PENDING" || erasure.status === "IN_PROGRESS";

const STEP_WHAT: Record<ErasureVendor, string> = {
  STREAM: "messages and call history",
  NOVU: "notification profile",
  RAZORPAY: "saved payment details",
  STORAGE: "files and recordings",
  ACCOUNT: "the rest of the account record",
};
const STEP_STATE: Record<OutboxStatus, string> = {
  PENDING: "in progress",
  IN_FLIGHT: "in progress",
  RETRY: "trying again",
  SENT: "done",
  FAILED: "stopped",
  DEAD_LETTER: "stopped retrying",
};

/**
 * One owed step (`describeOwedSteps`) in words. A step this screen has no words
 * for is shown as the server sent it.
 */
function owedStepWords(step: string): string {
  const revocation = /^Stream revocation \w+ \((\w+)\)$/.exec(step);
  const vendor = /^(\w+) \((\w+)\)(?:: ([\s\S]*))?$/.exec(step);
  const state = z
    .nativeEnum(OutboxStatus)
    .safeParse(revocation?.[1] ?? vendor?.[2]);
  if (!state.success) return step;
  const words = STEP_STATE[state.data];
  if (revocation) return `Still to remove: chat and call access (${words})`;
  const what = z.nativeEnum(ErasureVendor).safeParse(vendor?.[1]);
  if (!what.success) return step;
  const error = vendor?.[3] ? `. Last error: ${vendor[3]}` : "";
  return `Still to remove: ${STEP_WHAT[what.data]} (${words})${error}`;
}

/** A step that has stopped retrying on its own. */
const gaveUp = (erasure: Erasure) =>
  erasure.owedSteps.some((step) => step.includes("(DEAD_LETTER)"));

/** Their email, opening their page for a viewer who may open it. */
function ErasurePerson({ erasure }: Readonly<{ erasure: Erasure }>) {
  const { basePath, can } = useBackofficeCapability();
  if (!erasure.user) return null;
  const { id, email } = erasure.user;
  if (!can("users.read")) return <span>{email}</span>;
  return (
    <Link
      href={`${basePath}/users/${encodeURIComponent(id)}`}
      className="relative z-10 font-medium text-foreground underline underline-offset-4"
    >
      {email}
    </Link>
  );
}

/** What an erasure removes and what the law or other people's records make us keep. */
function ErasureScope() {
  return (
    <dl className="space-y-2 text-sm">
      <div>
        <dt className="font-medium">Erased</dt>
        <dd className="text-muted-foreground">
          Name, email, phone, bio, photos, profile files, bank details, saved
          cards, messages, and recordings of their one-to-one sessions. Products
          they sell are taken off sale and their files deleted.
        </dd>
      </div>
      <div>
        <dt className="font-medium">Kept, without their name</dt>
        <dd className="text-muted-foreground">
          Payment and tax records, bookings, star ratings, complaints and
          support cases, and recordings of classes and webinars.
        </dd>
      </div>
      <div>
        <dt className="font-medium">Kept, with their name and email</dt>
        <dd className="text-muted-foreground">
          Invoices already issued to them, which are never changed.
        </dd>
      </div>
    </dl>
  );
}

/**
 * Process while a request is open and its account row exists; a deletion the
 * account holder made is already scrubbed, so it offers a retry instead.
 * Reject only while an admin's request is still pending.
 */
function ErasureActions({
  erasure,
  onDone,
}: Readonly<{ erasure: Erasure; onDone: () => void }>) {
  const { user } = erasure;
  if (!isOpen(erasure) || !user) return null;
  const runErasure = async ({
    reason,
    typed,
  }: {
    reason?: string;
    typed?: string;
  }) => {
    await postJson(`${ERASURE_ROUTE}/${erasure.id}/process`, {
      reason,
      confirm: typed,
    });
    onDone();
  };
  // The door refuses it too: until then the account's owner can stop the request.
  const waiting =
    erasure.status === "PENDING" &&
    (erasure.openedFor === "unused" ||
      (erasure.staffOpened !== null && !mayStart(erasure.staffOpened)));
  const asksFor = {
    requireReason: { label: "Reason, without personal details" },
    requireTyped: TYPED_CONFIRM_WORDS.erase,
    onConfirm: runErasure,
  };
  return (
    <>
      {erasure.selfService ? (
        <ConfirmDialog
          trigger={<Button className="min-h-10">Retry now</Button>}
          title="Retry what is still owed?"
          description="Their personal data is already scrubbed. This asks each service again and restarts any step that stopped retrying."
          confirmLabel="Retry"
          {...asksFor}
        />
      ) : (
        !waiting && (
          <ConfirmDialog
            trigger={
              <Button variant="destructive" className="min-h-10">
                Erase
              </Button>
            }
            title={`Erase ${user.email}?`}
            description="Refused while money is still moving for them or they still have a live booking."
            warning={[
              erasure.staffOpened && holderNotTold(erasure.staffOpened),
              "This can't be undone. They are signed out and can't sign in again.",
            ]
              .filter(Boolean)
              .join(" ")}
            confirmLabel="Erase"
            tone="destructive"
            {...asksFor}
          >
            <ErasureScope />
          </ConfirmDialog>
        )
      )}
      {erasure.staffOpened && (
        <SecondCheckActions request={erasure.staffOpened} onDone={onDone} />
      )}
      {!erasure.selfService && erasure.status === "PENDING" && (
        <ConfirmDialog
          trigger={
            <Button variant="outline" className="min-h-10">
              Refuse
            </Button>
          }
          title="Refuse this erasure request?"
          description="The reason is stored on the request and in the activity log. The law allows a refusal only on a lawful ground."
          confirmLabel="Refuse"
          requireReason={{
            label: "Lawful ground for refusing, without personal details",
          }}
          onConfirm={async ({ reason }) => {
            await postJson(`${ERASURE_ROUTE}/${erasure.id}/reject`, {
              reason,
            });
            onDone();
          }}
        />
      )}
    </>
  );
}

const mayStart = (request: StaffRequest) =>
  request.startsAt !== null &&
  new Date(request.startsAt) <= new Date() &&
  !needsColleague(request);

/** What became of the mail about a request the clean-up opened; null when the account's owner was told. */
function notWarned({ status, warning }: Erasure): string | null {
  if (status !== "PENDING") return null;
  switch (warning?.state) {
    case "undelivered":
      return `Warning not delivered: ${warning.why}. The account's owner may not know about this request.`;
    case "waiting":
      return "Warning not sent yet. The account's owner may not know about this request.";
    case "unrecorded":
      return "We no longer have a record that the warning was sent.";
    default:
      return null;
  }
}

/** When we want an open request settled; our own target, so the row never calls it a deadline. */
function ErasureTarget({ requestedAt }: Readonly<{ requestedAt: string }>) {
  const target = new Date(
    Date.parse(requestedAt) + ERASURE_TARGET_DAYS * 86_400_000,
  );
  return (
    <span className="block">
      {target.getTime() < Date.now()
        ? "Past our own target of"
        : "Our own target:"}{" "}
      <OperatorTime value={target.toISOString()} />
    </span>
  );
}

/** One request: who asked, when and why, and what an open one still waits on. */
function ErasureRow({
  erasure,
  onDone,
}: Readonly<{ erasure: Erasure; onDone: () => void }>) {
  const open = isOpen(erasure);
  const who = erasure.user?.name || erasure.user?.email;
  let title = who ? `${who} wants their data erased` : "Account removed";
  if (erasure.selfService) {
    title = who
      ? `${who} deleted their own account`
      : "Account removed by its owner";
  }
  return (
    <ListRow
      title={title}
      detail={
        <>
          {erasure.user && (
            <span className="block">
              <ErasurePerson erasure={erasure} />
            </span>
          )}
          <span className="block">
            Asked <OperatorTime value={erasure.requestedAt} />,{" "}
            {ago(erasure.requestedAt)}
          </span>
          {open && <ErasureTarget requestedAt={erasure.requestedAt} />}
          {erasure.reason && <span className="block">“{erasure.reason}”</span>}
          {erasure.status === "WITHDRAWN" && erasure.completedAt && (
            <span className="block">
              {erasure.notes ? "Closed" : "Taken back by the account holder"}{" "}
              <OperatorTime value={erasure.completedAt} />
              {erasure.notes && <>. {erasure.notes}</>}
            </span>
          )}
          {erasure.staffOpened && (
            <SecondCheckFacts request={erasure.staffOpened} />
          )}
          {!erasure.staffOpened && notWarned(erasure) && (
            <span className="block font-medium">{notWarned(erasure)}</span>
          )}
          {erasure.status === "PENDING" &&
            erasure.openedFor === "unused" &&
            erasure.processAfter && (
              <span className="block">
                Nobody uses this account; it is erased by itself after{" "}
                <OperatorTime value={erasure.processAfter} />
              </span>
            )}
          {erasure.staffOpened?.startsAt && (
            <span className="block">
              Opened by support; can start after{" "}
              <OperatorTime value={erasure.staffOpened.startsAt} />
            </span>
          )}
          {erasure.selfService && (
            <span className="block">
              Deleted by the account holder
              {open &&
                (gaveUp(erasure)
                  ? "; a step stopped retrying"
                  : "; finishing on its own")}
            </span>
          )}
          {open &&
            erasure.owedSteps.map((step) => (
              <span key={step} className="block">
                {owedStepWords(step)}
              </span>
            ))}
        </>
      }
      meta={<StatusBadge {...ERASURE_BADGE[erasure.status]} />}
      actions={
        open && erasure.user ? (
          <ErasureActions erasure={erasure} onDone={onDone} />
        ) : undefined
      }
    />
  );
}

/** Erasure requests, longest waiting first; the status filter and the page live in the URL. */
export function ErasureTab() {
  const invalidate = useInvalidate();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const view = viewParam.parse(list.filters.status ?? OPEN);
  const { page, setPage } = list;
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: [QUERY_KEY, view, page],
    queryFn: () => getPage(listUrl(view), erasureSchema, page),
    placeholderData: keepPreviousData,
  });
  // Only this page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    page,
    setPage,
    isPlaceholderData ? undefined : data?.total,
    COMPLIANCE_PAGE_SIZE,
  );
  const showOpen = () => list.setFilter("status", null);
  const rows = data?.data ?? [];

  return (
    <ListPanel
      filters={
        <FilterBar
          selects={[
            {
              key: "status",
              label: "Status",
              value: view,
              options: VIEW_OPTIONS,
              onChange: (value) =>
                list.setFilter("status", value === OPEN ? null : value),
            },
          ]}
          canClear={view !== OPEN}
          onClear={showOpen}
        />
      }
      loading={isPending && !data}
      failed={isError && !data}
      onRetry={() => void refetch()}
      errorTitle="Erasure requests could not load"
      stale={isPlaceholderData}
      isEmpty={rows.length === 0}
      empty={
        view === OPEN ? (
          <EmptyState
            title="No open erasure requests"
            description="People who ask us to erase their data show here."
          />
        ) : (
          <NoResults onClear={showOpen} />
        )
      }
      pagination={
        data && {
          page: data.page,
          pageSize: COMPLIANCE_PAGE_SIZE,
          total: data.total,
          onPageChange: setPage,
        }
      }
    >
      {rows.map((erasure) => (
        <ErasureRow
          key={erasure.id}
          erasure={erasure}
          onDone={() => invalidate(QUERY_KEY)}
        />
      ))}
    </ListPanel>
  );
}

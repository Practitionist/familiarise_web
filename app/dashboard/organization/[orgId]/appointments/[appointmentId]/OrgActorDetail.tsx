"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppointmentStatus, AppointmentsType } from "@prisma/client";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { KeyValueList } from "@/components/dashboard/Section";
import { Panel } from "@/components/dashboard/Panel";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  bookingStatusBadge,
  type OpenRescheduleInput,
} from "@/lib/appointments/booking-status";
import { orgActorStatus } from "@/lib/appointments/org-actor-status";
import { humanizeEnum } from "@/lib/ui/tone";
import {
  awaitingResultLine,
  refundDetailLines,
  refundTermsNote,
} from "@/lib/appointments/payment-display";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  CancelRefundPreviewSchema,
  type CancelRefundPreview,
} from "@/schemas/appointments";
import {
  applyRefundRequote,
  cancelPreviewQueryKey,
  cancelPreviewUrl,
  cancelRefusalFrom,
  CancelRefusedError,
  readRefundQuoteChanged,
  refundChangedToast,
  refundNowSentence,
  shownQuoteBody,
  UNPAID_CANCEL_QUOTE,
} from "@/lib/appointments/cancel-requote";
import type { PayerAttendance } from "@/lib/booking/payer-attendance";
import type { OrgEventMove } from "@/lib/appointments/org-event-move";
import type { OrgRescheduleTarget } from "@/lib/appointments/org-reschedule";
import { trialCancelRequest } from "@/schemas/trials";
import { OperatorOpsHint } from "@/components/appointments/OperatorOpsHint";
import { OrgEventMoveSection } from "./OrgEventMoveSection";
import { AllocateOrgBookingDialog } from "../AllocateOrgBookingDialog";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { createSubmissionKeys } from "@/lib/api/submission-key";
import { useZoneClock } from "@/lib/time/use-zone-clock";
import { datedStamp } from "@/lib/time/zone-clock";

export interface OrgActorDetailProps {
  orgId: string;
  orgName: string;
  appointmentId: string;
  /** The organisation's money paid for it. */
  paidByOrg?: boolean;
  /** The program that covered it, sent only to a role that reads programs. */
  program?: string | null;
  /** How many files and recordings exist, never what is in them. */
  shared?: { files: number; recordings: number } | null;
  meta: {
    title: string;
    kind: AppointmentsType;
    status: AppointmentStatus | null;
    /** DIRECT_CHECKOUT or REQUEST_SUBMITTED for a 1:1 or plan. */
    source?: string | null;
    paid?: boolean;
    /** Sessions parked for ops. */
    parkedSessions?: number;
    /** A mentorship's plan end has passed. */
    planEnded?: boolean;
    /** A one-session booking whose session was voided. */
    missed?: { outcome: string | null };
    /** Set for an organisation that pays and does not host: what it may read of the attendance. */
    attendance?: PayerAttendance;
    reschedule?: OpenRescheduleInput | null;
    expertName: string | null;
    learnerName: string | null;
    learnerUserId: string | null;
    /** The delivering expert and one session's length, for the allocate picker. */
    expertProfileId: string | null;
    sessionMinutes: number | null;
    sessions: {
      id: string;
      startsAt: Date;
      endsAt: Date | null;
      /** The word for a voided session, else null. */
      voidedAs?: string | null;
      attendance?: PayerAttendance;
    }[];
  };
  canCancel: boolean;
  /** What "Reschedule" would release; null when this member may not ask. */
  reschedule: OrgRescheduleTarget | null;
  /** A sold webinar or class on this organisation's plan, when this member may move it. */
  eventMove?: OrgEventMove | null;
  canAllocate?: boolean;
  /** It still needs a time, and only the expert, who has left, can set it. */
  expertLeft?: boolean;
  isMentorship: boolean;
  /** A trial is quoted and cancelled at its own door, keyed by this id. */
  trialId?: string | null;
  /** Set for a platform operator, who reschedules and cancels from the back office instead. */
  opsHref?: string | null;
}

const SESSION_WORDS: Record<NonNullable<PayerAttendance>, string> = {
  WAITING: "waiting for confirmation",
  ATTENDED: "attended",
  ABSENT: "missed",
};

const count = (n: number, noun: string) =>
  `${n} ${n === 1 ? noun : `${noun}s`}`;

/** What the ask gives up. A plan moves one week at a time. */
function releaseSentence(
  isPlan: boolean,
  sessions: OrgRescheduleTarget["sessions"],
  zone: string,
): string {
  if (!isPlan)
    return "The expert is asked to pick a new time. The session keeps its current time until then.";
  const n = sessions.length;
  return `A plan moves one week at a time. The expert is asked for new times for ${n} session${n === 1 ? "" : "s"}, from ${datedStamp(sessions[0].startsAt, zone)}. Each keeps its current time until then, and the other sessions stay.`;
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetchWithIdentity(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok)
    throw new Error(errorMessageFromBody(json, "That didn't go through."));
  return json;
}

function RefundQuote({
  url,
  wholeEvent,
}: Readonly<{ url: string; wholeEvent: boolean }>) {
  const quote = useQuery<CancelRefundPreview>({
    queryKey: cancelPreviewQueryKey(url),
    queryFn: async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) {
        const refusal = cancelRefusalFrom(await res.json().catch(() => null));
        throw refusal ?? new Error("Could not estimate the refund");
      }
      const parsed = CancelRefundPreviewSchema.safeParse(await res.json());
      if (!parsed.success) throw new Error("Could not estimate the refund");
      return parsed.data;
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (quote.isPending) {
    return (
      <p className="text-sm text-muted-foreground">Estimating the refund…</p>
    );
  }
  if (quote.error instanceof CancelRefusedError) {
    return <p className="text-sm text-destructive">{quote.error.message}</p>;
  }
  if (quote.isError && !wholeEvent) {
    return (
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">
          We couldn&apos;t load the refund just now. You can cancel once it has
          loaded.
        </p>
        <Button
          type="button"
          variant="link"
          className="h-auto p-0 text-sm"
          onClick={() => void quote.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }
  if (quote.isError) {
    return (
      <p className="text-sm text-muted-foreground">
        We couldn&apos;t estimate the refund; the cancellation policy still
        applies.
      </p>
    );
  }
  if (quote.data.paid === false) {
    return (
      <p className="text-sm text-muted-foreground">
        Nothing was paid for this booking, so there is nothing to refund.
      </p>
    );
  }
  return (
    <p className="text-sm">
      Estimated refund:{" "}
      <span className="font-medium">
        {formatCurrencyAmount(
          quote.data.estimatedRefundPaise,
          quote.data.currency,
        )}
      </span>
      {/* A class refunds each seat its own undelivered part, so no one percentage is true of it. */}
      {wholeEvent ? "." : refundTermsNote(quote.data)}
      {refundDetailLines(quote.data, wholeEvent ? "learners" : "learner")}
      {quote.data.sessionsAwaitingResult
        ? ` ${awaitingResultLine(quote.data)}`
        : ""}
    </p>
  );
}

/**
 * The operator view of one org appointment: metadata for `operations.read`,
 * and for the funding org's authorized operators an "Acting for <Org>"
 * slot allocation, reschedule request, and cancellation.
 */
export function OrgActorDetail({
  orgId,
  orgName,
  appointmentId,
  meta,
  canCancel,
  reschedule: rescheduleTarget,
  eventMove = null,
  canAllocate = false,
  expertLeft = false,
  isMentorship,
  trialId = null,
  opsHref = null,
  paidByOrg = false,
  program = null,
  shared = null,
}: Readonly<OrgActorDetailProps>) {
  const router = useRouter();
  const { toast } = useToast();
  const { zone } = useZoneClock();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [rescheduleKeyFor] = useState(createSubmissionKeys);
  const showAllocate = Boolean(canAllocate);
  const canReschedule = rescheduleTarget !== null;
  const acting =
    ((canCancel || canReschedule || eventMove) && !opsHref) || showAllocate;
  const fullStatus = orgActorStatus(meta);
  const status = fullStatus ? bookingStatusBadge(fullStatus) : null;

  const queryClient = useQueryClient();
  // A webinar or class cancel refunds every seat and binds no figure.
  const wholeEvent = meta.kind === "WEBINAR" || meta.kind === "CLASS";
  const previewUrl = trialId
    ? `/api/trials/${trialId}/cancel/preview`
    : cancelPreviewUrl(appointmentId);
  const sendCancel = (shown: CancelRefundPreview | undefined) => {
    const headers = { "Content-Type": "application/json" };
    const quote = shown?.paid === false ? undefined : shown;
    if (trialId) {
      const { url, body } = trialCancelRequest(
        trialId,
        quote ?? UNPAID_CANCEL_QUOTE,
      );
      return fetchWithIdentity(url, {
        method: "DELETE",
        headers,
        body: JSON.stringify(body),
      });
    }
    return fetchWithIdentity(`/api/appointments/${appointmentId}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        notes: `Cancelled on behalf of ${orgName}`,
        ...shownQuoteBody(
          quote && {
            estimatedRefundPaise: quote.estimatedRefundPaise,
            paidByMember: quote.paidByMember,
            memberRefundPaise: quote.memberRefundPaise,
            memberCancelledPaise: quote.memberCancelledPaise,
            creditRestoresInFull: quote.creditRestoresInFull,
            expectedPaid: quote.expectedPaid,
          },
        ),
      }),
    });
  };
  const cancel = async () => {
    // The click carries the quote the dialog showed; a different server quote
    // answers 409 with the new figure, which re-renders the dialog.
    const shown = queryClient.getQueryData<CancelRefundPreview>(
      cancelPreviewQueryKey(previewUrl),
    );
    if (!shown && !wholeEvent) {
      const { error } =
        queryClient.getQueryState(cancelPreviewQueryKey(previewUrl)) ?? {};
      throw error instanceof CancelRefusedError
        ? error
        : new Error(
            "The refund hasn't loaded yet. Load it, then confirm again.",
          );
    }
    const res = await sendCancel(shown);
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const requote = res.status === 409 ? readRefundQuoteChanged(json) : null;
      if (requote) {
        const currency = applyRefundRequote(queryClient, previewUrl, requote);
        // An unpaid screen has no figure to correct, so its new quote is read afresh.
        if (shown?.paid === false) {
          await queryClient.invalidateQueries({
            queryKey: cancelPreviewQueryKey(previewUrl),
          });
        }
        throw new Error(
          `${refundChangedToast(requote, currency).title}. ${refundNowSentence(requote, currency)} Check it and confirm again.`,
        );
      }
      throw new Error(errorMessageFromBody(json, "That didn't go through."));
    }
    toast({
      title: "Booking cancelled",
      description: `Cancelled for ${orgName}.`,
    });
    router.refresh();
  };

  const reschedule = async ({ reason }: { reason?: string }) => {
    const url = isMentorship
      ? `/api/appointments/${appointmentId}/reschedule?type=MENTORSHIP`
      : `/api/appointments/${appointmentId}/reschedule`;
    const releases = rescheduleTarget?.sessions ?? [];
    const body = isMentorship
      ? { reason, slotIds: releases.map((s) => s.id) }
      : { reason };
    // Keyed on the whole request and the times it releases, so a later move of
    // the same booking never replays an earlier answer.
    const key = rescheduleKeyFor({
      url,
      body,
      releases: releases.map((s) => [s.id, new Date(s.startsAt).getTime()]),
    });
    await postJson(url, body, { "Idempotency-Key": key });
    toast({
      title: "Reschedule requested",
      description: "The expert will pick a new time.",
    });
    router.refresh();
  };

  const people = [
    meta.learnerName,
    meta.expertName && `with ${meta.expertName}`,
  ]
    .filter(Boolean)
    .join(", ");
  const actions = acting && (
    <>
      {showAllocate && meta.expertProfileId && meta.sessionMinutes !== null && (
        <AllocateOrgBookingDialog
          orgId={orgId}
          appointmentId={appointmentId}
          planTitle={meta.title}
          expertName={meta.expertName}
          learnerName={meta.learnerName}
          learnerUserId={meta.learnerUserId}
          expertProfileId={meta.expertProfileId}
          sessionMinutes={meta.sessionMinutes}
        />
      )}
      {rescheduleTarget?.blockedBecause && !opsHref && (
        <div className="space-y-1">
          <Button
            variant="outline"
            className="min-h-10"
            disabled
            aria-describedby="reschedule-blocked"
          >
            Ask to move it
          </Button>
          <p id="reschedule-blocked" className="text-xs text-muted-foreground">
            {rescheduleTarget.blockedBecause}
          </p>
        </div>
      )}
      {rescheduleTarget && !rescheduleTarget.blockedBecause && !opsHref && (
        <ConfirmDialog
          title="Ask to move this booking?"
          description={releaseSentence(
            isMentorship,
            rescheduleTarget.sessions,
            zone,
          )}
          confirmLabel="Ask to move it"
          requireReason={{ label: "Why is it moving?" }}
          onConfirm={reschedule}
          trigger={
            <Button variant="outline" className="min-h-10">
              Ask to move it
            </Button>
          }
        />
      )}
      {canCancel && !opsHref && (
        <ConfirmDialog
          open={cancelOpen}
          onOpenChange={setCancelOpen}
          title="Cancel this booking?"
          description="The booking ends for everyone on it. Any refund follows the cancellation policy and goes back to how it was paid."
          confirmLabel="Cancel booking"
          cancelLabel="Keep booking"
          tone="destructive"
          onConfirm={cancel}
          trigger={
            <Button variant="outline" className="min-h-10">
              Cancel it
            </Button>
          }
        >
          {cancelOpen && (
            <RefundQuote url={previewUrl} wholeEvent={wholeEvent} />
          )}
        </ConfirmDialog>
      )}
    </>
  );

  return (
    <>
      <DashboardHeader
        title={meta.title}
        back={{
          href: `/dashboard/organization/${orgId}/appointments?tab=everyone`,
          label: "Appointments",
        }}
        meta={
          <>
            {status && <StatusBadge {...status} />}
            {paidByOrg && <span>Paid by {orgName}</span>}
            {fullStatus?.line && <span>{fullStatus.line}</span>}
          </>
        }
        actions={actions}
      />
      <DashboardContent>
        {acting && (
          <p className="text-sm text-muted-foreground">
            Changes you make here are recorded under your name as {orgName}
            ’s decision, and the attendee and expert are told.
          </p>
        )}

        {expertLeft && (
          <p className="text-sm text-muted-foreground">
            {meta.expertName ?? "The expert"} has left {orgName}, so only they
            can set the time.
          </p>
        )}

        <Panel title="The booking" padded>
          <KeyValueList
            items={[
              {
                label: "When",
                value:
                  meta.sessions.length === 0
                    ? "No time yet"
                    : meta.sessions
                        .map((s) => {
                          const at = datedStamp(s.startsAt, zone);
                          const how =
                            s.voidedAs ??
                            (s.attendance && SESSION_WORDS[s.attendance]);
                          return how ? `${at} (${how})` : at;
                        })
                        .join(" · "),
              },
              { label: "Who", value: people || "Everyone with a place" },
              {
                label: "Kind",
                value:
                  meta.kind === "CONSULTATION"
                    ? "One-to-one call"
                    : humanizeEnum(meta.kind),
              },
              ...(program ? [{ label: "Program", value: program }] : []),
            ]}
          />
        </Panel>

        {shared && (
          <Panel title="What was shared" padded>
            <p className="text-sm text-muted-foreground">
              {count(shared.files, "file")} and{" "}
              {count(shared.recordings, "recording")}. You can see that they
              exist, not what’s in them. Only the people in the session can open
              them.
            </p>
          </Panel>
        )}

        {eventMove && !opsHref && meta.expertProfileId && (
          <OrgEventMoveSection
            move={eventMove}
            appointmentId={appointmentId}
            expertProfileId={meta.expertProfileId}
            title={meta.title}
          />
        )}
        {opsHref && (canCancel || canReschedule) && (
          <OperatorOpsHint href={opsHref} />
        )}
      </DashboardContent>
    </>
  );
}

"use client";

/**
 * The people who joined one webinar or class, for its expert and for the organisation that
 * hosts it. The server decides what each of them is sent.
 */

import * as Sentry from "@sentry/nextjs";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";
import { ArrowLeft } from "lucide-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";

import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { ToastAction } from "@/components/ui/toast";
import { useToast } from "@/hooks/use-toast";
import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import {
  RemoveParticipantDialog,
  type RemovalChoice,
} from "@/components/events/RemoveParticipantDialog";
import { effectiveMaxParticipants } from "@/lib/events/capacity";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  SeatReleaseAnswerSchema,
  seatReleaseSentence,
  type SeatReleaseAnswer,
} from "@/lib/events/removal-result";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { participantStatusBadge } from "@/lib/labels/session-labels";
import {
  removingFreeSeat,
  seatPaymentBadge,
} from "@/lib/appointments/seat-payments";

import type { ClassEvent, WebinarEvent } from "@/types/planner-events";
import type { SeatTrailStep } from "@/lib/booking/seat-history";
import {
  seatTrailText,
  type SeatTrailText,
} from "@/lib/booking/seat-trail-copy";
import type { GroupEventKind } from "@/lib/events/roster-kind";
import { allowBackRequest } from "@/lib/events/seat-lift-request";
import type { RefundReturnedTo } from "@/lib/payments/funding-rail";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { SeatLiftResponseSchema } from "@/schemas/seat-removal-lift";

const COUNT_NOUN: Record<GroupEventKind, string> = {
  webinar: "registered",
  class: "participants",
};

/** One row per seat that has a Payment; a seat with none is unpaid. */
type SeatPayment = {
  userId: string;
  paymentStatus: string;
  amountPaise: string;
  currency: string;
  priceFree: boolean;
};

/** Where each place's refund goes, in a manager's words; no amount and no payer's name. */
const REFUND_GOES_TO: Record<RefundReturnedTo, string> = {
  BANK: "the learner",
  ORGANISATION: "the organisation that paid",
  CREDITS: "the learner's credits",
};

// Registered-participant rows are the route's roster: every live seat
// holder on the event's appointment(s), deduplicated by user id server-side.
// The seat's own status rides along: `liveParticipant()` already drops released
// seats, so what survives is HELD/CONFIRMED/ATTENDED — and a host cannot tell
// a held seat from a paid one without it. `null` means the person appears on
// the roster without holding a seat (an approved request that never booked).
type RegisteredParticipant = {
  id: string;
  name?: string;
  email?: string;
  participantStatus?: string | null;
  participantRole?: string | null;
  /** The seat's history, oldest first; only steps after the first registration are shown. */
  seatTrail?: SeatTrailStep[];
};

/** An attendee removed from this event who may not register again until the block is lifted. */
type RemovedAttendee = {
  id: string;
  name?: string;
  email?: string;
  removal: "ORGANISER" | "CONDUCT";
  /** Support has not decided on this conduct removal yet. */
  underReview?: boolean;
  seatTrail?: SeatTrailStep[];
};

type ParticipantsResponse = (
  | { webinarEvent: WebinarEvent; classEvent?: never }
  | { classEvent: ClassEvent; webinarEvent?: never }
) & {
  participants?: RegisteredParticipant[];
  removedAttendees?: RemovedAttendee[];
  seatPayments?: SeatPayment[];
  refundPlaces?: { userId: string; returnedTo: RefundReturnedTo | null }[];
  /** Open notify-me rows; a count, never names. */
  waitingCount?: number;
};

const fetchParticipants = async (
  apiSegment: string,
  eventId: string,
): Promise<ParticipantsResponse> => {
  const response = await fetch(`/api/participants/${apiSegment}/${eventId}`);
  if (!response.ok) throw new Error("Failed to fetch event data");
  return response.json();
};

/** A removal the server refused with nothing changed; its sentence is for the host. */
class RemovalRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemovalRefusedError";
  }
}

const refusalBody = z.object({ error: z.string().min(1) });

const removeParticipant = async ({
  apiSegment,
  eventId,
  userId,
  reason,
}: {
  apiSegment: string;
  eventId: string;
  userId: string;
  /** A manager of the host organisation says why; the expert sends none. */
  reason?: string;
}): Promise<SeatReleaseAnswer> => {
  const response = await fetch(
    `/api/participants/${apiSegment}/${eventId}?userId=${userId}`,
    {
      method: "DELETE",
      ...(reason && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      }),
    },
  );
  // A 4xx with a sentence is a refusal: the server changed nothing.
  if (response.status >= 400 && response.status < 500) {
    const body = refusalBody.safeParse(await response.json().catch(() => null));
    if (body.success) throw new RemovalRefusedError(body.data.error);
  }
  if (!response.ok) throw new Error("Failed to remove participant");
  // Both handlers answer 200 for an already-removed participant, so a repeat
  // click still invalidates the roster rather than surfacing a failure.
  return SeatReleaseAnswerSchema.parse(await response.json());
};

/** What the conduct removal answers: the support case it opened for the attendee. */
const conductRemovalResult = z.object({
  removed: z.boolean(),
  caseReference: z.string().optional(),
  earningsHeld: z.boolean().optional(),
});

const removeForConduct = async ({
  apiSegment,
  eventId,
  userId,
  choice,
}: {
  apiSegment: string;
  eventId: string;
  userId: string;
  choice: Extract<RemovalChoice, { mode: "CONDUCT" }>;
}) => {
  const response = await fetch(
    `/api/participants/${apiSegment}/${eventId}/remove`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetUserId: userId,
        reason: choice.reason,
        note: choice.note,
      }),
    },
  );
  if (!response.ok) {
    const body = refusalBody.safeParse(await response.json().catch(() => null));
    throw new Error(
      body.success ? body.data.error : "We couldn't remove them. Try again.",
    );
  }
  return conductRemovalResult.parse(await response.json());
};

const allowBack = async ({
  apiSegment,
  eventId,
  userId,
}: {
  apiSegment: "webinar" | "class";
  eventId: string;
  userId: string;
}) => {
  const { url, init } = allowBackRequest(apiSegment, eventId, userId);
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = refusalBody.safeParse(await response.json().catch(() => null));
    throw new RemovalRefusedError(
      body.success
        ? body.data.error
        : "We couldn't allow them back. Try again.",
    );
  }
  return SeatLiftResponseSchema.parse(await response.json());
};

/** An attendee's name with their seat's trail ("Left 12 Nov · rejoined 13 Nov (IST)") under it. */
function NameWithTrail({
  name,
  trail,
}: Readonly<{ name?: string; trail: SeatTrailText }>) {
  return (
    <span className="flex flex-col">
      <span>{name}</span>
      {trail.line && (
        <span className="text-xs text-muted-foreground" title={trail.full}>
          {trail.line}
        </span>
      )}
    </span>
  );
}

export interface EventRosterProps {
  kind: GroupEventKind;
  eventId: string;
  back: { href: string; label: string };
  /** Set on the host organisation's page; `canRemove` follows the member's role. */
  organisation?: { canRemove: boolean; viewerUserId: string };
}

export function EventRoster({
  kind,
  eventId,
  back,
  organisation,
}: Readonly<EventRosterProps>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // The person the confirm dialog is about; null closes it.
  const [pendingRemoval, setPendingRemoval] =
    useState<RegisteredParticipant | null>(null);

  const viewerZone = useViewerZone();
  // The same words and the same compaction as the learner's own trail, in the reader's zone.
  const trailOf = (steps: SeatTrailStep[] | undefined) =>
    seatTrailText(steps ?? [], viewerZone.zone);

  const queryKey = ["event-participants", kind, eventId];

  const { data, isLoading, error } = useQuery({
    queryKey,
    queryFn: () => fetchParticipants(kind, eventId),
    enabled: !!eventId,
    // Roster reads are invalidated on remove; a short stale window dedupes
    // remount refetches in between.
    staleTime: 2 * 60_000,
  });

  const removeParticipantMutation = useMutation({
    mutationFn: removeParticipant,
    // The organiser is told what happened to the money, not only that the seat went.
    onSuccess: (result) => {
      queryClient.invalidateQueries({
        queryKey,
      });
      const description = seatReleaseSentence(result, "organiser");
      toast({ title: "Participant removed", description });
    },
    onError: (err, variables) => {
      // A refusal committed nothing: say why, and keep them listed.
      if (err instanceof RemovalRefusedError) {
        toast({
          title: "Couldn't remove them yet",
          description: err.message,
          variant: "destructive",
        });
        return;
      }
      Sentry.captureException(
        err instanceof Error ? err : new Error(String(err)),
        { tags: { subsystem: "client" } },
      );
      console.error("Error removing participant:", err);
      // A lost answer does not prove a lost write: the seat and its refund may both have gone
      // through, so refresh the list and claim neither.
      queryClient.invalidateQueries({
        queryKey,
      });
      toast({
        title: "Could not confirm the removal",
        description:
          "We couldn't confirm whether they were removed or refunded. The roster has been refreshed — try again if they're still listed.",
        variant: "destructive",
        action: (
          <ToastAction
            altText="Retry removing this participant"
            onClick={() => removeParticipantMutation.mutate(variables)}
          >
            Retry
          </ToastAction>
        ),
      });
    },
  });

  // Errors stay inside the dialog, so this mutation toasts only on success.
  const conductRemovalMutation = useMutation({
    mutationFn: removeForConduct,
    onSuccess: (result) => {
      queryClient.invalidateQueries({
        queryKey,
      });
      if (!result.removed) {
        toast({
          title: "Already removed",
          description: "They were already off the roster, so nothing changed.",
        });
        return;
      }
      const whose = organisation ? "the" : "your";
      const held = result.earningsHeld
        ? `, and ${whose} earnings from this seat are held until it decides`
        : "";
      toast({
        title: "Participant removed",
        description: `They were told why. Support case ${result.caseReference ?? ""} reviews the removal and decides within 72 hours${held}.`,
      });
    },
  });

  const allowBackMutation = useMutation({
    mutationFn: allowBack,
    onSuccess: (result) => {
      queryClient.invalidateQueries({
        queryKey,
      });
      toast({
        title: "They can come back",
        description:
          result.rejoinPath === "REGISTER"
            ? "We told them they can register again while seats are left."
            : "We told them support will help them rejoin.",
      });
    },
    onError: (err) => {
      if (!(err instanceof RemovalRefusedError)) {
        Sentry.captureException(err, { tags: { subsystem: "client" } });
      }
      toast({
        title: "Couldn't allow them back",
        description:
          err instanceof RemovalRefusedError
            ? err.message
            : "We couldn't confirm the change. Refresh the roster and try again.",
        variant: "destructive",
      });
    },
  });

  const handleRemoval = async (choice: RemovalChoice) => {
    if (!pendingRemoval) return;
    if (choice.mode === "NO_FAULT") {
      // Fire and close: the mutation's own toast reports the refund or a failure.
      removeParticipantMutation.mutate({
        apiSegment: kind,
        eventId,
        userId: pendingRemoval.id,
        reason: choice.reason,
      });
      return;
    }
    await conductRemovalMutation.mutateAsync({
      apiSegment: kind,
      eventId,
      userId: pendingRemoval.id,
      choice,
    });
  };

  if (isLoading) return <TableSkeleton />;
  if (error) {
    return (
      <Card className="mt-6">
        <CardContent>
          <ErrorState
            title="We couldn’t load this list"
            description="Check your connection and try again."
            onRetry={() => queryClient.invalidateQueries({ queryKey })}
          />
        </CardContent>
      </Card>
    );
  }

  const event = data?.webinarEvent ?? data?.classEvent;
  if (!event) return <div>Event not found</div>;

  const plan = "webinarPlan" in event ? event.webinarPlan : event.classPlan;

  const participants: RegisteredParticipant[] = data?.participants ?? [];

  // The instance may override the plan's capacity.
  const effectiveCapacity = effectiveMaxParticipants(event, plan);

  const seatPayments = new Map(
    (data?.seatPayments ?? []).map((p) => [p.userId, p] as const),
  );

  const refundPlaces = new Map(
    (data?.refundPlaces ?? []).map((p) => [p.userId, p.returnedTo] as const),
  );
  const refundGoesTo = (userId: string) => {
    const place = refundPlaces.get(userId);
    return place ? REFUND_GOES_TO[place] : null;
  };
  const refundColumn: ResponsiveColumn<RegisteredParticipant> = {
    key: "refund",
    header: "Refund goes to",
    cell: (p) => (
      <span className="text-sm first-letter:uppercase">
        {refundGoesTo(p.id) ?? "Nothing to refund"}
      </span>
    ),
  };
  const registeredColumns: ResponsiveColumn<RegisteredParticipant>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      cell: (p) => <NameWithTrail name={p.name} trail={trailOf(p.seatTrail)} />,
    },
    { key: "email", header: "Email", cell: (p) => p.email },
    {
      key: "seat",
      header: "Seat",
      // The seat, not the money: a held seat has not been paid for yet.
      cell: (p) =>
        p.participantStatus ? (
          <StatusBadge
            {...participantStatusBadge(p.participantStatus)}
            size="sm"
          />
        ) : (
          <span className="text-xs text-muted-foreground">
            {p.participantStatus === null ? "No seat" : "Unknown"}
          </span>
        ),
    },
  ];
  const paymentColumn: ResponsiveColumn<RegisteredParticipant> = {
    key: "payment",
    header: "Payment",
    // A seat with no payment row says so rather than reading as paid.
    cell: (p) => {
      const seat = seatPayments.get(p.id);
      if (!seat) {
        return (
          <span className="text-xs text-muted-foreground">No payment</span>
        );
      }
      return (
        <span className="inline-flex items-center gap-2">
          <StatusBadge {...seatPaymentBadge(seat)} size="sm" />
          {/* A free seat says "Free" alone, never an amount of nothing. */}
          {Number(seat.amountPaise) > 0 && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatCurrencyAmount(Number(seat.amountPaise), seat.currency)}
            </span>
          )}
        </span>
      );
    },
  };
  if (!organisation) registeredColumns.push(paymentColumn);
  else if (organisation.canRemove) registeredColumns.push(refundColumn);

  // The seat's own payment decides "free"; the dialog says so before the click.
  const pendingSeat = pendingRemoval
    ? seatPayments.get(pendingRemoval.id)
    : undefined;
  const pendingRefundTo = pendingRemoval && refundGoesTo(pendingRemoval.id);
  const removingFree = organisation
    ? pendingRefundTo === null
    : removingFreeSeat(pendingSeat, Number(plan.pricePaise));
  const canRemove = organisation?.canRemove ?? true;

  const renderRegisteredActions = (participant: RegisteredParticipant) =>
    // A manager who joined leaves from their own booking, where the refund is theirs to confirm.
    participant.id === organisation?.viewerUserId ? (
      <span className="text-xs text-muted-foreground">You</span>
    ) : (
      <Button
        variant="outline"
        size="sm"
        className="min-h-10"
        aria-label={`Remove ${participant.name ?? "this learner"}`}
        onClick={() => setPendingRemoval(participant)}
        disabled={
          removeParticipantMutation.isPending ||
          conductRemovalMutation.isPending
        }
      >
        {removeParticipantMutation.isPending || conductRemovalMutation.isPending
          ? "Removing..."
          : "Remove"}
      </Button>
    );

  const removedAttendees: RemovedAttendee[] = data?.removedAttendees ?? [];
  const removedColumns: ResponsiveColumn<RemovedAttendee>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      cell: (p) => <NameWithTrail name={p.name} trail={trailOf(p.seatTrail)} />,
    },
    { key: "email", header: "Email", cell: (p) => p.email },
  ];
  const renderRemovedActions = (attendee: RemovedAttendee) => {
    if (attendee.underReview) {
      return (
        <StatusBadge label="Removal under review" tone="caution" size="sm" />
      );
    }
    // Support lets a person back after a conduct removal, and after any removal by an organisation.
    if (attendee.removal === "CONDUCT" || organisation) {
      return (
        <span className="text-xs text-muted-foreground">
          Support can let them back in
        </span>
      );
    }
    return (
      <Button
        variant="outline"
        size="sm"
        className="min-h-10"
        aria-label={`Allow ${attendee.name ?? "this learner"} back`}
        disabled={allowBackMutation.isPending}
        onClick={() =>
          allowBackMutation.mutate({
            apiSegment: kind,
            eventId,
            userId: attendee.id,
          })
        }
      >
        {allowBackMutation.isPending ? "Allowing back..." : "Allow back"}
      </Button>
    );
  };

  const waiting = data?.waitingCount ? ` · ${data.waitingCount} waiting` : "";

  return (
    <>
      {organisation ? (
        <DashboardHeader
          back={back}
          title={`Who joined ${plan.title}`}
          description={`${participants.length} of ${effectiveCapacity} places taken${waiting}`}
        />
      ) : (
        <DashboardHeader
          title={`${plan.title} — Participants`}
          subtitle={`${participants.length}/${effectiveCapacity} ${COUNT_NOUN[kind]}${
            participants.length >= effectiveCapacity ? " · sold out" : ""
          }${waiting}`}
          actions={
            <Button asChild variant="outline" size="sm">
              <Link href={back.href}>
                <ArrowLeft className="mr-2 h-4 w-4" aria-hidden /> {back.label}
              </Link>
            </Button>
          }
        />
      )}
      <Card className="mt-6">
        <CardContent className="pt-6">
          <ResponsiveTable<RegisteredParticipant>
            columns={registeredColumns}
            rows={participants}
            getRowId={(p) => p.id}
            rowActions={canRemove ? renderRegisteredActions : undefined}
            empty={
              <EmptyState
                title="Nobody has joined yet"
                description="People show here as soon as they have a place."
              />
            }
          />
        </CardContent>
      </Card>

      {removedAttendees.length > 0 && (
        <Card className="mt-6">
          <CardContent className="pt-6 space-y-3">
            <h2 className="text-sm font-medium">Removed attendees</h2>
            <p className="text-xs text-muted-foreground">
              {organisation
                ? "They can’t join again unless our support team lets them back in."
                : "They can’t register again until they’re allowed back."}
            </p>
            <ResponsiveTable<RemovedAttendee>
              columns={removedColumns}
              rows={removedAttendees}
              getRowId={(p) => p.id}
              rowActions={renderRemovedActions}
            />
          </CardContent>
        </Card>
      )}

      <RemoveParticipantDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null);
        }}
        attendeeName={pendingRemoval?.name ?? null}
        eventTitle={plan.title}
        allowNoFault
        freeSeat={removingFree}
        manager={organisation && { refundGoesTo: pendingRefundTo }}
        onSubmit={handleRemoval}
      />
    </>
  );
}

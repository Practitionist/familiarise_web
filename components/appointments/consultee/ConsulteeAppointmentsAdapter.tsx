"use client";

import { useState } from "react";
import * as Sentry from "@sentry/nextjs";
import { useParams, useRouter } from "next/navigation";
import { caseKeyOf } from "@/lib/support/case-key";
import { useQueryClient } from "@tanstack/react-query";

import { useToast } from "@/hooks/use-toast";
import { useNowTick } from "@/hooks/use-now-tick";
import { useSession } from "@/lib/auth-client";
// #248: the shared hook reads the connected client singleton at click time and
// lazy-imports lib/meeting, so the Stream SDK stays off this bundle.
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import type { AppointmentOccurrence } from "@prisma/client";
import type {
  AppointmentActionAdapter,
  OverflowItem,
  PrimaryAction,
} from "@/lib/appointments/adapter";
import {
  CONSULTEE_JOIN_WINDOW_MS,
  getJoinableOccurrence,
  occurrencesAllowReschedule,
} from "@/lib/appointments/occurrences";
import {
  allowsAgreedShortNotice,
  rescheduleReleasable,
} from "@/lib/booking/reschedule-proposals";
import {
  consulteeDestructiveAction,
  consulteeMayReschedule,
  rescheduleStatusOk,
  openProposalTarget,
  type OpenRescheduleProposal,
} from "@/lib/appointments/consultee-affordances";
import {
  isCompletedLikeStatus,
  isConfirmedStatus,
  isInactiveStatus,
  isPendingPaymentStatus,
  isUnpaidSeat,
  seatLapsedOrReleased,
} from "@/lib/appointments/status";
import type {
  AppointmentVM,
  OccurrenceLike,
} from "@/lib/appointments/view-model";
import { useEventActions } from "@/components/appointments/consultee/useEventActions";
import { CancelConfirmationDialog } from "@/components/appointments/consultee/CancelConfirmationDialog";
import {
  applyRefundRequote,
  cancelPreviewQueryKey,
  paymentLandedUnderClick,
  readRefundQuoteChanged,
  refundChangedToast,
  type ShownCancelQuote,
} from "@/lib/appointments/cancel-requote";
import {
  sendSeatLeave,
  type SeatLeaveOutcome,
} from "@/lib/appointments/seat-leave-requote";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { trialCancelRequest } from "@/schemas/trials";
import { bookingPayHref } from "@/lib/appointments/trial-checkout-href";
import { operatorOpsHref } from "@/lib/backoffice/booking-href";
import { OPS_HINT_LABEL } from "@/components/appointments/OperatorOpsHint";
import {
  DM_ELIGIBLE_STATUSES,
  OPENABLE_EVENT_STATUSES,
} from "@/lib/stream/dm-eligibility-statuses";

type DialogKind = "cancel" | "leave";

const DM_ELIGIBLE_SET = new Set<string>(DM_ELIGIBLE_STATUSES);
const OPENABLE_EVENT_SET = new Set<string>(OPENABLE_EVENT_STATUSES);

/**
 * Event id for leave / cancel-trial API paths.
 *
 * ## Why two lookups?
 *
 * `map-consultee` sets `raw.source` to the webinar/class/trial row (has `.id`).
 * `map-detail` sets `raw.source` to `{ appointment }` — no event id.
 * The same adapter mounts on list AND detail, so gating on `source.id` alone
 * hid Leave / Cancel trial on `/appointments/[appointmentId]` after #1005.
 *
 * Prefer `source.id` when present; otherwise read the appointment FKs the
 * detail mapper already loaded. Longer-term a dedicated `eventId` on
 * `AppointmentVM` would force both mappers to supply it — this fallback is
 * the smaller surgical fix that unblocks the detail page.
 */
function sourceId(vm: AppointmentVM): string | null {
  const source = vm.raw.source as { id?: string } | undefined;
  if (source?.id) return source.id;

  const appt = vm.raw.appointment as
    | {
        webinarId?: string | null;
        classId?: string | null;
        consultationId?: string | null;
        subscriptionId?: string | null;
        trial?: { id?: string } | null;
      }
    | undefined;
  if (!appt) return null;

  switch (vm.kind) {
    case "WEBINAR":
      return appt.webinarId ?? null;
    case "CLASS":
      return appt.classId ?? null;
    case "TRIAL":
      return appt.trial?.id ?? null;
    case "CONSULTATION":
      return appt.consultationId ?? null;
    case "SUBSCRIPTION":
      return appt.subscriptionId ?? null;
    default:
      return null;
  }
}

type UserRef = { id?: string; name?: string | null };
type PlanRef = { consultantProfile?: { user?: UserRef } } | null | undefined;

/** The first reference that carries an id, so the name always belongs to that user. */
function firstUser(...refs: (UserRef | null | undefined)[]): UserRef | null {
  return refs.find((u) => u?.id) ?? null;
}

function consultantUserOf(vm: AppointmentVM): UserRef | null {
  const src = vm.raw.source as
    | {
        consultationPlan?: PlanRef;
        subscriptionPlan?: PlanRef;
        webinarPlan?: PlanRef;
        classPlan?: PlanRef;
      }
    | undefined;
  const appt = vm.raw.appointment as
    | {
        consultation?: { consultationPlan?: PlanRef } | null;
        subscription?: { subscriptionPlan?: PlanRef } | null;
        webinar?: { webinarPlan?: PlanRef } | null;
        class?: { classPlan?: PlanRef } | null;
      }
    | undefined;
  return firstUser(
    src?.consultationPlan?.consultantProfile?.user,
    src?.subscriptionPlan?.consultantProfile?.user,
    src?.webinarPlan?.consultantProfile?.user,
    src?.classPlan?.consultantProfile?.user,
    appt?.consultation?.consultationPlan?.consultantProfile?.user,
    appt?.subscription?.subscriptionPlan?.consultantProfile?.user,
    appt?.webinar?.webinarPlan?.consultantProfile?.user,
    appt?.class?.classPlan?.consultantProfile?.user,
  );
}

function consulteeUserOf(vm: AppointmentVM): UserRef | null {
  const appt = vm.raw.appointment;
  const src = vm.raw.source as
    | {
        requestedBy?: { user?: UserRef };
        consulteeProfile?: { user?: UserRef };
      }
    | undefined;
  return firstUser(
    appt?.consultation?.requestedBy?.user,
    appt?.subscription?.requestedBy?.user,
    src?.requestedBy?.user,
    src?.consulteeProfile?.user,
  );
}

export function consultantUserIdOf(vm: AppointmentVM): string | null {
  return consultantUserOf(vm)?.id ?? null;
}

export function consulteeUserIdOf(vm: AppointmentVM): string | null {
  return consulteeUserOf(vm)?.id ?? null;
}

/** "Message <name>" for the DM's other person, else the role label. */
export function messageLabel(
  name: string | null | undefined,
  role: "consultant" | "consultee",
): string {
  const trimmed = name?.trim();
  if (trimmed) return `Message ${trimmed}`;
  return role === "consultant" ? "Message Consultee" : "Message Consultant";
}

export function eventChannelIdOf(vm: AppointmentVM): string | null {
  const appt = vm.raw.appointment as
    | {
        webinar?: { id?: string } | null;
        class?: { id?: string } | null;
        webinarId?: string | null;
        classId?: string | null;
      }
    | undefined;
  if (vm.kind === "WEBINAR") {
    return appt?.webinar?.id ?? appt?.webinarId ?? sourceId(vm);
  }
  if (vm.kind === "CLASS") {
    return appt?.class?.id ?? appt?.classId ?? sourceId(vm);
  }
  return null;
}

export function chatAffordancesForVm(options: {
  vm: AppointmentVM;
  messagesBasePath: string;
  role: "consultant" | "consultee";
  push: (href: string) => void;
}): OverflowItem[] {
  const { vm, messagesBasePath, role, push } = options;
  if (vm.kind === "TRIAL") return [];

  const chatItems: OverflowItem[] = [];
  if (
    (vm.kind === "WEBINAR" || vm.kind === "CLASS") &&
    OPENABLE_EVENT_SET.has(vm.status)
  ) {
    const eventId = eventChannelIdOf(vm);
    if (eventId) {
      const eventType = vm.kind === "CLASS" ? "class" : "webinar";
      const eventChatHref = `${messagesBasePath}?eventType=${eventType}&eventId=${encodeURIComponent(eventId)}`;
      const label = eventType === "class" ? "Class chat" : "Webinar chat";
      chatItems.push({
        key: "event-chat",
        label,
        href: eventChatHref,
        onClick: () => push(eventChatHref),
        chat: {
          kind: "event",
          title: label,
          messagesHref: eventChatHref,
          eventType,
          eventId,
        },
      });
    }
  }

  // A class or webinar DM follows the event's openable states, as the server's gate does.
  const dmOpen =
    vm.kind === "WEBINAR" || vm.kind === "CLASS"
      ? OPENABLE_EVENT_SET.has(vm.status)
      : DM_ELIGIBLE_SET.has(vm.status);
  if (dmOpen && vm.appointmentId) {
    const counterparty =
      role === "consultant" ? consulteeUserOf(vm) : consultantUserOf(vm);
    const counterpartyUserId = counterparty?.id;
    if (counterpartyUserId) {
      const dmHref = `${messagesBasePath}?contextAppointmentId=${encodeURIComponent(vm.appointmentId)}&counterpartyUserId=${encodeURIComponent(counterpartyUserId)}`;
      const label = messageLabel(counterparty.name, role);
      chatItems.push({
        key: "message",
        label,
        href: dmHref,
        onClick: () => push(dmHref),
        chat: {
          kind: "dm",
          title: label,
          messagesHref: dmHref,
          counterpartyUserId,
          appointmentId: vm.appointmentId,
        },
      });
    }
  }

  return chatItems;
}

/**
 * The open reschedule proposal on this row, and which appointment carries it.
 *
 * Scans the anchor AND the group children: a subscription row anchors on its
 * next actionable child while the proposal may sit on another. The cast is the
 * `sourceId` idiom — `TAppointment` predates the `rescheduleRequests` include
 * the consultee reads now carry. #1163
 */
function rowProposalTarget(
  vm: AppointmentVM,
): { appointmentId: string; proposal: OpenRescheduleProposal } | null {
  type WithProposals = {
    id: string;
    rescheduleRequests?: OpenRescheduleProposal[];
  };
  return openProposalTarget([
    vm.raw.appointment as WithProposals | undefined,
    ...((vm.raw.groupAppointments ?? []) as WithProposals[]),
  ]);
}

const KIND_TO_TYPE: Record<
  AppointmentVM["kind"],
  "Consultation" | "Subscription" | "Webinar" | "Class" | "Trial"
> = {
  CONSULTATION: "Consultation",
  SUBSCRIPTION: "Subscription",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
};

/**
 * @param options.consulteeId — Override when the URL has no `[consulteeId]`
 *   (org appointment detail). Falls back to the route param, then the session.
 * @param options.rescheduleReturnTo — RELATIVE href the reschedule page
 *   returns to instead of the personal appointments list. #1166 — the org
 *   detail page passes itself so reschedule doesn't eject the member into
 *   the personal dashboard. Validated server-side by the reschedule page.
 */
export function useConsulteeAppointmentsAdapter(options?: {
  consulteeId?: string;
  rescheduleReturnTo?: string;
}): AppointmentActionAdapter {
  const router = useRouter();
  const { toast } = useToast();
  const joinMeeting = useLazyJoinMeeting();
  const { data: session } = useSession();
  const queryClient = useQueryClient();
  const params = useParams<{ consulteeId: string }>();
  const consulteeId =
    options?.consulteeId ||
    params?.consulteeId ||
    session?.user?.consulteeProfileId ||
    undefined;

  // ONE set of dialogs, keyed off the row that opened them.
  const [activeVm, setActiveVm] = useState<AppointmentVM | null>(null);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const now = useNowTick();

  const typeLabel = activeVm ? KIND_TO_TYPE[activeVm.kind] : "Consultation";
  const actions = useEventActions({
    appointmentId: activeVm?.appointmentId ?? undefined,
    rawOccurrences: (activeVm?.raw.rawOccurrences ??
      []) as AppointmentOccurrence[],
    title: activeVm?.title ?? "",
    consultant: activeVm?.counterpart.name ?? "",
    type: typeLabel,
    // The hook falls back to useParams, which the org detail route lacks —
    // thread the id this adapter already resolved. #1163
    consulteeId,
  });

  const closeDialog = () => setDialog(null);
  const openDialog = (vm: AppointmentVM, kind: DialogKind) => {
    setActiveVm(vm);
    setDialog(kind);
  };

  /**
   * Join can't go through useEventActions — its args follow activeVm state,
   * which wouldn't be committed yet on a same-click join from a row.
   *
   * #1270 — this was a private, degraded copy of `useLazyJoinMeeting`. It read
   * the video client SYNCHRONOUSLY, so a click that landed before the deferred
   * connect finished was told "Not signed in" (destructive, and untrue) while
   * every sibling surface awaits the client for up to four seconds and shows a
   * retryable warning. It also cleared `joiningId` only in `catch`, so a
   * successful join left the row spinning until the route changed. The shared
   * hook already has the right contract and returns whether navigation began.
   */
  const joinNow = async (vm: AppointmentVM, slot: OccurrenceLike) => {
    const appointment = vm.raw.appointment;
    if (!appointment) {
      toast({
        title: "Unable to join",
        description: "Meeting information is not available.",
        variant: "destructive",
      });
      return;
    }
    setJoiningId(vm.id);
    // MeetingSlot is Date|string tolerant by design — pass the slot honestly
    // instead of asserting a Prisma type it isn't.
    const navigating = await joinMeeting(appointment, {
      id: slot.id,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt ?? null,
      isTentative: slot.isTentative,
      appointmentId: slot.appointmentId ?? null,
    });
    if (!navigating) setJoiningId(null);
  };

  const isDev = process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS === "true";

  const viewer = session?.user;
  const isPartyTo = (vm: AppointmentVM): boolean =>
    Boolean(
      viewer &&
      ((viewer.consulteeProfileId &&
        viewer.consulteeProfileId === consulteeId) ||
        [consulteeUserIdOf(vm), consultantUserIdOf(vm)].includes(viewer.id)),
    );

  const primaryAction = (vm: AppointmentVM): PrimaryAction => {
    const joinable = getJoinableOccurrence(vm.raw.rawOccurrences ?? [], {
      joinWindowMs: CONSULTEE_JOIN_WINDOW_MS,
      now,
    });
    if (
      joinable &&
      isConfirmedStatus(vm.status) &&
      !isUnpaidSeat(vm) &&
      vm.raw.appointment
    ) {
      return {
        kind: "join",
        label: "Join",
        onClick: (targetOccurrence) => {
          const targetSlot = targetOccurrence
            ? ((vm.raw.rawOccurrences ?? []).find(
                (s) => s.id === targetOccurrence.occurrenceId,
              ) ?? joinable)
            : joinable;
          void joinNow(vm, targetSlot);
        },
        busy: joiningId === vm.id,
      };
    }
    // #1167/#1429/#1775 P-1 — the shared helper answers for every surface: the
    // trial's branded page, our pay page for an order id, else a hosted link.
    const payHref =
      vm.needsActionReason === "PAY_NOW" ? bookingPayHref(vm) : null;
    if (payHref) return { kind: "pay", label: "Pay now", href: payHref };
    return { kind: "view", label: "View" };
  };

  const overflowItems = (vm: AppointmentVM): OverflowItem[] => {
    const items: OverflowItem[] = [];
    // A seat that no longer holds a place offers no chat, calendar or leave.
    if (seatLapsedOrReleased(vm)) return items;
    // A row the list files under Cancelled (a lapsed hold, a given-back seat) offers no live action.
    const inactive = isInactiveStatus(vm.status) || vm.bucket === "cancelled";
    const slots = vm.raw.rawOccurrences ?? [];
    // #1163 — a live proposal outranks every other action: until it is
    // answered the row just says "awaiting confirmation". Navigation, not a
    // dialog — the detail page hosts the card with accept/decline/withdraw.
    const proposalTarget = rowProposalTarget(vm);
    if (proposalTarget && consulteeId && !inactive) {
      const proposalHref = `/dashboard/consultee/${consulteeId}/appointments/${proposalTarget.appointmentId}`;
      items.push({
        key: "reschedule-proposal",
        label: "Review reschedule request",
        // href is the prefetchable path; onClick stays as the fallback for
        // button-only renderers (Sheet/detail) that cannot host a link.
        href: proposalHref,
        onClick: () => router.push(proposalHref),
      });
    }
    // #1005 — kind-gate: only offer actions the server will honour.
    const mayReschedule = Boolean(
      consulteeMayReschedule(vm.kind) &&
      vm.appointmentId &&
      // The reschedule page lives under this route's consultee; off that route
      // there is no id to send them to.
      consulteeId &&
      !inactive &&
      rescheduleStatusOk(vm.kind, vm.status) &&
      occurrencesAllowReschedule(slots) &&
      rescheduleReleasable(slots, new Date(), {
        agreedShortNotice: allowsAgreedShortNotice(vm.kind),
      }),
    );
    const destructive = consulteeDestructiveAction(vm.kind);
    const mayCancel =
      !inactive &&
      ((destructive === "cancel-booking" && Boolean(vm.appointmentId)) ||
        (destructive === "cancel-trial" && Boolean(sourceId(vm))));
    const opsHref = vm.appointmentId
      ? operatorOpsHref(viewer, isPartyTo(vm), vm.appointmentId)
      : null;
    if (mayReschedule && !opsHref) {
      // A page, not a dialog: choosing a time is a full-width task, and a
      // URL means a half-finished choice survives a refresh. The returnTo
      // query rides along literally; only the base path prefetches.
      const rescheduleHref = `/dashboard/consultee/${consulteeId}/appointments/${vm.appointmentId}/reschedule${
        options?.rescheduleReturnTo
          ? `?returnTo=${encodeURIComponent(options.rescheduleReturnTo)}`
          : ""
      }`;
      items.push({
        key: "reschedule",
        label: "Reschedule",
        href: rescheduleHref,
        onClick: () => router.push(rescheduleHref),
      });
    }
    if (
      opsHref &&
      (mayReschedule || (mayCancel && destructive !== "cancel-trial"))
    ) {
      items.push({
        key: "ops-hint",
        label: OPS_HINT_LABEL,
        href: opsHref,
        onClick: () => router.push(opsHref),
      });
    } else if (
      !inactive &&
      destructive === "cancel-booking" &&
      vm.appointmentId
    ) {
      items.push({
        key: "cancel",
        label: isPendingPaymentStatus(vm.status)
          ? "Cancel request"
          : "Cancel booking",
        destructive: true,
        onClick: () => openDialog(vm, "cancel"),
      });
    } else if (!inactive && destructive === "cancel-trial" && sourceId(vm)) {
      items.push({
        key: "cancel",
        label: "Cancel trial",
        destructive: true,
        onClick: () => openDialog(vm, "cancel"),
      });
    } else if (!inactive && destructive === "leave-event" && sourceId(vm)) {
      items.push({
        key: "leave",
        label: "Leave event",
        destructive: true,
        onClick: () => openDialog(vm, "leave"),
      });
    }
    // A finished or cancelled booking keeps its files readable until retention.
    if (
      vm.appointmentId &&
      consulteeId &&
      (isConfirmedStatus(vm.status) || isCompletedLikeStatus(vm.status)) &&
      (vm.kind === "CONSULTATION" ||
        vm.kind === "TRIAL" ||
        vm.kind === "SUBSCRIPTION")
    ) {
      items.push({
        key: "documents",
        label: "Documents",
        onClick: () =>
          router.push(
            `/dashboard/consultee/${consulteeId}/appointments/${vm.appointmentId}/documents`,
          ),
      });
    }
    if (consulteeId) {
      items.push(
        ...chatAffordancesForVm({
          vm,
          messagesBasePath: `/dashboard/consultee/${consulteeId}/messages`,
          role: "consultee",
          push: (href) => router.push(href),
        }),
      );
    }
    if (vm.appointmentId && consulteeId) {
      // #1527 — one verb for help everywhere, and one place: the booking's
      // support request page (the detail page's "Get help" goes there too).
      const helpHref = `/dashboard/consultee/${consulteeId}/support/requests/${caseKeyOf({ kind: "booking", id: vm.appointmentId })}`;
      items.push({
        key: "report",
        label: "Get help",
        onClick: () => router.push(helpHref),
      });
    }
    // #1270 — additive by construction: a separately-labelled overflow entry
    // that appears only where the real Join does not, never a relaxation of
    // the primary action's gate.
    if (
      isDev &&
      vm.raw.appointment &&
      (vm.raw.rawOccurrences?.length ?? 0) > 0 &&
      !getJoinableOccurrence(vm.raw.rawOccurrences ?? [], {
        joinWindowMs: CONSULTEE_JOIN_WINDOW_MS,
      })
    ) {
      items.push({
        key: "dev-join",
        label: "Force join (dev)",
        onClick: () => void joinNow(vm, vm.raw.rawOccurrences![0]),
      });
    }
    return items;
  };

  const invalidateBookings = () => {
    // The detail hub renders the trial/event just acted on — refresh it even
    // when no consulteeId resolved (org mounts). #1163
    if (activeVm?.appointmentId) {
      void queryClient.invalidateQueries({
        queryKey: ["appointment-detail", activeVm.appointmentId],
      });
    }
    if (!consulteeId) return;
    void queryClient.invalidateQueries({
      queryKey: ["consultee-events", consulteeId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["pending-payments", consulteeId],
    });
  };

  // Extracted so Sonar cognitive-complexity on confirmDestructive stays under
  // the gate; each helper owns its fetch + toast, the dispatcher owns loading.
  // #1846 — the quoted cancel: DELETE carries the refund the dialog showed,
  // and the server refunds only that amount. A changed quote answers 409; the
  // preview refetches so the dialog shows the new number before a retry.
  /** Resolves false when the dialog stays open: a re-quoted refund or a refusal to read. True closes it. */
  const cancelTrial = async (
    id: string,
    title: string,
    quote?: ShownCancelQuote,
  ): Promise<boolean> => {
    const previewUrl = `/api/trials/${id}/cancel/preview`;
    const { url, body } = trialCancelRequest(id, quote);
    const response = await fetch(url, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const requote =
        response.status === 409 ? readRefundQuoteChanged(data) : null;
      // Clicked on an unpaid screen and the payment has since landed: reopen on the paid quote.
      if (requote && paymentLandedUnderClick(quote)) {
        toast({
          title: "Your payment just went through",
          description: "Review the refund before you cancel.",
        });
        return true;
      }
      if (requote) {
        const currency = applyRefundRequote(queryClient, previewUrl, requote);
        toast(refundChangedToast(requote, currency));
        return false;
      }
      if (response.status === 409) {
        void queryClient.invalidateQueries({
          queryKey: cancelPreviewQueryKey(previewUrl),
        });
        toast({
          title: "This trial can't be cancelled right now",
          description: errorMessageFromBody(data, "Failed to cancel trial"),
          variant: "destructive",
        });
        return false;
      }
      throw new Error(errorMessageFromBody(data, "Failed to cancel trial"));
    }
    toast({
      title: "Trial cancelled",
      description: `Your trial "${title}" has been cancelled.`,
    });
    return true;
  };

  // The leave carries the seat quote the dialog showed; a changed one answers
  // 409 and the dialog stays open on the new figure for a second click.
  const leaveEvent = async (
    vm: AppointmentVM & { kind: "WEBINAR" | "CLASS" },
    id: string,
    userId: string,
    quote?: ShownCancelQuote,
  ): Promise<SeatLeaveOutcome> => {
    const outcome = await sendSeatLeave({
      kind: vm.kind === "WEBINAR" ? "webinar" : "class",
      eventId: id,
      userId,
      appointmentId: vm.appointmentId,
      quote,
      queryClient,
      toast,
    });
    if (outcome === "left") {
      toast({
        title: "Left event",
        description: `You have left "${vm.title}".`,
      });
    }
    return outcome;
  };

  const confirmDestructive = async (quote?: ShownCancelQuote) => {
    if (!activeVm) return;
    const id = sourceId(activeVm);
    const destructive = consulteeDestructiveAction(activeVm.kind);

    if (destructive === "cancel-booking") {
      if (await actions.handleCancelConfirm(quote)) {
        invalidateBookings();
        closeDialog();
      }
      return;
    }

    setActionLoading(true);
    try {
      if (destructive === "cancel-trial") {
        if (!id) throw new Error("Trial id is missing");
        if (!(await cancelTrial(id, activeVm.title, quote))) return;
      } else if (destructive === "leave-event") {
        if (!id) throw new Error("Event id is missing");
        const userId = session?.user?.id;
        if (!userId) throw new Error("You must be signed in to leave");
        if (activeVm.kind !== "WEBINAR" && activeVm.kind !== "CLASS") {
          throw new Error("Only webinars and classes support leave-event");
        }
        const outcome = await leaveEvent(
          { ...activeVm, kind: activeVm.kind },
          id,
          userId,
          quote,
        );
        if (outcome === "requoted") return;
        if (outcome === "closed") {
          closeDialog();
          invalidateBookings();
          return;
        }
        // The seat is released, so its detail page no longer answers: go to the list, drop it.
        closeDialog();
        if (consulteeId) {
          router.push(
            `/dashboard/consultee/${consulteeId}/appointments?tab=cancelled`,
          );
          void queryClient.invalidateQueries({
            queryKey: ["consultee-events", consulteeId],
          });
        }
        if (activeVm.appointmentId) {
          queryClient.removeQueries({
            queryKey: ["appointment-detail", activeVm.appointmentId],
            exact: true,
          });
        }
        return;
      }
      closeDialog();
      invalidateBookings();
    } catch (error) {
      Sentry.captureException(error);
      toast({
        title:
          destructive === "leave-event"
            ? "Couldn't leave this event"
            : "Couldn't cancel this trial",
        description:
          error instanceof Error ? error.message : "Something went wrong",
        variant: "destructive",
      });
    } finally {
      setActionLoading(false);
    }
  };

  const renderDialogs = () => {
    if (!activeVm) return null;
    const isPendingPayment = isPendingPaymentStatus(activeVm.status);
    const dialogMode = dialog === "leave" ? "leave" : "cancel";

    return (
      <>
        <CancelConfirmationDialog
          isOpen={dialog === "cancel" || dialog === "leave"}
          onConfirm={(quote) => void confirmDestructive(quote)}
          onCancel={closeDialog}
          title={activeVm.title}
          consultant={activeVm.counterpart.name}
          appointmentType={typeLabel}
          isLoading={actions.isLoading || actionLoading}
          isPendingPayment={isPendingPayment}
          mode={dialogMode}
          // R13 — without this the quote is disabled for every consultee, which
          // is the one side of the booking whose money the quote is about. The
          // consultant adapter has always passed it.
          appointmentId={activeVm.appointmentId}
          // #1846 — a trial quotes through its own preview, which prices the
          // trial's payment; the appointment preview has no trial arm.
          previewUrl={
            consulteeDestructiveAction(activeVm.kind) === "cancel-trial" &&
            sourceId(activeVm)
              ? `/api/trials/${sourceId(activeVm)}/cancel/preview`
              : null
          }
        />
      </>
    );
  };

  return {
    role: "consultee",
    detailHref: (vm) =>
      vm.appointmentId && consulteeId
        ? `/dashboard/consultee/${consulteeId}/appointments/${vm.appointmentId}`
        : null,
    primaryAction,
    overflowItems,
    renderDialogs,
  };
}

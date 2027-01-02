"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { isGroupKind } from "@/lib/appointments/kind-capabilities";
import {
  blockedItem,
  destructiveLast,
  SERIES_MOVE_KEY,
  type AppointmentActionAdapter,
  type OverflowItem,
  type PrimaryAction,
} from "@/lib/appointments/adapter";
import { moveState } from "@/lib/appointments/move-state";
import {
  allowsManageTimings,
  EXPERT_JOIN_WINDOW_MS,
  getJoinableOccurrence,
  occurrencesAllowReschedule,
  upcomingOccurrences,
} from "@/lib/appointments/occurrences";
import {
  allowsAgreedShortNotice,
  rescheduleReleasable,
} from "@/lib/booking/reschedule-proposals";
import { openNewDateWindow } from "@/lib/booking/misses";
import {
  allocatePageHref,
  newTimeDoor,
} from "@/lib/appointments/new-time-door";
import {
  isApprovedStatus,
  isConfirmedStatus,
  isInactiveStatus,
} from "@/lib/appointments/status";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { rescheduleStatusOk } from "@/lib/appointments/learner-affordances";
import type { ExpertTrialLike } from "@/lib/appointments/map-expert";
import { useLazyJoinMeeting } from "@/hooks/scheduling/useLazyJoinMeeting";
import { useNowTick } from "@/hooks/use-now-tick";
import { useSession } from "@/lib/auth-client";
import { operatorOpsHref } from "@/lib/backoffice/booking-href";
import { getParticipantManagementUrl } from "./utils/participantHelpers";
import { PRESENTER_ROLES } from "@/lib/collaborators/roles";
import { useExpertEventActions } from "./components/useExpertEventActions";
import { CancelConfirmationDialog } from "@/components/appointments/learner/CancelConfirmationDialog";
import {
  chatAffordancesForVm,
  expertUserIdOf,
  learnerUserIdOf,
} from "@/components/appointments/learner/LearnerAppointmentsAdapter";
import { OPS_HINT_LABEL } from "@/components/appointments/OperatorOpsHint";
import { RetimeDialog } from "@/components/appointments/RetimeDialog";

type DialogKind = "cancel" | "retime";

type TrialSlot = NonNullable<
  ExpertTrialLike["appointment"]
>["occurrences"][number];

const TYPE_LABEL: Record<AppointmentVM["kind"], string> = {
  CONSULTATION: "Consultation",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
};

/**
 * Webinar/class lifecycle actions belong to the plan's host, or whoever acts on
 * that host's dashboard; the routes refuse co-hosts and co-instructors.
 */
function canManageBookingLifecycle(
  vm: AppointmentVM,
  expertId: string,
): boolean {
  if (vm.kind === "WEBINAR" || vm.kind === "CLASS") {
    return (
      (!vm.collaboratorRole || vm.collaboratorRole === "HOST") &&
      (!vm.expertProfileId || vm.expertProfileId === expertId)
    );
  }
  return true;
}

const PRESENTER_ROLE_NAMES: readonly string[] = PRESENTER_ROLES;

/**
 * The roster opens for the plan's host and a co-presenter; support crew are
 * not sent it. A row with no collaborator role is the host's own.
 */
function canOpenRoster(vm: AppointmentVM): boolean {
  const role = vm.collaboratorRole;
  return !role || role === "HOST" || PRESENTER_ROLE_NAMES.includes(role);
}

function actionableRawSlots(vm: AppointmentVM) {
  if (vm.raw.rawOccurrences?.length) return vm.raw.rawOccurrences;
  const sources =
    vm.raw.groupAppointments && vm.raw.groupAppointments.length > 0
      ? vm.raw.groupAppointments
      : vm.raw.appointment
        ? [vm.raw.appointment]
        : [];
  return upcomingOccurrences(sources.flatMap((a) => a.occurrences ?? []));
}

/** The length of the booking's next live session, in minutes (60 when it has none). */
function sessionMinutesOf(vm: AppointmentVM): number {
  for (const occurrence of vm.occurrences) {
    const span = occurrence.endsAt
      ? occurrence.endsAt.getTime() - occurrence.startsAt.getTime()
      : 0;
    if (span > 0) return Math.round(span / 60_000);
  }
  return 60;
}

function canOfferTimings(vm: AppointmentVM, timingsOk: boolean): boolean {
  return Boolean(
    vm.raw.appointment &&
    vm.bucket !== "cancelled" &&
    vm.bucket !== "past" &&
    timingsOk,
  );
}

/**
 * "Set times" on a plan that has some: an approved mentorship whose open plan week
 * has room, for the plan's own expert, as the allocate page admits it.
 */
function canPlaceRemaining(vm: AppointmentVM, expertId: string): boolean {
  return (
    vm.kind === "MENTORSHIP" &&
    isApprovedStatus(vm.status) &&
    vm.bucket !== "cancelled" &&
    vm.needsActionReason !== "NEEDS_RESCHEDULING" &&
    !vm.reschedule &&
    vm.expertProfileId === expertId &&
    (vm.sessionsToPlace ?? 0) > 0
  );
}

function canOfferReschedule(
  vm: AppointmentVM,
  lifecycleOk: boolean,
  inactive: boolean,
  timingsOk: boolean,
  rawOccurrences: ReturnType<typeof actionableRawSlots>,
): boolean {
  return Boolean(
    vm.appointmentId &&
    vm.kind !== "WEBINAR" &&
    vm.kind !== "CLASS" &&
    lifecycleOk &&
    !inactive &&
    rescheduleStatusOk(vm.kind, vm.status) &&
    !timingsOk &&
    // One open move at a time: this one is answered or withdrawn first.
    !vm.reschedule &&
    occurrencesAllowReschedule(rawOccurrences) &&
    rescheduleReleasable(rawOccurrences, new Date(), {
      agreedShortNotice: allowsAgreedShortNotice(vm.kind),
    }),
  );
}

/** The window a host who missed their webinar has to set a new date, from every row of its one appointment. */
function newDateOffer(
  vm: AppointmentVM,
  lifecycleOk: boolean,
  inactive: boolean,
  now: Date,
) {
  return vm.kind === "WEBINAR" &&
    vm.appointmentId &&
    lifecycleOk &&
    !inactive &&
    isConfirmedStatus(vm.status)
    ? openNewDateWindow(vm.raw.appointment?.occurrences ?? [], now)
    : null;
}

function canOfferDocuments(vm: AppointmentVM): boolean {
  return Boolean(
    vm.appointmentId &&
    isConfirmedStatus(vm.status) &&
    (vm.kind === "CONSULTATION" ||
      vm.kind === "MENTORSHIP" ||
      vm.kind === "TRIAL"),
  );
}

/** The expert's adapter, with the clock tick its time-gated actions read. */
export type ExpertAppointmentsAdapter = AppointmentActionAdapter & {
  /** The list maps its rows at this instant, so rows and actions agree on the time. */
  now: Date;
};

export function useExpertAppointmentsAdapter(
  expertId: string,
): ExpertAppointmentsAdapter {
  const router = useRouter();
  const joinMeeting = useLazyJoinMeeting();
  const now = useNowTick();
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [activeVm, setActiveVm] = useState<AppointmentVM | null>(null);
  const [dialog, setDialog] = useState<DialogKind | null>(null);

  const isDev = process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS === "true";

  const viewer = useSession().data?.user;
  const isPartyTo = (vm: AppointmentVM): boolean =>
    Boolean(
      viewer &&
      ((viewer.expertProfileId && viewer.expertProfileId === expertId) ||
        [expertUserIdOf(vm), learnerUserIdOf(vm)].includes(viewer.id)),
    );

  const typeLabel = activeVm
    ? TYPE_LABEL[activeVm.kind]
    : ("Consultation" as const);

  const rawOccurrences = useMemo(
    () => (activeVm ? actionableRawSlots(activeVm) : []),
    [activeVm],
  );

  const actions = useExpertEventActions({
    expertId,
    appointmentId: activeVm?.appointmentId ?? undefined,
    rawOccurrences,
    title: activeVm?.title ?? "",
    type: typeLabel as
      "Consultation" | "Mentorship" | "Webinar" | "Class" | "Trial",
  });

  const openDialog = (vm: AppointmentVM, kind: DialogKind) => {
    setActiveVm(vm);
    setDialog(kind);
  };
  const closeDialog = () => setDialog(null);

  const trialSlotsOf = (vm: AppointmentVM): TrialSlot[] => {
    const trial = vm.raw.source as ExpertTrialLike | undefined;
    return (
      trial?.appointment?.occurrences ?? vm.raw.appointment?.occurrences ?? []
    );
  };

  /** The trial row's own id, which its cancel door and quote are keyed by (list and detail alike). */
  const trialIdOf = (vm: AppointmentVM): string | null =>
    vm.kind === "TRIAL" ? (vm.trialId ?? null) : null;

  const joinableSlotOf = (vm: AppointmentVM) =>
    getJoinableOccurrence<TrialSlot>(
      vm.kind === "TRIAL"
        ? trialSlotsOf(vm)
        : (vm.raw.appointment?.occurrences ?? []),
      {
        joinWindowMs: EXPERT_JOIN_WINDOW_MS,
        now,
      },
    );

  const resolveTrialJoinSlot = (
    vm: AppointmentVM,
    force: boolean,
    targetOccurrence?: import("@/lib/appointments/view-model").OccurrenceVM,
  ) => {
    const slots = trialSlotsOf(vm);
    if (targetOccurrence) {
      return (
        slots.find((s) => s.id === targetOccurrence.occurrenceId) ?? slots[0]
      );
    }
    if (force) {
      return slots[0];
    }
    return joinableSlotOf(vm) ?? slots[0];
  };

  const resolveAppointmentJoinTarget = (
    vm: AppointmentVM,
    primaryAppointment: NonNullable<AppointmentVM["raw"]["appointment"]>,
    force: boolean,
    targetOccurrence?: import("@/lib/appointments/view-model").OccurrenceVM,
  ) => {
    const candidates = vm.raw.groupAppointments?.length
      ? vm.raw.groupAppointments
      : [primaryAppointment];
    if (targetOccurrence) {
      for (const candidate of candidates) {
        const matched = candidate.occurrences?.find(
          (s) => s.id === targetOccurrence.occurrenceId,
        );
        if (matched) {
          return { appointment: candidate, slot: matched };
        }
      }
      return {
        appointment: primaryAppointment,
        slot: joinableSlotOf(vm) ?? undefined,
      };
    }
    if (force) {
      return {
        appointment: primaryAppointment,
        slot: primaryAppointment.occurrences?.[0],
      };
    }
    return {
      appointment: primaryAppointment,
      slot: joinableSlotOf(vm) ?? undefined,
    };
  };

  const joinVm = async (
    vm: AppointmentVM,
    force = false,
    targetOccurrence?: import("@/lib/appointments/view-model").OccurrenceVM,
  ) => {
    setJoiningId(vm.id);
    let navigating = false;
    if (vm.kind === "TRIAL") {
      const trial = vm.raw.source as ExpertTrialLike | undefined;
      const apptId = trial?.appointment?.id ?? vm.raw.appointment?.id;
      const slot = resolveTrialJoinSlot(vm, force, targetOccurrence);
      if (apptId && slot) {
        const trialSlot = {
          id: slot.id,
          startsAt: slot.startsAt,
          endsAt: slot.endsAt,
          isTentative: slot.isTentative,
          appointmentId: apptId,
        };
        navigating = await joinMeeting(
          {
            id: apptId,
            appointmentType: "TRIAL",
            occurrences: [trialSlot],
          },
          trialSlot,
        );
      }
    } else if (vm.raw.appointment) {
      const target = resolveAppointmentJoinTarget(
        vm,
        vm.raw.appointment,
        force,
        targetOccurrence,
      );
      navigating = await joinMeeting(target.appointment, target.slot);
    }
    if (!navigating) setJoiningId(null);
  };

  /**
   * Where "Set times" leads: the timings page plans a webinar or class; a
   * consultation or mentorship gets its times on the allocate page.
   */
  const timingsHref = (vm: AppointmentVM): string | null => {
    if (vm.kind === "CONSULTATION" || vm.kind === "MENTORSHIP") {
      return allocatePageHref({
        expertId,
        consultationId: vm.raw.appointment?.consultationId,
        mentorshipId: vm.raw.appointment?.mentorshipId,
      });
    }
    const targetId =
      vm.id.startsWith("unscheduled-class-") ||
      vm.id.startsWith("unscheduled-webinar-")
        ? vm.id
        : vm.appointmentId;
    if (!targetId) return null;
    return `/dashboard/expert/${expertId}/appointments/${targetId}/timings`;
  };

  const trialJoinable = (vm: AppointmentVM) => {
    if (vm.kind !== "TRIAL") return false;
    return (
      getJoinableOccurrence(trialSlotsOf(vm), {
        joinWindowMs: EXPERT_JOIN_WINDOW_MS,
        now,
      }) !== null
    );
  };

  const canJoinNow = (vm: AppointmentVM): boolean => {
    if (!isConfirmedStatus(vm.status)) return false;
    return vm.kind === "TRIAL"
      ? trialJoinable(vm)
      : joinableSlotOf(vm) !== null;
  };

  const hasSlotRows = (vm: AppointmentVM): boolean => {
    if (vm.kind === "TRIAL") {
      return trialSlotsOf(vm).length > 0;
    }
    return (vm.raw.appointment?.occurrences?.length ?? 0) > 0;
  };

  const primaryAction = (vm: AppointmentVM): PrimaryAction => {
    // A webinar or class with no session, whether or not it has a booking row yet.
    const noTimesYet =
      vm.needsActionReason === "UNSCHEDULED" ||
      (isGroupKind(vm.kind) &&
        (vm.raw.liveSeats ?? 0) === 0 &&
        (vm.needsActionReason === "AWAITING_SCHEDULING" ||
          vm.needsActionReason === "NEEDS_RESCHEDULING"));
    if (noTimesYet && canManageBookingLifecycle(vm, expertId)) {
      const href = timingsHref(vm);
      if (href) {
        return {
          kind: "schedule",
          label: "Set times",
          href,
        };
      }
    }
    if (canJoinNow(vm)) {
      return {
        kind: "join",
        label: "Join",
        onClick: (targetOccurrence) => void joinVm(vm, false, targetOccurrence),
        busy: joiningId === vm.id,
      };
    }
    return { kind: "view", label: "View" };
  };

  const overflowItems = (vm: AppointmentVM): OverflowItem[] => {
    const items: OverflowItem[] = [];
    const appointment = vm.raw.appointment;
    // A row the list files under Cancelled (a lapsed hold, a given-back seat) offers no live action.
    const inactive = isInactiveStatus(vm.status) || vm.bucket === "cancelled";
    const rawOccurrences = actionableRawSlots(vm);
    const lifecycleOk = canManageBookingLifecycle(vm, expertId);
    const timingsOk = allowsManageTimings(
      vm.kind,
      rawOccurrences,
      vm.raw.liveSeats ?? 0,
    );

    const timingsTarget =
      lifecycleOk && canOfferTimings(vm, timingsOk) ? timingsHref(vm) : null;
    if (timingsTarget) {
      items.push({
        key: "timings",
        label: "Set times",
        href: timingsTarget,
        onClick: () => router.push(timingsTarget),
      });
    }
    const participantsUrl =
      appointment && canOpenRoster(vm)
        ? getParticipantManagementUrl(appointment, expertId)
        : null;
    if (participantsUrl) {
      items.push({
        key: "participants",
        label: "Participants",
        onClick: () => router.push(participantsUrl),
      });
    }
    const mayReschedule =
      vm.kind === "TRIAL"
        ? canOfferReschedule(
            vm,
            lifecycleOk,
            inactive,
            false,
            trialSlotsOf(vm).map((o) => ({
              ...o,
              isTentative: o.isTentative ?? false,
            })),
          )
        : canOfferReschedule(
            vm,
            lifecycleOk,
            inactive,
            timingsOk,
            rawOccurrences,
          );
    // A trial cancels through its own door, and only once its time is set.
    const mayCancel = Boolean(
      vm.appointmentId &&
      lifecycleOk &&
      !inactive &&
      (vm.kind !== "TRIAL" || (trialIdOf(vm) && vm.status === "SCHEDULED")),
    );
    const opsHref = vm.appointmentId
      ? operatorOpsHref(viewer, isPartyTo(vm), vm.appointmentId)
      : null;
    if (mayReschedule && !opsHref) {
      items.push({
        key: "reschedule",
        label: "Reschedule",
        onClick: () =>
          router.push(
            `/dashboard/expert/${expertId}/appointments/${vm.appointmentId}/reschedule`,
          ),
      });
    }
    // A trial inside its notice keeps the entry, greyed with the reason.
    const trialMove =
      vm.kind === "TRIAL" &&
      !mayReschedule &&
      !opsHref &&
      !inactive &&
      rescheduleStatusOk(vm.kind, vm.status)
        ? moveState(
            "TRIAL",
            trialSlotsOf(vm).map((o) => ({
              ...o,
              isTentative: o.isTentative ?? false,
            })),
            now,
          )
        : null;
    if (trialMove?.blockedBecause) {
      items.push(blockedItem("reschedule", "Reschedule", trialMove));
    }
    // An unsold webinar or class sets its times again instead.
    if (
      vm.needsActionReason === "NEEDS_RESCHEDULING" &&
      !(timingsTarget && isGroupKind(vm.kind)) &&
      vm.appointmentId &&
      lifecycleOk &&
      !inactive &&
      !opsHref
    ) {
      const next = newTimeDoor({
        expertId,
        status: vm.status,
        consultationId: vm.raw.appointment?.consultationId,
        mentorshipId: vm.raw.appointment?.mentorshipId,
      });
      items.push({
        key: "new-time",
        label: next.label,
        href: next.href,
        onClick: () => router.push(next.href),
      });
    }
    // Never beside the entry above, which leads a mentorship to the same page.
    const placeHref =
      !timingsTarget && !opsHref && canPlaceRemaining(vm, expertId)
        ? allocatePageHref({
            expertId,
            mentorshipId: vm.raw.appointment?.mentorshipId,
          })
        : null;
    if (placeHref) {
      items.push({
        key: "place-remaining",
        label: "Set times",
        href: placeHref,
        onClick: () => router.push(placeHref),
      });
    }
    // Only a sold event moves; an unsold one has "Set times".
    const move =
      (vm.kind === "WEBINAR" || vm.kind === "CLASS") &&
      vm.appointmentId &&
      lifecycleOk &&
      !inactive &&
      isConfirmedStatus(vm.status) &&
      (vm.raw.liveSeats ?? 0) > 0 &&
      vm.bucket !== "past"
        ? moveState(vm.kind, rawOccurrences, now)
        : null;
    if (move && vm.kind === "WEBINAR") {
      items.push(
        move.blockedBecause
          ? blockedItem("retime", "Move", move)
          : {
              key: "retime",
              label: "Move",
              onClick: () => openDialog(vm, "retime"),
            },
      );
    } else if (newDateOffer(vm, lifecycleOk, inactive, now)) {
      items.push({
        key: "retime",
        label: "Set a new date",
        onClick: () => openDialog(vm, "retime"),
      });
    }
    if (move && vm.kind === "CLASS" && !opsHref) {
      // The move itself is on the class's own page.
      const seriesHref = `/dashboard/expert/${expertId}/appointments/${vm.appointmentId}`;
      items.push(
        move.blockedBecause
          ? blockedItem(SERIES_MOVE_KEY, "Move", move)
          : {
              key: SERIES_MOVE_KEY,
              label: "Move",
              href: seriesHref,
              onClick: () => router.push(seriesHref),
            },
      );
    }
    if (opsHref && (mayReschedule || mayCancel)) {
      items.push({
        key: "ops-hint",
        label: OPS_HINT_LABEL,
        href: opsHref,
        onClick: () => router.push(opsHref),
      });
    } else if (mayCancel) {
      items.push({
        key: "cancel",
        label: vm.kind === "TRIAL" ? "Cancel trial" : "Cancel booking",
        destructive: true,
        onClick: () => openDialog(vm, "cancel"),
      });
    }
    if (canOfferDocuments(vm)) {
      items.push({
        key: "documents",
        label: "Session documents",
        onClick: () =>
          router.push(
            `/dashboard/expert/${expertId}/appointments/${vm.appointmentId}/documents`,
          ),
      });
    }

    items.push(
      ...chatAffordancesForVm({
        vm,
        messagesBasePath: `/dashboard/expert/${expertId}/messages`,
        role: "expert",
        push: (href) => router.push(href),
      }),
    );

    if (isDev && hasSlotRows(vm) && !canJoinNow(vm)) {
      items.push({
        key: "dev-join",
        label: "Join (Dev)",
        onClick: () => void joinVm(vm, true),
      });
    }
    return destructiveLast(items);
  };

  const renderDialogs = () => (
    <>
      {activeVm && (
        <>
          <CancelConfirmationDialog
            isOpen={dialog === "cancel"}
            onConfirm={async (quote) => {
              const trialId = trialIdOf(activeVm);
              const done = trialId
                ? await actions.handleTrialCancel(trialId, quote)
                : await actions.handleCancelConfirm(quote);
              if (done) closeDialog();
            }}
            onCancel={closeDialog}
            title={activeVm.title}
            expert={
              activeVm.counterpart.audience ? null : activeVm.counterpart.name
            }
            appointmentType={typeLabel}
            isLoading={actions.isLoading}
            appointmentId={activeVm.appointmentId}
            previewUrl={
              trialIdOf(activeVm)
                ? `/api/trials/${trialIdOf(activeVm)}/cancel/preview`
                : null
            }
            viewerRole="expert"
          />

          <RetimeDialog
            isOpen={dialog === "retime"}
            onConfirm={async (startsAt) => {
              const moved = await actions.handleRetime(startsAt);
              if (moved) closeDialog();
              return moved;
            }}
            onCancel={closeDialog}
            title={activeVm.title}
            expertId={expertId}
            sessionMinutes={sessionMinutesOf(activeVm)}
            newDate={openNewDateWindow(
              activeVm.raw.appointment?.occurrences ?? [],
              now,
            )}
            webinarId={activeVm.raw.appointment?.webinarId ?? undefined}
            appointmentId={activeVm.appointmentId ?? undefined}
            isLoading={actions.isLoading}
          />
        </>
      )}
    </>
  );

  return {
    role: "expert",
    now,
    detailHref: (vm) =>
      vm.appointmentId
        ? `/dashboard/expert/${expertId}/appointments/${vm.appointmentId}`
        : null,
    primaryAction,
    overflowItems,
    renderDialogs,
  };
}

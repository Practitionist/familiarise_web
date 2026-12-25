import { Panel } from "@/components/dashboard/Panel";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";

interface BookingAboutProps {
  appointment: TAppointmentDetail["appointment"];
  role: "learner" | "expert";
  viewerId: string | null;
  /** Staff reading this person's own dashboard. */
  operatorView: boolean;
}

/**
 * The learner's note and what the booking covers. The note belongs to a 1:1: its
 * two parties read it, and it never shows on a webinar or class.
 */
export function BookingAbout({
  appointment,
  role,
  viewerId,
  operatorView,
}: Readonly<BookingAboutProps>) {
  const { consultation, mentorship, trial, webinar } = appointment;
  const plan =
    consultation?.consultationPlan ??
    mentorship?.mentorshipPlan ??
    trial?.mentorshipPlan ??
    webinar?.webinarPlan ??
    appointment.class?.classPlan;
  const requester =
    consultation?.requestedBy ??
    mentorship?.requestedBy ??
    trial?.learnerProfile;
  const hostUserId =
    consultation?.consultationPlan.expertProfile.userId ??
    mentorship?.mentorshipPlan.expertProfile.userId ??
    trial?.mentorshipPlan.expertProfile.userId;
  const isRequester = !!viewerId && viewerId === requester?.userId;
  const mayRead =
    isRequester ||
    (!!viewerId && viewerId === hostUserId) ||
    (operatorView && role === "learner");
  const note = (
    consultation?.requestNotes ??
    mentorship?.requestNotes ??
    trial?.notes ??
    ""
  ).trim();
  const shownNote = mayRead ? note : "";
  const covers = plan?.description?.trim() ?? "";
  if (!shownNote && !covers) return null;
  const owner = requester?.user?.name?.split(" ")[0] ?? "Learner";
  return (
    <Panel
      title={role === "expert" ? "Before you meet" : "About this booking"}
      padded
    >
      <div className="space-y-3 text-sm">
        {shownNote && (
          <div className="rounded-lg bg-muted px-4 py-3">
            <h3 className="font-medium text-foreground">
              {isRequester ? "Your note" : `${owner}'s note`}
            </h3>
            <p className="mt-1 whitespace-pre-line break-words text-muted-foreground">
              {shownNote}
            </p>
          </div>
        )}
        {covers && (
          <p className="whitespace-pre-line break-words text-foreground">
            {covers}
          </p>
        )}
      </div>
    </Panel>
  );
}

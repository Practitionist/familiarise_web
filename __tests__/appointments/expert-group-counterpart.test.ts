import { describe, expect, it } from "vitest";
import {
  getConsumeeName,
  homeRowLabels,
  getUpcomingAppointments,
} from "@/app/dashboard/expert/[expertId]/utils/appointmentHelpers";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { deriveExpertActionItems } from "@/lib/dashboard/action-items";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import type { TAppointment } from "@/types/appointment";

const NOW = new Date("2026-10-08T07:00:00Z");

describe("Expert group-event counterpart resolution", () => {
  it("resolves host WEBINAR and CLASS counterparts to Registered attendees / Enrolled learners instead of host's own name", () => {
    const webinarAppointment = {
      id: "appt_webinar_1",
      appointmentType: "WEBINAR",
      payments: [],
      participants: [],
      occurrences: [
        {
          id: "occ_webinar_1",
          startsAt: new Date("2026-10-08T08:00:00Z"),
          endsAt: new Date("2026-10-08T09:00:00Z"),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
      webinar: {
        status: "SCHEDULED",
        webinarPlan: {
          id: "wp_1",
          title: "Expert Workshop Webinar",
          expertProfileId: "cp_aarav",
          expertProfile: {
            id: "cp_aarav",
            user: { name: "Aarav Anderson", image: null },
          },
        },
      },
    } as unknown as TAppointment;

    const classAppointment = {
      id: "appt_class_1",
      appointmentType: "CLASS",
      payments: [],
      participants: [],
      classId: "cls_1",
      occurrences: [
        {
          id: "occ_class_1",
          startsAt: new Date("2026-10-08T10:00:00Z"),
          endsAt: new Date("2026-10-08T11:00:00Z"),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
      class: {
        status: "SCHEDULED",
        classPlan: {
          id: "clp_1",
          title: "System Design Cohort",
          expertProfileId: "cp_aarav",
          expertProfile: {
            id: "cp_aarav",
            user: { name: "Aarav Anderson", image: null },
          },
        },
      },
    } as unknown as TAppointment;

    const vms = mapExpertAppointments(
      {
        appointments: [webinarAppointment, classAppointment],
        expertId: "cp_aarav",
      },
      NOW,
    );

    const webinarVm = vms.find((v) => v.kind === "WEBINAR");
    const classVm = vms.find((v) => v.kind === "CLASS");
    expect(webinarVm?.counterpart.name).toBe("Registered attendees");
    expect(classVm?.counterpart.name).toBe("Enrolled learners");

    const detailPayload = {
      appointment: webinarAppointment,
    } as unknown as TAppointmentDetail;

    const expertDetail = mapAppointmentDetail(detailPayload, "expert", NOW);
    const learnerDetail = mapAppointmentDetail(detailPayload, "learner", NOW);

    expect(expertDetail.vm.counterpart.name).toBe("Registered attendees");
    expect(learnerDetail.vm.counterpart.name).toBe("Aarav Anderson");
    // The host's audience is a label the header and cancel dialog never address.
    expect(webinarVm?.counterpart.audience).toBe(true);
    expect(classVm?.counterpart.audience).toBe(true);
    expect(expertDetail.vm.counterpart.audience).toBe(true);
    expect(learnerDetail.vm.counterpart.audience).toBeUndefined();
  });

  it("preserves plan owner name as counterpart when viewing as a collaborator", () => {
    const collabWebinar = {
      id: "appt_webinar_collab",
      appointmentType: "WEBINAR",
      payments: [],
      participants: [],
      occurrences: [
        {
          id: "occ_webinar_collab",
          startsAt: new Date("2026-10-08T08:00:00Z"),
          endsAt: new Date("2026-10-08T09:00:00Z"),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
      webinar: {
        status: "SCHEDULED",
        webinarPlan: {
          id: "wp_collab",
          title: "Co-hosted Workshop",
          expertProfileId: "cp_owner",
          expertProfile: {
            id: "cp_owner",
            user: { name: "Aarav Anderson", image: null },
          },
          collaborators: [
            { expertProfileId: "cp_guest_speaker", role: "CO_HOST" },
          ],
        },
      },
    } as unknown as TAppointment;

    const vms = mapExpertAppointments(
      {
        appointments: [collabWebinar],
        expertId: "cp_guest_speaker",
      },
      NOW,
    );

    expect(vms[0]?.counterpart.name).toBe("Aarav Anderson");

    const collabDetailPayload = {
      appointment: collabWebinar,
    } as unknown as TAppointmentDetail;

    const collaboratorDetail = mapAppointmentDetail(
      collabDetailPayload,
      "expert",
      NOW,
      "cp_guest_speaker",
    );
    const ownerDetail = mapAppointmentDetail(
      collabDetailPayload,
      "expert",
      NOW,
      "cp_owner",
    );

    expect(collaboratorDetail.vm.counterpart.name).toBe("Aarav Anderson");
    expect(collaboratorDetail.vm.counterpart.audience).toBeUndefined();
    expect(ownerDetail.vm.counterpart.name).toBe("Registered attendees");
    expect(getConsumeeName(collabWebinar, "cp_guest_speaker")).toBe(
      "Aarav Anderson",
    );
    expect(getConsumeeName(collabWebinar, "cp_owner")).toBeNull();
    // Two offerings of one host stay apart on the co-host's Home.
    expect(homeRowLabels(collabWebinar, "cp_guest_speaker")).toEqual({
      title: "Webinar - Co-hosted Workshop",
      subtitle: "with Aarav Anderson",
      audience: false,
    });
    expect(homeRowLabels(collabWebinar, "cp_owner")).toEqual({
      title: "Webinar - Co-hosted Workshop",
      subtitle: null,
      audience: true,
    });
  });

  it("retains in-progress sessions in getUpcomingAppointments so Expert Home renders 'Session in progress'", () => {
    const runningWebinar = {
      id: "appt_running_webinar",
      appointmentType: "WEBINAR",
      payments: [],
      participants: [],
      occurrences: [
        {
          id: "occ_running_1",
          startsAt: new Date("2026-10-08T06:45:00Z"),
          endsAt: new Date("2026-10-08T08:00:00Z"),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
      webinar: {
        status: "SCHEDULED",
        webinarPlan: {
          id: "wp_running",
          title: "Live Webinar Session",
          expertProfileId: "cp_aarav",
          expertProfile: {
            id: "cp_aarav",
            user: { name: "Aarav Anderson", image: null },
          },
        },
      },
    } as unknown as TAppointment;

    const upcoming = getUpcomingAppointments([runningWebinar], NOW);
    expect(upcoming).toHaveLength(1);

    const items = deriveExpertActionItems({
      pendingApprovals: 0,
      upcomingSessions: upcoming.flatMap((a) =>
        (a.occurrences ?? []).map((slot) => ({
          id: slot.id,
          appointmentId: a.id,
          startsAt: slot.startsAt,
          endsAt: slot.endsAt,
          title: "Webinar - Live Webinar Session",
        })),
      ),
      basePath: "/dashboard/expert/cp_aarav",
      now: NOW,
    });

    expect(items[0]).toMatchObject({
      key: "session-imminent",
      severity: "critical",
      title: "Session in progress",
      body: "Webinar - Live Webinar Session",
    });
  });
});

/**
 * @jest-environment node
 */

/**
 * The booking lifecycle bells open the booking itself through the go
 * resolver, one link for every recipient; a personal request opens in the
 * expert's inbox; every other bell keeps the link its producer set.
 */
import { toWire } from "@/lib/novu/templates";
import type { NovuWorkflowId } from "@/lib/novu/templates/types";

const APP = "https://app.example";
const LIST = `${APP}/dashboard/go/auto/appointments`;

beforeAll(() => {
  process.env.NEXT_PUBLIC_APP_URL = APP;
});

const booking = {
  appointmentId: "appt-1",
  organizationId: "org-buyer",
  scope: "org",
  appointmentType: "Consultation",
  consultantName: "Asha",
  consulteeName: "Ravi",
  planTitle: "Career review",
  dashboardUrl: `${APP}/dashboard/organization/org-buyer/appointments`,
};

describe("booking lifecycle bells", () => {
  it.each<NovuWorkflowId>([
    "appointment-booked",
    "appointment-partially-scheduled",
    "appointment-cancelled",
    "appointment-rescheduled",
    "appointment-reminder",
    "session-host-live",
    "appointment-completed",
  ])("%s opens that booking for every recipient", (event) => {
    expect(toWire(event, booking).payload.href).toBe(
      `${APP}/dashboard/go/auto/appointments/appt-1`,
    );
  });

  it("recording-available opens that booking's recordings", () => {
    expect(toWire("recording-available", booking).payload.href).toBe(
      `${APP}/dashboard/go/auto/appointments/appt-1/recordings`,
    );
  });

  it("keeps the producer's link when the payload names no booking", () => {
    expect(
      toWire("appointment-booked", {
        ...booking,
        appointmentId: undefined,
        dashboardUrl: LIST,
      }).payload.href,
    ).toBe(LIST);
  });

  it("leaves a bell outside the lifecycle on its own link", () => {
    expect(
      toWire("document-uploaded", { ...booking, dashboardUrl: LIST }).payload
        .href,
    ).toBe(LIST);
  });
});

describe("the new-request bell", () => {
  const request = {
    requestId: "cons-1",
    consulteeName: "Ravi",
    planTitle: "Career review",
    appointmentType: "Consultation",
    dashboardUrl: `${APP}/dashboard/consultant/cp-1/requests`,
  };

  it("opens a personal request in the expert's inbox", () => {
    expect(
      toWire("new-booking-request", {
        ...request,
        organizationId: null,
        scope: "personal",
      }).payload.href,
    ).toBe(`${APP}/dashboard/go/auto/requests/cons-1`);
  });

  it("keeps an organisation's request on its list, which has no item page", () => {
    const orgList = `${APP}/dashboard/organization/org-1/requests`;
    expect(
      toWire("new-booking-request", {
        ...request,
        organizationId: "org-1",
        scope: "org",
        dashboardUrl: orgList,
      }).payload.href,
    ).toBe(orgList);
  });
});

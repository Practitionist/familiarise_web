/**
 * One recording notice goes to the host and the attendees with a single href;
 * the go resolver must send each recipient to their own side of the booking,
 * or an organisation member to its view, never a host to a Library.
 */

import { describe, expect, it } from "vitest";
import { resolveGoHref, type GoViewer } from "@/lib/dashboard/go";
import { appointmentRecordingsHref } from "@/lib/novu/resolve-href";

const APPOINTMENT = "appt-1";

/** The go page's facet and path segments for an absolute notice href. */
function goTarget(href: string): { facet: string; path: string[] } {
  const [, , , facet, ...path] = new URL(href).pathname.split("/");
  return { facet, path };
}

function landing(
  viewer: GoViewer,
  sides: { asConsultant: boolean; asConsultee: boolean },
): string {
  const { facet, path } = goTarget(appointmentRecordingsHref(APPOINTMENT));
  return resolveGoHref(facet, path, viewer, {
    ...sides,
    organizationId: null,
  });
}

const HOST = { asConsultant: true, asConsultee: false };
const ATTENDEE = { asConsultant: false, asConsultee: true };

describe("recording notice deep link", () => {
  it("names the booking, not the Library", () => {
    const href = appointmentRecordingsHref(APPOINTMENT);
    expect(href).toMatch(
      /\/dashboard\/go\/auto\/appointments\/appt-1\/recordings$/,
    );
    expect(href).not.toContain("library");
  });

  it("sends an expert-only host to their hosted recordings", () => {
    expect(landing({ role: "CONSULTANT", expertProfileId: "cp-1" }, HOST)).toBe(
      `/dashboard/consultant/cp-1/appointments/${APPOINTMENT}/recordings`,
    );
  });

  it("sends a dual-profile host to the expert side, not their learner Library", () => {
    expect(
      landing(
        {
          role: "CONSULTANT",
          expertProfileId: "cp-1",
          learnerProfileId: "ce-1",
        },
        HOST,
      ),
    ).toBe(`/dashboard/consultant/cp-1/appointments/${APPOINTMENT}/recordings`);
  });

  it("sends an attendee to their learner side", () => {
    expect(
      landing({ role: "LEARNER", learnerProfileId: "ce-2" }, ATTENDEE),
    ).toBe(`/dashboard/consultee/ce-2/appointments/${APPOINTMENT}/recordings`);
  });

  it("sends a dual-profile attendee to the learner side", () => {
    expect(
      landing(
        {
          role: "CONSULTANT",
          expertProfileId: "cp-3",
          learnerProfileId: "ce-3",
        },
        ATTENDEE,
      ),
    ).toBe(`/dashboard/consultee/ce-3/appointments/${APPOINTMENT}/recordings`);
  });

  it("opens an organisation's booking on its recordings tab for a member, and on the hosted side for a host outside it", () => {
    const { facet, path } = goTarget(appointmentRecordingsHref(APPOINTMENT));
    const orgBooking = { organizationId: "org-1" };
    expect(
      resolveGoHref(
        facet,
        path,
        {
          role: "LEARNER",
          learnerProfileId: "ce-1",
          organizationIds: ["org-1"],
        },
        { ...ATTENDEE, ...orgBooking },
      ),
    ).toBe(
      `/dashboard/organization/org-1/appointments/${APPOINTMENT}/recordings`,
    );
    expect(
      resolveGoHref(
        facet,
        path,
        { role: "CONSULTANT", expertProfileId: "cp-1" },
        { ...HOST, ...orgBooking },
      ),
    ).toBe(`/dashboard/consultant/cp-1/appointments/${APPOINTMENT}/recordings`);
  });
});

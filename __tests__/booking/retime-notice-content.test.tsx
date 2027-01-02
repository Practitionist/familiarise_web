/**
 * @vitest-environment node
 */

/**
 * A host move tells each attendee how to keep or leave: the bell and the email
 * name the free full-refund deadline, and an attendee already busy at the new
 * time is told so first.
 */
import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Liquid } from "liquidjs";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { NOVU_WORKFLOW_TEMPLATES } from "@/lib/novu/templates";
import ClassDatesAddedEmail from "@/emails/booking/ClassDatesAddedEmail";
import AppointmentRescheduledEmail from "@/emails/booking/AppointmentRescheduledEmail";

const engine = new Liquid();
const bodyOf = (workflowId: string, payload: Record<string, unknown>) => {
  const template = NOVU_WORKFLOW_TEMPLATES.find(
    (t) => t.workflowId === workflowId,
  );
  if (!template) throw new Error(`no template for ${workflowId}`);
  return engine.parseAndRenderSync(template.inApp.body, { payload });
};

const LEAVE_BY = "Fri, 18 Sep 2026 · 9:00 AM IST";

describe("re-time bell", () => {
  const moved = {
    outcome: "MOVED",
    appointmentType: "webinar",
    planTitle: "Pitch clinic",
    oldDateTime: "Tue, 15 Sep 2026 · 4:30 PM IST",
    newDateTime: "Sat, 19 Sep 2026 · 4:30 PM IST",
  };

  it("offers keep-or-leave with the deadline", () => {
    expect(
      bodyOf(NOVU_WORKFLOWS.APPOINTMENT_RESCHEDULED, {
        ...moved,
        leaveBy: LEAVE_BY,
      }),
    ).toBe(
      `Your webinar for Pitch clinic moved from Tue, 15 Sep 2026 · 4:30 PM IST to Sat, 19 Sep 2026 · 4:30 PM IST. Keep your seat — nothing to do. Can't make it? Leave with a full refund until ${LEAVE_BY}.`,
    );
  });

  it("tells a busy attendee about the clash before the choice", () => {
    const body = bodyOf(NOVU_WORKFLOWS.APPOINTMENT_RESCHEDULED, {
      ...moved,
      leaveBy: LEAVE_BY,
      clash: true,
    });
    expect(body).toContain(
      "You already have a session then. Keep your seat — nothing to do.",
    );
  });

  it("says one session moved, the others stay, and until when its share may be taken back", () => {
    const one = {
      ...moved,
      appointmentType: "class",
      onlySessions: true,
      shareBack: true,
    };
    expect(bodyOf(NOVU_WORKFLOWS.APPOINTMENT_RESCHEDULED, one)).toBe(
      "One session of your class for Pitch clinic moved from Tue, 15 Sep 2026 · 4:30 PM IST to Sat, 19 Sep 2026 · 4:30 PM IST. The other sessions keep their times. Can't make it? Keep your seat and take that session's share back until it starts on Sat, 19 Sep 2026 · 4:30 PM IST.",
    );
    // A free seat is told of the move with no offer.
    expect(
      bodyOf(NOVU_WORKFLOWS.APPOINTMENT_RESCHEDULED, {
        ...one,
        shareBack: undefined,
      }),
    ).not.toContain("share");
  });

  it("lists several moved sessions, each with its own last moment", () => {
    expect(
      bodyOf(NOVU_WORKFLOWS.APPOINTMENT_RESCHEDULED, {
        ...moved,
        appointmentType: "class",
        onlySessions: true,
        shareBack: true,
        movesText: "A → B; C → D",
        movedCount: 2,
      }),
    ).toBe(
      "2 sessions of your class for Pitch clinic moved: A → B; C → D. The other sessions keep their times. Can't make it? Keep your seat and take that session's share back until it starts.",
    );
  });

  it("keeps a 1:1 move plain", () => {
    expect(bodyOf(NOVU_WORKFLOWS.APPOINTMENT_RESCHEDULED, moved)).not.toMatch(
      /refund|already have/,
    );
  });
});

describe("make-up bell", () => {
  it("names the deadline and flags a clash", () => {
    const body = bodyOf(NOVU_WORKFLOWS.CLASS_MAKEUP_SCHEDULED, {
      planTitle: "Algebra 101",
      dateTime: "Sat, 19 Sep 2026 · 4:30 PM IST",
      leaveBy: LEAVE_BY,
      clash: true,
    });
    expect(body).toBe(
      `The make-up session of Algebra 101 is on Sat, 19 Sep 2026 · 4:30 PM IST. You already have a session then. Keep your seat — nothing to do. Can't make it? Leave the class with a full refund of the sessions still to come until ${LEAVE_BY}.`,
    );
  });
});

describe("new dates of a sold class", () => {
  const plain = { planTitle: "Algebra 101", dates: "A; B" };

  it("the bell names a clash and its deadline only to the learner it hits", () => {
    const bell = (clashes: string, giveBackBy: string, outsideDays?: string) =>
      bodyOf(NOVU_WORKFLOWS.CLASS_DATES_ADDED, {
        ...plain,
        clashes,
        giveBackBy,
        outsideDays,
      });
    expect(bell("", "")).toBe("New sessions of Algebra 101: A; B.");
    expect(bell("B", LEAVE_BY)).toBe(
      `New sessions of Algebra 101: A; B. You already have a booking on B. You can give such a session back, with its refund, until ${LEAVE_BY}.`,
    );
    expect(bell("", LEAVE_BY, "B")).toBe(
      `New sessions of Algebra 101: A; B. Not on the class's usual days: B. You can give such a session back, with its refund, until ${LEAVE_BY}.`,
    );
    expect(bell("", "", "")).toBe("New sessions of Algebra 101: A; B.");
  });

  it("the email marks the clashing date and offers it back until the deadline", () => {
    const email = (giveBackByText?: string) =>
      renderToStaticMarkup(
        React.createElement(ClassDatesAddedEmail, {
          recipientName: "Asha",
          planTitle: "Algebra 101",
          dates: [
            { text: "Date A", clash: false },
            { text: "Date B", clash: giveBackByText !== undefined },
            { text: "Date C", clash: false, outsideDays: true },
          ],
          giveBackByText,
          dashboardUrl: "https://app.test/dashboard",
        }),
      );
    expect(email(LEAVE_BY)).toContain(
      "Date B (you already have a booking then)",
    );
    expect(email(LEAVE_BY)).not.toContain("Date A (you");
    expect(email()).toContain(
      "Date C (not one of the class&#x27;s usual days)",
    );
    expect(email(LEAVE_BY)).toContain(`refunded until ${LEAVE_BY}`);
    expect(email()).not.toContain("refunded");
  });
});

describe("re-time email", () => {
  const base = {
    outcome: "MOVED" as const,
    recipientName: "Asha",
    appointmentType: "webinar",
    oldStartsAtText: "Tue, 15 Sep 2026 at 4:30 PM IST",
    newStartsAtText: "Sat, 19 Sep 2026 at 4:30 PM IST",
    dashboardUrl: "https://app.test/dashboard",
  };

  it("offers keep-or-leave and flags a clash", () => {
    const html = renderToStaticMarkup(
      <AppointmentRescheduledEmail {...base} leaveByText={LEAVE_BY} clash />,
    );
    expect(html).toContain("You already have a session then.");
    expect(html).toContain(
      `Can&#x27;t make it? Leave with a full refund until ${LEAVE_BY}.`,
    );
  });

  it("names a one-session move and its share, never a whole-class refund", () => {
    const html = renderToStaticMarkup(
      <AppointmentRescheduledEmail
        {...base}
        appointmentType="class"
        onlySessions
        shareBack
        clash
      />,
    );
    expect(html).toContain("A session of your class has moved");
    expect(html).toContain(
      "One session of your class moved from Tue, 15 Sep 2026 at 4:30 PM IST to Sat, 19 Sep 2026 at 4:30 PM IST. The other sessions keep their times. You already have a session then.",
    );
    expect(html).toContain(
      "take that session&#x27;s share back until it starts on Sat, 19 Sep 2026 at 4:30 PM IST.",
    );
    expect(html).not.toContain("full refund");
  });

  it("says nothing about leaving when no free leave is open", () => {
    const html = renderToStaticMarkup(
      <AppointmentRescheduledEmail {...base} />,
    );
    expect(html).not.toMatch(/refund|already have/);
  });
});

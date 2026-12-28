/** @vitest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import AppointmentCancelledEmail from "@/emails/booking/AppointmentCancelledEmail";
import AppointmentRescheduledEmail from "@/emails/booking/AppointmentRescheduledEmail";
import { PaymentFailedEmail } from "@/emails/payments/PaymentFailedEmail";
import { PaymentLinkEmail } from "@/emails/payments/PaymentLinkEmail";

const text = (el: React.ReactElement) =>
  renderToStaticMarkup(el).replace(/<[^>]+>/g, "");

describe("a cancelled mentorship or class", () => {
  const base = {
    recipientName: "Asha",
    cancelledBy: "Ravi",
    dashboardUrl: "https://app.test/a",
  };

  it("names the whole plan and lists the sessions that will not happen", () => {
    const out = text(
      <AppointmentCancelledEmail
        {...base}
        plan={{
          kind: "mentorship",
          title: "Deep work",
          sessionTexts: ["Mon, 5 Jan", "Mon, 12 Jan"],
          moreSessions: 3,
        }}
      />,
    );
    expect(out).toContain("Your mentorship Deep work was cancelled");
    expect(out).toContain("Ravi cancelled the mentorship Deep work.");
    expect(out).toContain("Mon, 5 Jan");
    expect(out).toContain("Mon, 12 Jan");
    expect(out).toContain("and 3 more");
    expect(out).not.toContain("Your session");
  });

  it("lists nothing when no session was still to come", () => {
    const out = text(
      <AppointmentCancelledEmail
        {...base}
        plan={{ kind: "class", title: "Chess", sessionTexts: [] }}
      />,
    );
    expect(out).toContain("Your class Chess was cancelled");
    expect(out).not.toContain("will not take place");
  });
});

it("a released time says who sets the next one, true for the expert too", () => {
  const out = text(
    <AppointmentRescheduledEmail
      outcome="RELEASED"
      recipientName="Ravi"
      appointmentType="consultation"
      oldStartsAtText="Mon, 5 Jan"
      dashboardUrl="https://app.test/a"
    />,
  );
  expect(out).toContain("The expert sets the new time next.");
  expect(out).not.toContain("You will be told");
});

it("a payment link names its real deadline, never a fixed number of hours", () => {
  const out = text(
    <PaymentLinkEmail
      name="Asha"
      expertName="Ravi"
      appointmentType="consultation"
      amount={150000}
      currency="INR"
      paymentUrl="https://app.test/pay"
      expiresAtText="Thu, 15 Oct 2026 at 5:30 PM GMT+5:30"
    />,
  );
  expect(out).toContain(
    "This payment link expires on Thu, 15 Oct 2026 at 5:30 PM GMT+5:30",
  );
  expect(out).not.toContain("hours after approval");
});

it("a failed payment's email promises no deadline: its hold has already lapsed", () => {
  const out = text(
    <PaymentFailedEmail
      name="Asha"
      expertName="Ravi"
      appointmentType="consultation"
      amount={150000}
      currency="INR"
      retryUrl="https://app.test/pay"
    />,
  );
  expect(out).not.toMatch(/expire|48 hours|pending status/i);
});

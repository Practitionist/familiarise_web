import type { TrialStatus } from "@prisma/client";

export interface EndedTrialCheckout {
  title: string;
  body: string;
  action: { label: string; href: string };
}

/** What a trial's checkout says, and where it leads, when there is nothing to pay on it. */
export function endedTrialCheckout(trial: {
  id: string;
  status: TrialStatus;
  /** Its pay window ended unpaid, whether or not the job has cancelled it yet. */
  lapsed: boolean;
  /** Null when the booking has no page to open. */
  appointmentHref: string | null;
  /** The same expert and mentorship again; null when the learner could not book it. */
  retryHref: string | null;
}): EndedTrialCheckout {
  const dashboard = { label: "Go to dashboard", href: "/dashboard" };
  const open = (label: string) =>
    trial.appointmentHref ? { label, href: trial.appointmentHref } : dashboard;
  const retry = trial.retryHref
    ? { label: "Check trial availability", href: trial.retryHref }
    : null;

  if (trial.status === "SCHEDULED") {
    return {
      title: "Your trial is booked",
      body: "There is nothing left to pay. Its time and how to join are on its page.",
      action: open("View your trial"),
    };
  }
  if (trial.status === "COMPLETED" || trial.status === "CONVERTED") {
    return {
      title: "This trial has taken place",
      body: "There is nothing left to pay on it.",
      action: open("View your trial"),
    };
  }
  if (trial.lapsed) {
    return {
      title: "The payment window closed",
      body: `This trial wasn't paid in time, so it isn't booked.${retry ? " You can pick a new time if you still want it." : ""}`,
      action: retry ?? dashboard,
    };
  }
  if (trial.status === "CANCELLED") {
    return {
      title: "This trial was cancelled",
      body: retry
        ? "It can't be paid for any more. You can pick a new time if you still want one."
        : "It can't be paid for any more.",
      action: retry ?? open("View trial details"),
    };
  }
  return {
    title: "The payment link isn't ready",
    body: "We couldn't open the payment for this trial just now. Your time is still held until the payment deadline.",
    action: { label: "Try again", href: `/checkout/plans/trial/${trial.id}` },
  };
}

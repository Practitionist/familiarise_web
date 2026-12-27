/** After a new date replaced a missed webinar, checkout and the editor read the new session, never the missed one. */
import { expect, it } from "vitest";
import { sessionOnSale } from "@/app/checkout/plans/adapters/use-webinar-checkout";
import { wrapPlanAsEvent } from "@/components/offerings/editor/load-offering";

const occurrences = [
  { startsAt: "2026-12-19T04:30:00.000Z", completionStatus: "CANCELLED" },
  { startsAt: "2026-12-30T04:30:00.000Z", completionStatus: "SCHEDULED" },
].map((row) => ({ ...row, endsAt: row.startsAt, deletedAt: null }));

it("sells the new date", () => {
  const webinar = { appointment: { occurrences } };
  expect(sessionOnSale(webinar as never)?.startsAt).toBe(
    occurrences[1].startsAt,
  );
  expect(sessionOnSale(undefined)).toBeUndefined();
});

it("opens the editor on the new date", () => {
  const event = wrapPlanAsEvent("webinar", {
    id: "plan-1",
    webinars: [{ id: "w-1", appointment: { occurrences } }],
  });
  expect(event).toMatchObject({
    webinarPlan: { scheduledAt: occurrences[1].startsAt },
  });
});

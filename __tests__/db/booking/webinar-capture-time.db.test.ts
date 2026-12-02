/**
 * A lapsed webinar hold's capture is judged by the signed capture event's own time, never by when the payment
 * started, through the real webhook route and the sweeper's re-drive of the row it stored, on Postgres. A ₹500
 * webinar starts at 10:00 and the hold lapsed at 09:50; the payment started at 09:59 and the event arrives at 10:02.
 */
import {
  CONFIRMED,
  deliverSigned,
  redriveStored,
  RELEASED,
  seatOutcome,
  signWebhooksWithSuiteSecret,
  webinarHold,
} from "./harness-webhook";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds";

jest.mock("next/server", () =>
  jest.requireActual("./harness-webhook").afterCollectorMock(),
);
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/payments/webhooks/ensure-channels", () => ({
  ...jest.requireActual("../../../lib/payments/webhooks/ensure-channels"),
  ensureChannelsForAppointment: jest.fn(async () => ({ ensured: true })),
}));
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../../lib/cron/with-cron-lock"),
  withCronLock: (_job: string, _opts: unknown, run: () => Promise<unknown>) =>
    run(),
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const MIN = 60_000;

/** The lapsed hold: the webinar started two minutes ago, the hold lapsed ten minutes before that, the payment a minute before it. */
async function lapsedHold() {
  const startsAt = new Date(Date.now() - 2 * MIN);
  const hold = await webinarHold({
    startsAt,
    expiresAt: new Date(startsAt.getTime() - 10 * MIN),
    paymentStartedAt: new Date(startsAt.getTime() - MIN),
  });
  seatedOn.push(hold.webinar.appointmentId);
  return {
    ...hold,
    capturedAt: (offsetMs: number) => new Date(startsAt.getTime() + offsetMs),
  };
}

describe("a lapsed webinar hold's capture event delivered after the start", () => {
  it("releases the seat and refunds ₹500 when the gateway captured at 10:01", async () => {
    const hold = await lapsedHold();

    await deliverSigned(hold.event(hold.capturedAt(MIN)));

    expect(await seatOutcome(hold)).toEqual(RELEASED);
  });

  it("confirms the seat when the gateway captured at 09:59:30 and the event was delayed", async () => {
    const hold = await lapsedHold();

    await deliverSigned(hold.event(hold.capturedAt(-30_000)));

    expect(await seatOutcome(hold)).toEqual(CONFIRMED);
  });

  it.each([
    ["captured at 10:01", MIN, RELEASED],
    ["captured at 09:59:30", -30_000, CONFIRMED],
  ])(
    "decides the same from the stored row when the delivery crashed before dispatch (%s), and a replay changes nothing",
    async (_label, offsetMs, expected) => {
      const hold = await lapsedHold();
      const event = hold.event(hold.capturedAt(offsetMs));

      await deliverSigned(event, { run: false });
      await redriveStored(hold.paymentId);
      expect(await seatOutcome(hold)).toEqual(expected);

      await redriveStored(hold.paymentId);
      await deliverSigned(event);
      expect(await seatOutcome(hold)).toEqual(expected);
    },
  );
});

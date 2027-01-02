/** @vitest-environment node */
/** A booking its member pays whole gives them back the refunded share by itself, whichever door ends it, and shows the figure it sends. */
import { expect, it, vi } from "vitest";

import {
  CHARGE,
  type Door,
  DOORS,
  type Kind,
  KINDS,
  PAY,
  PRICE,
  type Rail,
  refundRows,
  stateOf,
  WALLET,
} from "./harness-member-paid";
import { walletOf } from "./harness-extra-session";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/backoffice/maintenance-gate", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyDoorsOpenMock(),
);
runAsRegisteredPlatform();

/** How much of the price a door gives back, in quarters, and whether the use of the limit stays. */
type Row = [door: Door, kind: Kind, share: number, keepsUse?: true];
const WHOLE = 1;
const ROWS: Row[] = [
  ["the learner cancels 6 days before", "consultation", WHOLE],
  ["the learner cancels 10 hours before", "consultation", 0.5, true],
  ["the learner cancels 1 hour before", "consultation", 0, true],
  ["the learner leaves", "webinar", WHOLE],
  ["the learner leaves", "class", WHOLE],
  ["the expert cancels", "consultation", WHOLE],
  ["the expert cancels", "webinar", WHOLE],
  ["the expert cancels", "class", WHOLE],
  ["our team cancels", "consultation", WHOLE],
  ["our team cancels", "webinar", WHOLE],
  ["our team cancels", "class", WHOLE],
  ["the expert was absent", "consultation", WHOLE],
  ["the expert was absent", "webinar", WHOLE],
  ["the expert was absent", "class", 0.25],
  ["a session was lost to our side", "consultation", WHOLE],
  ["a session was lost to our side", "webinar", WHOLE],
  ["a session was lost to our side", "class", 0.25],
  ["an incident was declared", "consultation", WHOLE],
  ["an incident was declared", "webinar", WHOLE],
  ["an incident was declared", "class", 0.25],
  ["the organiser removes the learner", "webinar", WHOLE],
  ["the organiser removes the learner", "class", WHOLE],
  ["the learner is banned", "consultation", WHOLE],
  ["the learner is banned", "webinar", WHOLE],
  ["the learner is banned", "class", WHOLE],
  ["the expert is banned", "consultation", WHOLE],
  ["the expert is banned", "webinar", WHOLE],
  ["the expert is banned", "class", WHOLE],
];

const TERMS: [paid: boolean, rail: Rail][] = [
  [true, "INVOICE"],
  [false, "INVOICE"],
  [true, "WALLET"],
];
const cases = ROWS.flatMap((row) =>
  TERMS.map(([paid, rail]) => ({
    name: `${row[0]}, a ${row[1]}, ${paid ? "paid" : "not paid"}, ${rail}`,
    row,
    paid,
    rail,
  })),
);

it.each(cases)(
  "$name: every side gets the same share",
  async ({ row: [door, kind, share, keepsUse], paid, rail }) => {
    const sessions = kind === "class" ? 4 : 1;
    const c = await KINDS[kind](paid, rail);
    expect(c).toMatchObject({ parentPaise: 0, chargePaise: CHARGE * sessions });

    const shown = await DOORS[door](c);

    const back = CHARGE * sessions * share;
    const state = await stateOf(c);
    expect(state).toEqual({
      memberBack: paid ? back : 0,
      stillAsked: paid || share === WHOLE ? [] : [CHARGE * sessions - back],
      told: paid || share === 0 ? 0 : 1,
      pay: PAY * sessions * (1 - share),
      used: keepsUse ? 1 : sessions * (1 - share),
      past: share === WHOLE ? 0 : 1,
      booking: 0,
      owed: null,
      findings: [],
    });
    if (rail === "WALLET") expect(await walletOf(c)).toBe(WALLET);
    // A webinar or a class shows its host one total for every seat: the money that goes back.
    if (shown) {
      expect(shown).toEqual(
        shown.wholeEvent
          ? {
              wholeEvent: true,
              booking: paid ? back : 0,
              back: 0,
              cancelled: paid ? 0 : back,
            }
          : { booking: 0, back: paid ? back : 0, cancelled: paid ? 0 : back },
      );
    }
    expect(await refundRows(c)).toMatchObject(
      share === 0
        ? []
        : [
            {
              amountPaise: 0,
              metadata: {
                memberPaid: {
                  pricePaise: PRICE * sessions * share,
                  sentPaise: paid ? back : 0,
                },
              },
            },
          ],
    );
  },
);

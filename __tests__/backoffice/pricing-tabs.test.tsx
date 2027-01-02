/**
 * Prices, discount codes and referrals: what each screen says before a change,
 * what it sends (parsed by its route), and what a refusal leaves on screen.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  reads,
  refusal,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { OPEN_TRY_NOTE } from "@/components/dashboard/backoffice/money/once-key";
import { DiscountCodesTab } from "@/components/dashboard/backoffice/pricing/DiscountCodesTab";
import { FeeScheduleTab } from "@/components/dashboard/backoffice/pricing/FeeScheduleTab";
import { TrialPricingTab } from "@/components/dashboard/backoffice/pricing/TrialPricingTab";
import { CreditsTab } from "@/components/dashboard/backoffice/referrals/CreditsTab";
import { FeeWaiversTab } from "@/components/dashboard/backoffice/referrals/FeeWaiversTab";
import { HeldReferralsPanel } from "@/components/dashboard/backoffice/referrals/HeldReferralsPanel";
import { ProgramEconomicsTab } from "@/components/dashboard/backoffice/referrals/ProgramEconomicsTab";
import { POST as approveFees } from "@/app/api/admin/fee-schedules/[scheduleId]/approve/route";
import { POST as proposeFees } from "@/app/api/admin/fee-schedules/route";
import { PATCH as trialPrice } from "@/app/api/admin/trial-pricing/route";
import { POST as makeCode } from "@/app/api/admin/discount-codes/route";
import { PATCH as changeCode } from "@/app/api/admin/discount-codes/[codeId]/route";
import { PATCH as programme } from "@/app/api/admin/referrals/config/route";
import { POST as giveCredit } from "@/app/api/admin/referrals/credits/route";
import { POST as takeCredit } from "@/app/api/admin/referrals/credits/[creditId]/reverse/route";
import { POST as decideHeld } from "@/app/api/admin/referrals/held/[referralId]/route";
import { POST as givePlace } from "@/app/api/admin/referrals/founding-waivers/route";
import { POST as waivers } from "@/app/api/admin/referrals/waivers/route";
import type { DiscountCodeRow } from "@/lib/backoffice/discount-codes";
import { istDayEnd } from "@/lib/backoffice/list-date-range";
import { formatOperatorInstant } from "@/lib/time/operator-zone";

const REASON = "agreed with the team";
const why = (label: string | RegExp = "Reason") => type(label, REASON);
afterEach(() => {
  vi.useRealTimers();
});

describe("our fee", () => {
  const FEES = "/api/admin/fee-schedules";
  const page = {
    schedules: [
      {
        id: "sched-1",
        marketplaceBps: 1250,
        ownLinkBps: 500,
        effectiveFrom: "2026-12-20T00:00:00.000Z",
        approvedAt: null,
        createdAt: "2026-12-09T00:00:00.000Z",
        reason: "Card costs went up",
        maker: { id: "a-2", name: "Bela Shah", email: "b@example.test" },
        checker: null,
      },
    ],
    active: { marketplaceBps: 2000, ownLinkBps: 500 },
    example: {
      sessionPaise: 100_000,
      gstPaise: 18_000,
      marketplace: { platformFeePaise: 20_000, expertReceivesPaise: 80_000 },
      ownLink: { platformFeePaise: 5_000, expertReceivesPaise: 95_000 },
    },
    total: 1,
    page: 1,
    limit: 20,
  };

  it("is a percentage with one session priced at it, from the server's own figures", async () => {
    serve({ [FEES]: page });
    renderConsole(<FeeScheduleTab />);
    expect(
      await screen.findByText(
        "20% on a normal booking, 5% through an expert’s own link",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/On a ₹1,000 session we keep ₹200, GST is ₹180/),
    ).toBeInTheDocument();
    expect(screen.getByText(/own link, we keep ₹50/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/bps|basis point|2000/i);
  });

  it("is read by staff, who can propose and approve nothing", async () => {
    serve({ [FEES]: page });
    renderConsole(<FeeScheduleTab />, { role: "STAFF" });
    expect(await screen.findByText("Waiting for approval")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Propose|Approve/ }),
    ).toBeNull();
  });

  it("is proposed from the fees in force, as exact basis points and the India time typed", async () => {
    serve({ [FEES]: page, [`POST ${FEES}`]: {} });
    renderConsole(<FeeScheduleTab />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Propose new fees" }),
    );
    expect(screen.getByLabelText("Fee on a normal booking (%)")).toHaveValue(
      "20",
    );
    type("From when (India time)", "2099-01-01T10:00");
    why();
    const send = screen.getByRole("button", { name: "Propose them" });
    // A third decimal is refused, never rounded.
    type("Fee on a normal booking (%)", "12.555");
    expect(send).toBeDisabled();
    type("Fee on a normal booking (%)", "4");
    expect(
      screen.getByText("It can’t be more than the fee on a normal booking."),
    ).toBeInTheDocument();
    type("Fee on a normal booking (%)", "12.25");
    await confirm("Propose them");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({
      marketplaceBps: 1225,
      ownLinkBps: 500,
      effectiveFrom: "2099-01-01T04:30:00.000Z",
      reason: REASON,
    });
    expect(bodyOf(proposeFees).safeParse(sent()[0].body).success).toBe(true);
  });

  it("is approved with APPROVE typed, beside what it is now, and says it can't be taken back", async () => {
    serve({ [FEES]: page, [`POST ${FEES}/sched-1/approve`]: {} });
    renderConsole(<FeeScheduleTab />);
    press("Approve", await row(/12\.5% on a normal booking/));
    const shown = await dialog();
    expect(shown.getByRole("note")).toHaveTextContent(
      /Earlier orders keep the fees they were quoted\. You can’t take this back/,
    );
    expect(shown.getByText("12.5%, 20% now")).toBeInTheDocument();
    expect(shown.getByText("Card costs went up")).toBeInTheDocument();
    why("Why you are approving");
    expect(
      shown.getByRole("button", { name: "Approve these fees" }),
    ).toBeDisabled();
    type(/to confirm/, "APPROVE");
    await confirm("Approve these fees");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(approveFees).safeParse(sent()[0].body).success).toBe(true);
  });
});

describe("the lowest trial price", () => {
  const TRIAL = "/api/admin/trial-pricing";
  async function open(answer: unknown) {
    serve({
      [TRIAL]: { minTrialPricePaise: 4_900 },
      [`PATCH ${TRIAL}`]: answer,
    });
    renderConsole(<TrialPricingTab />);
    expect(await screen.findByText("₹49")).toBeInTheDocument();
    press("Change it");
    why();
  }

  it("is saved in paise, and only once it differs", async () => {
    await open({});
    const save = screen.getByRole("button", { name: "Save it" });
    expect(save).toBeDisabled();
    type("Lowest price (₹)", "49.00");
    expect(save).toBeDisabled();
    type("Lowest price (₹)", "49.005");
    expect(save).toBeDisabled();
    type("Lowest price (₹)", "99.5");
    await confirm("Save it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({
      minTrialPricePaise: 9_950,
      reason: REASON,
    });
    expect(bodyOf(trialPrice).safeParse(sent()[0].body).success).toBe(true);
  });

  it.each([
    ["FLOOR_CHANGED", /Someone else changed it while you were editing/],
    ["FLOOR_UNCHANGED", /already this amount, so nothing was saved/],
  ])("says a %s refusal in plain words", async (code, says) => {
    await open(refusal(code, "The trial-price floor…"));
    type("Lowest price (₹)", "99");
    await confirm("Save it");
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/floor/i);
  });
});

describe("discount codes", () => {
  const CODES = "/api/admin/discount-codes";
  const ID = "0193a1b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b";
  const code = (over: Partial<DiscountCodeRow> = {}): DiscountCodeRow => ({
    id: ID,
    code: "WELCOME10",
    description: "Welcome offer",
    discountType: "PERCENTAGE",
    percentBps: 1000,
    amountPaise: null,
    currency: "INR",
    isActive: true,
    expiresAt: null,
    maxUses: 100,
    currentUses: 0,
    maxDiscountPaise: 30_000,
    referencedByPayment: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  });
  const open = (codes: DiscountCodeRow[], routes: object = {}, path = "") => {
    serve({
      [CODES]: { codes, total: codes.length, page: 1, limit: 20 },
      ...routes,
    });
    renderConsole(<DiscountCodesTab />, { path });
  };

  it("say what each gives, its uses and state, and are never deleted", async () => {
    open([
      code(),
      code({
        id: "c-2",
        code: "FLAT200",
        discountType: "FIXED_AMOUNT",
        percentBps: null,
        amountPaise: 20_000,
        maxDiscountPaise: null,
        maxUses: null,
        currentUses: 12,
        isActive: false,
      }),
    ]);
    const first = await row("WELCOME10");
    expect(
      first.getByText(/10% off, up to ₹300 · used 0 of 100/),
    ).toBeInTheDocument();
    expect(first.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    const second = await row("FLAT200");
    expect(second.getByText(/₹200 off · used 12/)).toBeInTheDocument();
    expect(second.getByText("Paused")).toBeInTheDocument();
    expect(second.getByRole("button", { name: "Turn on" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  });

  it("send the search and state in the address", async () => {
    open([], {}, "?q=welcome&state=USED_UP&page=1");
    await screen.findByText("Nothing matches these filters");
    expect(Object.fromEntries(reads(CODES)[0].searchParams)).toEqual({
      q: "welcome",
      state: "USED_UP",
      page: "1",
      limit: "20",
    });
  });

  it("can be paused, in words that say what stops", async () => {
    open([code()], { [`PATCH ${CODES}/${ID}`]: {} });
    press("Pause", await row("WELCOME10"));
    expect(
      (await dialog()).getByText(/Orders already placed keep their discount/),
    ).toBeInTheDocument();
    why();
    await confirm("Pause it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({ isActive: false, reason: REASON });
  });

  it("are made from the form as the route takes them", async () => {
    open([], { [`POST ${CODES}`]: {} });
    await screen.findByText("No discount codes yet");
    press("Make a code");
    type("Code", "CAMPUS20");
    type("Percent off", "20");
    type("How many times it works", "50");
    why();
    await confirm("Make the code");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(makeCode).parse(sent()[0].body)).toMatchObject({
      code: "CAMPUS20",
      discountType: "PERCENTAGE",
      percentBps: 2000,
      maxUses: 50,
    });
  });

  it.each([
    ["a counted use", { currentUses: 3 }],
    ["a payment that names it", { referencedByPayment: true }],
  ])(
    "keep what they give after %s, and an edit sends only what changed",
    async (_name, over) => {
      open([code(over)], { [`PATCH ${CODES}/${ID}`]: {} });
      press("Change", await row("WELCOME10"));
      expect(
        screen.getByText(/what it gives can’t change any more/),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("Code")).toBeDisabled();
      expect(screen.getByLabelText("Percent off")).toBeDisabled();
      expect(screen.queryByRole("radio")).toBeNull();
      type("How many times it works", "50");
      why();
      await confirm("Save it");
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0].body).toMatchObject({
        maxUses: 50,
        seen: { maxUses: code(over).maxUses },
        reason: REASON,
      });
      expect(bodyOf(changeCode).safeParse(sent()[0].body).success).toBe(true);
    },
  );

  it("keep the form open on a refusal", async () => {
    open([code()], {
      [`PATCH ${CODES}/${ID}`]: refusal(
        "CODE_CHANGED",
        "This code was changed by someone else.",
      ),
    });
    press("Change", await row("WELCOME10"));
    type("How many times it works", "50");
    why();
    await confirm("Save it");
    expect(
      await screen.findByText("This code was changed by someone else."),
    ).toBeInTheDocument();
  });
});

describe("the referral programme", () => {
  const CONFIG = "/api/admin/referrals/config";
  const config = {
    id: "singleton",
    isActive: true,
    isPaused: false,
    monthlyBudgetPaise: 500_000,
    currentPeriod: new Date().toISOString().slice(0, 7),
    currentMonthSpentPaise: 400_000,
    referrerRewardPaise: 30_000,
    discountBps: 1000,
    discountMaxPaise: 30_050,
    redemptionCapBps: 2000,
    minOrderPaise: 50_000,
    creditExpiryDays: 180,
    qualifyWindowDays: 30,
    perCodeLifetimeCap: 50,
    perReferrerYearlyCapPaise: 1_000_000,
    weeklyVestCap: 5,
    expertYearlyReferralCap: 10,
    expertWaiverSessions: 3,
    expertWaiverDays: 90,
    expertReferralBudgetPaise: 0,
    holdSameIpReferrals: 3,
    holdSameDeviceReferrals: null,
    holdWindowDays: 30,
    version: 7,
  };
  async function change(answer: unknown = {}) {
    serve({ [CONFIG]: { config }, [`PATCH ${CONFIG}`]: answer });
    renderConsole(<ProgramEconomicsTab />);
    expect(await screen.findByText(/₹4,000/)).toBeInTheDocument();
    press("Change it");
    why();
  }

  it("is saved over the version it was read at, shares as basis points", async () => {
    await change();
    type("The friend gets off (%)", "12.5");
    type("The person who brings a friend gets (₹)", "350");
    fireEvent.click(screen.getByLabelText(/^Paused/));
    await confirm("Save it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toEqual({
      expectedVersion: 7,
      isPaused: true,
      monthlyBudgetPaise: 500_000,
      referrerRewardPaise: 35_000,
      discountBps: 1250,
      discountMaxPaise: 30_050,
      redemptionCapBps: 2000,
      minOrderPaise: 50_000,
      holdSameIpReferrals: 3,
      holdSameDeviceReferrals: null,
      holdWindowDays: 30,
      reason: REASON,
    });
    expect(bodyOf(programme).safeParse(sent()[0].body).success).toBe(true);
  });

  it.each(["12.345", "101", "-5"])(
    "sends nothing for the share %j",
    async (typed) => {
      await change();
      type("Credit can pay, of an order (%)", typed);
      await confirm("Save it");
      expect(
        await screen.findByText(/percentages from 0 to 100/),
      ).toBeInTheDocument();
      expect(sent()).toHaveLength(0);
    },
  );

  it("sets when a person checks a referral, and switches a rule off with an empty field", async () => {
    await change();
    expect(
      screen.getByText(
        "From 3 friends from one internet connection, in 30 days",
      ),
    ).toBeInTheDocument();
    type("Friends from one internet connection", "");
    type("Friends from one device", "4");
    type("Counted over (days)", "");
    await confirm("Save it");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body).toMatchObject({
      holdSameIpReferrals: null,
      holdSameDeviceReferrals: 4,
      holdWindowDays: null,
    });
    expect(bodyOf(programme).safeParse(sent()[0].body).success).toBe(true);
  });

  it.each(["1", "2.5", "two"])(
    "sends nothing for a check from %j friends",
    async (typed) => {
      await change();
      type("Friends from one device", typed);
      await confirm("Save it");
      expect(
        await screen.findByText(/A check needs at least 2 friends/),
      ).toBeInTheDocument();
      expect(sent()).toHaveLength(0);
    },
  );

  it("shows who changed it first instead of saving over them", async () => {
    await change(refusal("VERSION_CONFLICT", "It changed while you read it."));
    await confirm("Save it");
    expect(
      await screen.findByText("It changed while you read it."),
    ).toBeInTheDocument();
  });
});

const USERS = "/api/admin/users";
const found = {
  users: [
    {
      id: "0193a1b2-7c3d-7e4f-8a5b-6c7d8e9f0a11",
      name: "Sana Qureshi",
      email: "sana@example.test",
      role: "CONSUMER",
    },
  ],
};
/** Searches for the person and picks them, as a keyboard user does. */
async function pickPerson() {
  const box = screen.getByRole("combobox", {
    name: /Who gets it|Which expert/,
  });
  fireEvent.change(box, { target: { value: "sana" } });
  await screen.findByText(/sana@example\.test/);
  fireEvent.keyDown(box, { key: "Enter" });
}

describe("credit", () => {
  const CREDITS = "/api/admin/referrals/credits";
  const credit = {
    id: "cr-1",
    amountPaise: 50_000,
    usedAmountPaise: 12_000,
    remainingAmountPaise: 38_000,
    currency: "INR",
    source: "COMPENSATION",
    reason: null,
    expiresAt: null,
    reversedAt: null,
    reversedReason: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    user: { ...found.users[0], referralCode: null },
    usages: [],
  };
  const list = (data: object[]) => ({
    data,
    total: data.length,
    page: 1,
    limit: 25,
    totalPages: 1,
  });
  async function give(answer: unknown, rupees = "500") {
    serve({ [CREDITS]: list([]), [USERS]: found, [`POST ${CREDITS}`]: answer });
    renderConsole(<CreditsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Give credit" }));
    await pickPerson();
    type("How much (₹)", rupees);
    why();
  }

  it("is given to the person picked, up to ₹10,000, which asks for PAY on screen", async () => {
    await give({}, "10000.01");
    const shown = await dialog();
    expect(shown.getByRole("note")).toHaveTextContent(/can’t be taken back/);
    expect(
      shown.getByText("₹10,000 is the most in one credit."),
    ).toBeInTheDocument();
    expect(shown.getByRole("button", { name: "Give it" })).toBeDisabled();
    type("How much (₹)", "10000");
    expect(shown.getByRole("button", { name: "Give ₹10,000" })).toBeDisabled();
    type(/to confirm/, "PAY");
    await confirm("Give ₹10,000");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(giveCredit).parse(sent()[0].body)).toMatchObject({
      userId: found.users[0].id,
      amountPaise: 1_000_000,
      source: "COMPENSATION",
      expiresAt: null,
    });
  });

  it("is never given twice when an answer was lost: the next try carries the same key", async () => {
    let tries = 0;
    await give(() => {
      tries += 1;
      if (tries === 1) throw new TypeError("network");
      // Said before the door looks for the key, so the first try is still open.
      if (tries === 2) return refusal("REAUTH_REQUIRED", "Sign in again.", 403);
      return {};
    });
    await confirm("Give ₹500");
    expect(await screen.findByText(OPEN_TRY_NOTE)).toBeInTheDocument();
    await confirm("Give ₹500");
    expect(await screen.findByText("Sign in again.")).toBeInTheDocument();
    // Closed and opened again, it is still that one that has to be finished, for that person.
    press("Cancel", await dialog());
    press("Give credit");
    const shown = await dialog();
    expect(shown.getByText(OPEN_TRY_NOTE)).toBeInTheDocument();
    expect(shown.getByText(REASON)).toBeInTheDocument();
    expect(shown.queryByLabelText("How much (₹)")).toBeNull();
    await confirm("Give ₹500");
    await waitFor(() => expect(sent()).toHaveLength(3));
    const [first, ...later] = sent().map((r) => r.body);
    expect(first.idempotencyKey).toBeTruthy();
    expect(later).toEqual([first, first]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    press("Give credit");
    expect((await dialog()).getByLabelText("How much (₹)")).toHaveValue("");
  });

  it("is searched after a pause in typing, and cleared at once", async () => {
    vi.useFakeTimers();
    serve({ [CREDITS]: list([]) });
    renderConsole(<CreditsTab />, { role: "STAFF" });
    const asked = () => reads(CREDITS).map((url) => url.searchParams.get("q"));
    const box = screen.getByLabelText("Search credit");
    fireEvent.change(box, { target: { value: "REF42" } });
    expect(asked()).not.toContain("REF42");
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(asked()).toContain("REF42");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(box).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Give credit" })).toBeNull();
  });

  it("is taken back only as far as it is unspent, and says so", async () => {
    serve({
      [CREDITS]: list([credit]),
      [`POST ${CREDITS}/cr-1/reverse`]: refusal(
        "NOTHING_LEFT",
        "They have spent it.",
      ),
    });
    renderConsole(<CreditsTab />);
    press("Take back", await row("Sana Qureshi"));
    const shown = await dialog();
    expect(shown.getByText("₹120, which stays spent")).toBeInTheDocument();
    why();
    await confirm("Take back ₹380");
    expect(await screen.findByText("They have spent it.")).toBeInTheDocument();
    expect(bodyOf(takeCredit).safeParse(sent()[0].body).success).toBe(true);
  });
});

describe("free sessions for experts", () => {
  const WAIVERS = "/api/admin/referrals/waivers";
  // 10:00 IST on 10 January 2027; 15 January ends at 00:00 IST on the 16th.
  const NOW = new Date("2027-01-10T04:30:00.000Z");
  const END_OF_15_JAN = "2027-01-15T18:30:00.000Z";

  it("last until the end of the India day typed", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    expect(istDayEnd("2027-01-15")?.toISOString()).toBe(END_OF_15_JAN);
    expect(istDayEnd("2027-02-30")).toBeNull();
    serve({
      [WAIVERS]: { data: [], total: 0, page: 1, limit: 25, totalPages: 1 },
      [USERS]: found,
      [`POST ${WAIVERS}`]: {},
    });
    renderConsole(<FeeWaiversTab />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Give free sessions" }),
    );
    await pickPerson();
    why();
    type("Until which day", "2027-01-09");
    expect(
      screen.getByRole("button", { name: "Give 3 free sessions" }),
    ).toBeDisabled();
    type("Until which day", "2027-01-15");
    await confirm("Give 3 free sessions");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(waivers).parse(sent()[0].body)).toMatchObject({
      action: "GRANT",
      expertUserId: found.users[0].id,
      waiverReason: "REFERRED_EXPERT",
      sessionsGranted: 3,
      expiresAt: END_OF_15_JAN,
    });
  });
});

describe("founding experts", () => {
  const WAIVERS = "/api/admin/referrals/waivers";
  const FOUNDING = "/api/admin/referrals/founding-waivers";
  const EXPERT_PROFILE = "0193a1b2-7c3d-7e4f-8a5b-6c7d8e9f0a22";
  const places = (over: object = {}) => ({
    data: [],
    granted: 18,
    cap: 30,
    remaining: 12,
    sessionsPerGrant: 3,
    validityDays: 90,
    ...over,
  });
  const waiver = {
    id: "w-1",
    expertProfileId: EXPERT_PROFILE,
    reason: "FOUNDING_EXPERT",
    sessionsRemaining: 2,
    expiresAt: "2099-03-01T00:00:00.000Z",
    referralId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    expertProfile: {
      id: EXPERT_PROFILE,
      userId: found.users[0].id,
      user: found.users[0],
    },
    referral: null,
  };
  const open = (
    over: object = {},
    routes: object = {},
    role: "ADMIN" | "STAFF" = "ADMIN",
  ) => {
    serve({
      [FOUNDING]: places(over),
      [WAIVERS]: {
        data: [waiver],
        total: 1,
        page: 1,
        limit: 25,
        totalPages: 1,
      },
      [USERS]: {
        users: [{ ...found.users[0], expertProfileId: EXPERT_PROFILE }],
      },
      ...routes,
    });
    renderConsole(<FeeWaiversTab />, { role });
  };

  it("say how many places are left and what one gives, and list who has one", async () => {
    open();
    expect(
      await screen.findByText("18 of 30 places given, 12 left"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Each gets 3 free sessions, to use within 90 days."),
    ).toBeInTheDocument();
    press("See who has one");
    await waitFor(() =>
      expect(reads(WAIVERS).at(-1)?.searchParams.get("reason")).toBe(
        "FOUNDING_EXPERT",
      ),
    );
  });

  it("a place goes to one approved expert, with a reason", async () => {
    open({}, { [`POST ${FOUNDING}`]: {} });
    fireEvent.click(
      await screen.findByRole("button", { name: "Give a place" }),
    );
    const shown = await dialog();
    expect(shown.getByText("11")).toBeInTheDocument();
    await pickPerson();
    expect(reads(USERS).at(-1)?.searchParams.get("verified")).toBe("yes");
    why();
    await confirm("Give 3 free sessions");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(givePlace).parse(sent()[0].body)).toEqual({
      expertProfileId: EXPERT_PROFILE,
      reason: REASON,
    });
  });

  it("the end date shown follows the programme when it changes under the dialog", async () => {
    let validityDays = 90;
    open(
      {},
      {
        [FOUNDING]: () => places({ validityDays }),
        [`POST ${FOUNDING}`]: () => {
          validityDays = 30;
          return refusal("CAP_REACHED", "Not this time.");
        },
      },
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Give a place" }),
    );
    const shown = await dialog();
    const until = (days: number) =>
      formatOperatorInstant(new Date(Date.now() + days * 86_400_000), "date");
    expect(shown.getByText(until(90))).toBeInTheDocument();
    await pickPerson();
    why();
    await confirm("Give 3 free sessions");
    expect(await shown.findByText(until(30))).toBeInTheDocument();
  });

  it.each([
    [{ granted: 30, remaining: 0 }, "All 30 places are given"],
    [
      { sessionsPerGrant: null, validityDays: null },
      "The programme isn’t set up yet, so no place can be given.",
    ],
  ])("offer no place when none can be given: %o", async (over, says) => {
    open(over);
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Give a place" })).toBeNull();
  });

  it("are read by staff, who give and take away nothing", async () => {
    open({}, {}, "STAFF");
    expect(await screen.findByText(/12 left/)).toBeInTheDocument();
    await screen.findByText("Sana Qureshi");
    expect(screen.queryByRole("button", { name: /Give|Take away/ })).toBeNull();
  });

  it("ending one says the place stays used", async () => {
    open({}, { [`POST ${WAIVERS}`]: {} });
    press("Take away", await row("Sana Qureshi"));
    expect(
      (await dialog()).getByText("Stays used, and they can’t get another"),
    ).toBeInTheDocument();
    why();
    await confirm("Take them away");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(waivers).parse(sent()[0].body)).toMatchObject({
      action: "REVOKE",
      waiverId: "w-1",
    });
  });
});

describe("held referrals", () => {
  const HELD = "/api/admin/referrals/held";
  const page = {
    data: [
      {
        id: "ref-1",
        heldAt: "2026-12-08T04:00:00.000Z",
        heldReason: "SAME_IP",
        signedUpAt: "2026-12-01T04:00:00.000Z",
        qualifiedAt: null,
        referredUser: { id: "u-f", name: "Ira Sen", email: "i@x.test" },
        referralCode: {
          code: "ASHA50",
          user: { id: "u-a", name: "Asha Rao", email: "a@x.test" },
        },
        qualifyingPayment: null,
      },
    ],
    total: 1,
    page: 1,
    limit: 25,
    totalPages: 1,
  };

  it.each([
    ["Let it count", "RELEASE", null],
    ["Refuse", "VOID", /Asha Rao never gets the reward/],
  ])("%s sends %s", async (button, decision, warns) => {
    serve({ [HELD]: page, [`POST ${HELD}/ref-1`]: {} });
    renderConsole(<HeldReferralsPanel />);
    press(button, await row("Ira Sen, brought by Asha Rao"));
    const shown = await dialog();
    if (warns) expect(shown.getByRole("note")).toHaveTextContent(warns);
    else expect(shown.queryByRole("note")).toBeNull();
    why();
    await confirm(/^(Let it count|Refuse it)$/);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(decideHeld).parse(sent()[0].body)).toEqual({
      decision,
      reason: REASON,
    });
    expect(toast).toHaveBeenCalled();
  });

  it("say a failed read failed, never that all is done", async () => {
    serve({ [HELD]: reply(500, {}) });
    renderConsole(<HeldReferralsPanel />);
    expect(
      await screen.findByText("Held referrals could not be loaded"),
    ).toBeInTheDocument();
    expect(screen.queryByText("All caught up")).toBeNull();
  });
});

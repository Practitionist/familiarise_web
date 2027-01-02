/**
 * The onboarding wizard from the outside. Every answer on screen reaches the
 * draft, comes back after a reload and survives Back, a late load and sign out;
 * a new expert with nowhere else to be ends on the finish page. The draft and
 * submit actions are replaced.
 */
// TextEncoder for the draft's size gate; jsdom has none.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../booking-algorithm/setup";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const h = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  clear: vi.fn(),
  seed: vi.fn(),
  signOut: vi.fn(),
  submit: vi.fn(),
  replace: vi.fn(),
  session: { data: { user: { id: "u1", email: "riya@example.com" } } },
}));

vi.mock("../../actions/onboarding-draft.action", () => ({
  loadOnboardingDraftAction: h.load,
  saveOnboardingDraftAction: h.save,
  clearOnboardingDraftAction: h.clear,
}));
vi.mock("../../actions/forms/onboarding.action", () => ({
  addExpertIdentityAction: vi.fn(),
  updateOnboardingInformationAction: h.submit,
  loadIdentitySeedAction: h.seed,
}));
vi.mock("../../lib/auth-client", () => ({ useSession: () => h.session }));
vi.mock("../../lib/auth/sign-out", () => ({ signOutEverywhere: h.signOut }));
vi.mock("../../utils/onboarding-telemetry", () => ({
  trackOnboardingEvent: vi.fn(),
}));
vi.mock("../../hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: "Asia/Kolkata", isLoading: false }),
}));
vi.mock("next/font/google", () => ({
  Hanken_Grotesk: () => ({ variable: "" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: h.replace }),
}));

import { OnboardingWizard } from "@/app/form/onboarding/OnboardingWizard";
import {
  addSlot,
  stubResizeObserver,
  typeSlot,
} from "../fixtures/availability-editor";

type Saved = {
  currentStep: number;
  payload: Record<string, unknown>;
};

const lastSave = (): Saved => h.save.mock.calls.at(-1)![0] as Saved;
const SAVE_WAIT = { timeout: 4000 };

/** Waits until a save satisfies `check`. */
const saved = (check: (draft: Saved) => void) =>
  waitFor(() => {
    expect(h.save).toHaveBeenCalled();
    check(lastSave());
  }, SAVE_WAIT);

const draft = (
  payload: Record<string, unknown>,
  currentStep: number,
  path = "EXPERT",
) => ({
  success: true as const,
  draft: {
    path,
    currentStep,
    payload: { path, ...payload },
    version: 1,
    quarantined: false,
  },
});

const PERSON = {
  name: "Riya Menon",
  email: "riya@example.com",
  dateOfBirth: new Date("1998-04-02"),
};
const EXPERTISE = {
  description: "I run mock interviews.",
  experience: 7,
  domain: { id: "d1", name: "Technology" },
  subDomains: [],
  tags: [],
};

const open = (addIdentity = false, hostOrgsEnabled = false) =>
  render(
    <OnboardingWizard
      addIdentity={addIdentity}
      missingProfile={false}
      hostOrgsEnabled={hostOrgsEnabled}
    />,
  );

const nameField = () => screen.findByLabelText(/full name/i, {}, SAVE_WAIT);
const type = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });
const press = (name: RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  // The delete-account dialog reads the screen width, which jsdom does not answer.
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  stubResizeObserver();
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  h.load.mockReset().mockResolvedValue({ success: true, draft: null });
  h.save.mockReset().mockResolvedValue({ success: true, version: 2 });
  h.clear.mockReset().mockResolvedValue({ success: true });
  h.seed.mockReset().mockResolvedValue({ success: false, error: "none" });
  h.signOut.mockReset();
  h.replace.mockReset();
  h.submit.mockReset().mockResolvedValue({
    success: true,
    user: { expertProfileId: "e1" },
  });
  window.history.replaceState(null, "", "/form/onboarding");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes("experts/meta")
          ? {
              data: {
                domains: [{ id: "d1", name: "Technology" }],
                subdomains: [],
                tags: [],
              },
            }
          : { invites: [] },
    })),
  );
  return () => {
    cleanup();
    vi.unstubAllGlobals();
  };
});

describe("answers on screen are saved before Continue", () => {
  it("saves what is typed on the first step", async () => {
    open();
    const field = await nameField();
    await waitFor(() => expect(h.load).toHaveBeenCalled());
    type(field, "Aman Verma");
    await saved((d) => expect(d.payload.name).toBe("Aman Verma"));
  }, 15_000);

  it("saves hours as they are added", async () => {
    h.load.mockResolvedValue(draft({ ...PERSON, ...EXPERTISE }, 2));
    open();
    await screen.findByRole("button", { name: "Continue" }, SAVE_WAIT);
    await screen.findAllByText(/Monday/, {}, SAVE_WAIT);
    addSlot("Monday");
    typeSlot("Monday", 1, "09:00", "10:00");
    await saved((d) => expect(d.payload.weeklySlots).toHaveLength(1));
  }, 15_000);
});

describe("Back keeps what was typed", () => {
  it("keeps unsubmitted answers of the step being left", async () => {
    h.load.mockResolvedValue(draft({ ...PERSON, ...EXPERTISE }, 1));
    open();
    const headline = await screen.findByLabelText(/headline/i, {}, SAVE_WAIT);
    type(headline, "HR lead");
    press(/^back$/i);
    await nameField();
    await saved((d) => {
      expect(d.currentStep).toBe(0);
      expect(d.payload.headline).toBe("HR lead");
    });
  }, 15_000);
});

describe("a draft that loads late", () => {
  it("leaves someone who is already typing where they are", async () => {
    let land!: (value: unknown) => void;
    h.load.mockReturnValue(new Promise((resolve) => (land = resolve)));
    open();
    const field = await nameField();
    fireEvent.keyDown(field, { key: "A" });
    type(field, "Aman");
    land(draft({ ...PERSON, ...EXPERTISE }, 3));
    await screen.findByRole("button", { name: /step 4/i }, SAVE_WAIT);
    expect(
      (screen.getByLabelText(/full name/i) as HTMLInputElement).value,
    ).toBe("Aman");
  }, 15_000);

  it("is not overridden by the account details in add mode", async () => {
    h.seed.mockResolvedValue({
      success: true,
      seed: { name: "Account Name", email: "riya@example.com" },
    });
    h.load.mockResolvedValue(draft({ ...PERSON, name: "Typed Name" }, 0));
    open(true);
    const field = (await nameField()) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe("Typed Name"), SAVE_WAIT);
  }, 15_000);
});

describe("a deploy while the form is open", () => {
  /** What Next throws in the browser once the server no longer knows this build's actions. */
  const oldBuild = () =>
    Object.assign(
      new Error('Server Action "7f" was not found on the server.'),
      {
        name: "UnrecognizedActionError",
      },
    );

  it("says so at the first save that can't land, with a refresh, and not a fault to retry", async () => {
    h.save.mockRejectedValue(oldBuild());
    open();
    const field = await nameField();
    await waitFor(() => expect(h.load).toHaveBeenCalled());
    type(field, "Aman Verma");
    expect(
      await screen.findByText("The app was updated", {}, SAVE_WAIT),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    expect(screen.queryByText("We save your answers as you go")).toBeNull();
  }, 15_000);

  it("a save that fails for another reason shows nothing, as before", async () => {
    h.save.mockRejectedValue(new TypeError("Failed to fetch"));
    open();
    const field = await nameField();
    await waitFor(() => expect(h.load).toHaveBeenCalled());
    type(field, "Aman Verma");
    await waitFor(() => expect(h.save).toHaveBeenCalled(), SAVE_WAIT);
    expect(screen.queryByText("The app was updated")).toBeNull();
  }, 15_000);
});

describe("leaving", () => {
  it("saves the last keystrokes before signing out", async () => {
    open();
    const field = await nameField();
    await waitFor(() => expect(h.load).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    type(field, "Aman Verma");
    press(/sign out/i);
    await waitFor(() => expect(h.signOut).toHaveBeenCalled(), SAVE_WAIT);
    expect(lastSave().payload.name).toBe("Aman Verma");
  }, 15_000);
});

describe("start over", () => {
  it("empties the form on screen and saves none of the old answers", async () => {
    h.load.mockResolvedValue(draft(PERSON, 0, "LEARNER"));
    open();
    const field = (await nameField()) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe("Riya Menon"), SAVE_WAIT);
    type(field, "Old Answer");
    await saved((d) => expect(d.payload.name).toBe("Old Answer"));
    h.save.mockClear();
    press(/start over/i);
    expect(h.clear).not.toHaveBeenCalled();
    press(/delete and start over/i);
    await waitFor(() => expect(h.clear).toHaveBeenCalled());
    await waitFor(async () =>
      expect(((await nameField()) as HTMLInputElement).value).toBe(""),
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const [input] of h.save.mock.calls) {
      expect((input as Saved).payload.name).toBeUndefined();
    }
  }, 15_000);
});

describe("consent", () => {
  it("is never written to the draft", async () => {
    h.load.mockResolvedValue(draft({ ...PERSON, ...EXPERTISE }, 3));
    open();
    const terms = await screen.findByRole(
      "checkbox",
      { name: /terms and conditions/i },
      SAVE_WAIT,
    );
    fireEvent.click(terms);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await saved((d) => expect(d.payload.name).toBe("Riya Menon"));
    for (const [input] of h.save.mock.calls) {
      expect((input as Saved).payload).not.toHaveProperty("termsAccepted");
    }
  }, 15_000);

  it("is asked again before a saved later step opens", async () => {
    h.load.mockResolvedValue(draft({ ...PERSON, ...EXPERTISE }, 4));
    open();
    await screen.findByRole(
      "checkbox",
      { name: /terms and conditions/i },
      SAVE_WAIT,
    );
  }, 15_000);
});

describe("the organisation steps", () => {
  const org = { ...PERSON };
  const consentAndContinue = async () => {
    fireEvent.click(
      await screen.findByRole(
        "checkbox",
        { name: /terms and conditions/i },
        SAVE_WAIT,
      ),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /privacy policy/i }));
    press(/^(continue|finish)$/i);
  };

  it("saves what is typed and the sub-step reached", async () => {
    h.load.mockResolvedValue(draft(org, 1, "ORGANISATION"));
    open();
    await consentAndContinue();
    const name = await screen.findByLabelText(
      /organi[sz]ation name/i,
      {},
      SAVE_WAIT,
    );
    type(name, "Sample Company");
    await saved((d) =>
      expect(d.payload.organisation).toMatchObject({
        answers: { name: "Sample Company" },
      }),
    );
    type(screen.getByLabelText(/billing email/i), "accounts@sample.example");
    press(/^(next|continue)$/i);
    await saved((d) =>
      expect(d.payload.organisation).toMatchObject({ stepKey: "billing" }),
    );
  }, 15_000);

  it("brings them back after a reload, once the terms are agreed again", async () => {
    h.load.mockResolvedValue(
      draft(
        {
          ...org,
          organisation: {
            stepKey: "invite-team",
            answers: {
              name: "Sample Company",
              inviteEmails: ["neha@sample.example"],
            },
          },
        },
        2,
        "ORGANISATION",
      ),
    );
    open();
    await consentAndContinue();
    await screen.findByText("neha@sample.example", {}, SAVE_WAIT);
  }, 15_000);
  it("keeps them through Back to the step before", async () => {
    h.load.mockResolvedValue(draft(org, 1, "ORGANISATION"));
    open();
    await consentAndContinue();
    type(
      await screen.findByLabelText(/organi[sz]ation name/i, {}, SAVE_WAIT),
      "Sample Company",
    );
    press(/^back$/i);
    await screen.findByRole(
      "checkbox",
      { name: /terms and conditions/i },
      SAVE_WAIT,
    );
    press(/^(continue|finish)$/i);
    const name = await screen.findByLabelText(
      /organi[sz]ation name/i,
      {},
      SAVE_WAIT,
    );
    expect((name as HTMLInputElement).value).toBe("Sample Company");
  }, 15_000);
});

describe("host organisations", () => {
  const hosting = {
    ...PERSON,
    organisation: {
      stepKey: "org-info",
      answers: {
        name: "Sample Company",
        billingEmail: "accounts@sample.example",
        canHost: true,
      },
    },
  };
  const openSteps = async (hostOrgsEnabled: boolean) => {
    h.load.mockResolvedValue(draft(hosting, 2, "ORGANISATION"));
    open(false, hostOrgsEnabled);
    fireEvent.click(
      await screen.findByRole(
        "checkbox",
        { name: /terms and conditions/i },
        SAVE_WAIT,
      ),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /privacy policy/i }));
    press(/^continue$/i);
    await screen.findByLabelText(/organisation name/i, {}, SAVE_WAIT);
  };

  it("offers nothing to host, and drops a saved choice, while the flag is off", async () => {
    await openSteps(false);
    expect(screen.queryByText("Host experts")).toBeNull();
    press(/^continue$/i);
    await saved((d) =>
      expect(d.payload.organisation).toMatchObject({
        stepKey: "billing",
        answers: { canHost: false },
      }),
    );
  }, 15_000);

  it("keeps the choice and says the shares while the flag is on", async () => {
    await openSteps(true);
    screen.getByText("Host experts");
    screen.getByText(/10% to Familiarise, 10% to you and 80% to the expert/);
  }, 15_000);
});

describe("finishing as an expert", () => {
  const complete = {
    ...PERSON,
    ...EXPERTISE,
    scheduleType: "WEEKLY",
    weeklySlots: [
      {
        startDay: "MONDAY",
        endDay: "MONDAY",
        startTimeUtc: 270,
        endTimeUtc: 450,
      },
    ],
  };
  const finish = async () => {
    h.load.mockResolvedValue(draft(complete, 3));
    open();
    fireEvent.click(
      await screen.findByRole(
        "checkbox",
        { name: /terms and conditions/i },
        SAVE_WAIT,
      ),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /privacy policy/i }));
    press(/^continue$/i);
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /finish and send/i },
        SAVE_WAIT,
      ),
    );
    await waitFor(() => expect(h.submit).toHaveBeenCalled(), SAVE_WAIT);
  };

  it("ends on the finish page when nothing else is waiting", async () => {
    await finish();
    await screen.findByRole(
      "heading",
      { name: "You’re all set, Riya" },
      SAVE_WAIT,
    );
    expect(h.replace).not.toHaveBeenCalled();
  }, 15_000);

  it("goes straight back to a waiting checkout", async () => {
    window.history.replaceState(
      null,
      "",
      "/form/onboarding?callbackUrl=%2Fcheckout%2Fplans%2Fp1",
    );
    await finish();
    await waitFor(
      () => expect(h.replace).toHaveBeenCalledWith("/checkout/plans/p1"),
      SAVE_WAIT,
    );
    expect(screen.queryByText(/you’re all set/i)).toBeNull();
  }, 15_000);
});

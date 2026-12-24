/**
 * Settings › Account's privacy sections: the deletion section says what erasure
 * does to the person's files, recordings, products and complaints, as `scrubUser`
 * does it, and the complaint form sends what its route accepts and shows the case it filed.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "u_1", email: "asha@example.com" } },
  }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/auth/sign-out", () => ({ signOutEverywhere: vi.fn() }));
vi.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: vi.fn() }));
// The list and the dialog's sentence are pinned here; the dialog's own behaviour has its own suites.
vi.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: ({ description }: { description: string }) => (
    <p data-testid="confirm-description">{description}</p>
  ),
}));

import {
  DeleteAccountSection,
  GrievanceSection,
} from "@/components/dashboard/account/PrivacySection";
import { PrivacyComplaintSchema } from "@/schemas/privacy-complaint";

it("lists the files, recordings and products that erasure deletes or keeps", () => {
  render(<DeleteAccountSection />);
  const text = document.body.textContent ?? "";
  expect(screen.getByText("Your files are deleted:")).toBeTruthy();
  expect(text).toContain(
    "profile photos, intro video, certificate files and verification documents",
  );
  expect(text).toContain("the cover images of your own plans and products");
  expect(text).toContain(
    "A privacy complaint you made stays on file as a support case, with what you wrote erased, and so does a report about you that we have not decided yet.",
  );
  expect(text).toContain(
    "recordings of your one-to-one sessions and trials, whether you hosted or attended them",
  );
  expect(screen.getByText("Digital products:")).toBeTruthy();
  expect(text).toContain(
    "Products you sell yourself are taken off sale and their files deleted, so buyers can no longer download them.",
  );
  expect(text).toContain(
    "Products an organisation sells stay with the organisation.",
  );
  expect(text).toContain(
    "Free products you claimed are removed; a paid purchase is kept only as a payment record.",
  );
});

it("says class and webinar recordings are kept, and the dialog names the exception", () => {
  render(<DeleteAccountSection />);
  const text = document.body.textContent ?? "";
  expect(
    screen.getByText("Class and webinar recordings are kept:"),
  ).toBeTruthy();
  expect(text).toContain(
    "Recordings of classes and webinars you hosted or attended are not deleted with your account. People who booked them can still watch them until they are deleted on the usual schedule: 1 year after a webinar or after a class's last session, or sooner if the organisation running it set a shorter time.",
  );
  expect(screen.getByTestId("confirm-description")).toHaveTextContent(
    "Your personal data and files will be erased, except the records and the class and webinar recordings listed above. All active consents will be withdrawn and your account permanently closed. This cannot be undone.",
  );
});

it("sends a complaint the route accepts and shows its reference and where to follow it", async () => {
  const send = vi.fn(async function (
    _url: RequestInfo | URL,
    _init?: RequestInit,
  ) {
    return {
      ok: true,
      json: async () => ({ referenceNumber: "FAM-2026-000042" }),
    };
  });
  // jsdom has no Response; the form reads only `ok` and `json()`.
  globalThis.fetch = send as unknown as typeof fetch;
  render(<GrievanceSection />);
  fireEvent.change(screen.getByLabelText("Subject"), {
    target: { value: "  My data was shared " },
  });
  fireEvent.change(screen.getByLabelText("What happened?"), {
    target: { value: "My phone number was shown to another learner." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send complaint" }));

  expect(await screen.findByText("FAM-2026-000042")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "your support cases" }),
  ).toHaveAttribute("href", "/dashboard/go/auto/support");
  const [url, init] = send.mock.calls[0];
  expect(url).toBe("/api/compliance/grievances");
  expect(PrivacyComplaintSchema.parse(JSON.parse(String(init?.body)))).toEqual({
    subject: "My data was shared",
    description: "My phone number was shown to another learner.",
  });
});

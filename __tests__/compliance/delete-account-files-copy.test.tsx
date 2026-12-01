/**
 * The account deletion section says what erasure does to the person's files,
 * recordings and digital products, as `scrubUser` does it.
 */
import { render, screen } from "@testing-library/react";

jest.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "u_1", email: "asha@example.com" } },
  }),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/auth/sign-out", () => ({ signOutEverywhere: jest.fn() }));
jest.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: jest.fn() }));
// The list is pinned here; the dialog's own behaviour has its own suites.
jest.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

import { DeleteAccountSection } from "@/components/dashboard/account/PrivacySection";

it("lists the files, recordings and products that erasure deletes or keeps", () => {
  render(<DeleteAccountSection />);
  const text = document.body.textContent ?? "";
  expect(screen.getByText("Your files are deleted:")).toBeTruthy();
  expect(text).toContain(
    "profile photos, intro video, certificate files and verification documents",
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

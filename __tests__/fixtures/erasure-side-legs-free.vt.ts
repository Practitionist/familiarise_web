/**
 * Imported for its effect, ahead of the module under test: the erasure legs
 * for profile files, uploads, the mail footprint, the person's own words, tax
 * identity, the referral code, kept records and the notice address do nothing.
 */
import { vi } from "vitest";
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub.vt")
    >("../fixtures/profile-files-erasure-stub.vt"),
);
vi.mock("../../lib/storage/multipart-upload", () => ({
  abortUserUploadsTx: vi.fn(async () => []),
  releaseErasedUserUploads: vi.fn(async () => []),
  retryErasedUserUploads: vi.fn(async () => []),
}));
vi.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: vi.fn(),
}));
vi.mock("../../lib/compliance/erasure/own-words", () => ({
  clearBookingWords: vi.fn(async () => []),
  scrubUnbookedWordsTx: vi.fn(),
  scrubUnbookedPlansTx: vi.fn(),
}));
vi.mock("../../lib/compliance/erasure/tax-and-referral", () => ({
  scrubTaxIdentityTx: vi.fn(),
  retireReferralCodeTx: vi.fn(),
}));
vi.mock(
  "../../lib/compliance/erasure/kept-records",
  async () =>
    await vi.importActual<typeof import("../fixtures/kept-records-stub.vt")>(
      "../fixtures/kept-records-stub.vt",
    ),
);
vi.mock("../../lib/compliance/erasure/notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/notices")
  >("../../lib/compliance/erasure/notices")),
  noteNoticeAddressTx: vi.fn(),
}));

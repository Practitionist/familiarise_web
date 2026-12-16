/**
 * Imported for its effect, ahead of the module under test: the erasure legs
 * for profile files, uploads, the mail footprint, the person's own words, tax
 * identity, the referral code, kept records and the notice address do nothing.
 */
jest.mock("../../lib/compliance/erasure/profile-files", () =>
  jest.requireActual("../fixtures/profile-files-erasure-stub"),
);
jest.mock("../../lib/storage/multipart-upload", () => ({
  abortUserUploadsTx: jest.fn(async () => []),
  releaseErasedUserUploads: jest.fn(async () => []),
  retryErasedUserUploads: jest.fn(async () => []),
}));
jest.mock("../../lib/compliance/erasure/mail-footprint", () => ({
  scrubMailFootprintTx: jest.fn(),
}));
jest.mock("../../lib/compliance/erasure/own-words", () => ({
  clearBookingWords: jest.fn(async () => []),
  scrubUnbookedWordsTx: jest.fn(),
  scrubUnbookedPlansTx: jest.fn(),
}));
jest.mock("../../lib/compliance/erasure/tax-and-referral", () => ({
  scrubTaxIdentityTx: jest.fn(),
  retireReferralCodeTx: jest.fn(),
}));
jest.mock("../../lib/compliance/erasure/kept-records", () => ({
  scrubPresenceTx: jest.fn(async () => 0),
  anonymiseOwnReviewsTx: jest.fn(),
}));
jest.mock("../../lib/compliance/erasure/notices", () => ({
  ...jest.requireActual("../../lib/compliance/erasure/notices"),
  noteNoticeAddressTx: jest.fn(),
}));

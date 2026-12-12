/** Imported for its effect, ahead of the module under test: every vendor an erasure calls succeeds at once. */
jest.mock(
  "../../lib/supabase-storage-core",
  () => jest.requireActual("./fake-object-storage").fakeStorageCore,
);
jest.mock("../../lib/storage/r2-client", () => ({
  ...jest.requireActual("../../lib/storage/r2-client"),
  isR2Configured: () => true,
  listR2Keys: async () => ({ keys: [], truncated: false }),
  deleteR2Object: async () => ({ success: true }),
}));
jest.mock("../../lib/stream-client", () => ({
  ...jest.requireActual("./erasure-stream-client-stub"),
  withStreamCircuitBreaker: (run: () => unknown) => run(),
}));
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));
jest.mock("../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("../../lib/payments/core/razorpay"),
  deleteRazorpayCustomerTokens: async () => undefined,
  eraseRazorpayCustomerPii: async () => undefined,
}));
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../lib/payments/payouts/razorpay-payouts"),
  getRazorpayPayoutsService: () => ({
    deactivateFundAccount: async () => undefined,
    deactivateContact: async () => undefined,
  }),
}));

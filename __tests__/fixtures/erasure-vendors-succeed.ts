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
  isRazorpayPayoutsConfigured: () => true,
  getRazorpayPayoutsService: () => mockRazorpayX,
}));

/**
 * A RazorpayX double that keeps the contacts and fund accounts it holds active, so a test can see
 * what an erasure leaves behind. `beforeCreate` runs inside the next create, before it answers.
 */
export const mockRazorpayX = {
  active: new Set<string>(),
  created: 0,
  validations: new Map<string, unknown>(),
  beforeCreate: undefined as (() => Promise<void>) | undefined,
  /** While true, deactivation is refused as RazorpayX would refuse it when unreachable. */
  refuseDeactivation: false,
  async create(prefix: string) {
    const before = this.beforeCreate;
    this.beforeCreate = undefined;
    if (before) await before();
    this.created += 1;
    const id = `${prefix}_${this.created}_${Date.now()}`;
    this.active.add(id);
    return { id };
  },
  createContact() {
    return this.create("cont");
  },
  createFundAccount() {
    return this.create("fa");
  },
  async fetchFundAccountValidation(id: string) {
    return this.validations.get(id);
  },
  async deactivateFundAccount(id: string) {
    if (this.refuseDeactivation) throw new Error("RazorpayX is unreachable");
    this.active.delete(id);
  },
  async deactivateContact(id: string) {
    if (this.refuseDeactivation) throw new Error("RazorpayX is unreachable");
    this.active.delete(id);
  },
};

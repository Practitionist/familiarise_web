/** Imported for its effect, ahead of the module under test: every vendor an erasure calls succeeds at once. */
import { vi } from "vitest";
vi.mock(
  "../../lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("./fake-object-storage")>(
        "./fake-object-storage",
      )
    ).fakeStorageCore,
);
vi.mock("../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/storage/r2-client")>(
    "../../lib/storage/r2-client",
  )),
  isR2Configured: () => true,
  listR2Keys: async () => ({ keys: [], truncated: false }),
  deleteR2Object: async () => ({ success: true }),
}));
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("./erasure-stream-client-stub")>(
    "./erasure-stream-client-stub",
  )),
  withStreamCircuitBreaker: (run: () => unknown) => run(),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
  removeSubscriber: async () => undefined,
}));
vi.mock("../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/core/razorpay")>(
    "../../lib/payments/core/razorpay",
  )),
  deleteRazorpayCustomerTokens: async () => undefined,
  eraseRazorpayCustomerPii: async () => undefined,
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/razorpay-payouts")
  >("../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  getRazorpayPayoutsService: () => mockRazorpayX,
}));

/**
 * A RazorpayX double that keeps the contacts and fund accounts it holds active, so a test can see
 * what an erasure leaves behind. `beforeCreate` runs inside the next create, before it answers.
 */
const mockRazorpayX = vi.hoisted(() => ({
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
}));
export { mockRazorpayX };

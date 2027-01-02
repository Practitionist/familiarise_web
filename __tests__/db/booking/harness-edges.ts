/**
 * `vi.mock` factories for the edges a database-tier route suite stubs, and
 * the handle on the refund door `../setup.ts` stubs. A factory module must not
 * import the route under test, so nothing here does.
 */

/** The user `requireApiAuth` answers with; a suite sets it per test. */
import { vi, type Mock } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
export const sessionUser = { current: null as null | Record<string, unknown> };

/** One request's own user, over `sessionUser`: two people act at once without sharing who is signed in. */
export const requestUser = new AsyncLocalStorage<Record<string, unknown>>();

/** What `requireOrgAccess` answers with; a suite that drives an organisation's routes sets it. */
export const orgOperator = { current: null as null | object };

/** Auth answers `sessionUser` and `orgOperator`, never privileged. */
export async function authHelpersMock(): Promise<object> {
  const actual: typeof import("../../../lib/auth-helpers") =
    await vi.importActual<typeof import("../../../lib/auth-helpers")>(
      "../../../lib/auth-helpers",
    );
  return {
    ...actual,
    requireOrgAccess: async (
      ...args: Parameters<typeof actual.requireOrgAccess>
    ) => orgOperator.current ?? actual.requireOrgAccess(...args),
    requireApiAuth: async () => ({
      session: { user: requestUser.getStore() ?? sessionUser.current },
    }),
    isPrivileged: () => false,
  };
}

/** No rate limit. */
export async function rateLimitMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
      "../../../lib/rate-limit",
    )),
    applyRateLimit: async () => null,
  };
}

/** The gateway barrel: no order is minted unless a case sets one, and a cancel answers nothing. */
export function gatewayMock(): object {
  return {
    __esModule: true,
    createPaymentIntent: vi.fn(),
    cancelPaymentIntent: vi.fn(async () => undefined),
  };
}

/** Chat access revocation does nothing. */
export function chatRevocationMock(): object {
  return {
    revokeEndedSeatAccess: vi.fn(async () => undefined),
    persistSeatRevocation: vi.fn(async () => undefined),
    persistSeatRevocationInTx: vi.fn(async () => null),
    // A due revocation another suite left in the shared database is drained as done.
    redriveAccessRevocation: vi.fn(async () => null),
  };
}

/** Staged notifications are staged for real and never flushed. */
export function noFlushMock(): object {
  return {
    __esModule: true,
    flushNotificationsAfter: vi.fn(async () => undefined),
  };
}

/** The gateway reads a discovery suite answers: one payment, and a page of each list. */
export const gatewayReads = {
  fetchPayment: vi.fn(),
  listRefunds: vi.fn(),
  fetchRefund: vi.fn(),
  listDisputes: vi.fn(),
};

/** The Razorpay core with a client that only reads a payment, the refund list from `gatewayReads`, and no breaker. */
export async function razorpayCoreMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/payments/core/razorpay")
    >("../../../lib/payments/core/razorpay")),
    listRazorpayRefundsCreatedBetween: (...a: unknown[]) =>
      gatewayReads.listRefunds(...a),
    fetchRazorpayRefundEntity: (...a: unknown[]) =>
      gatewayReads.fetchRefund(...a),
    getRazorpayClient: () => ({
      payments: { fetch: (...a: unknown[]) => gatewayReads.fetchPayment(...a) },
    }),
    withRazorpaySdkTimeout: (_op: string, call: () => Promise<unknown>) =>
      call(),
  };
}

/** The dispute client with its list read from `gatewayReads`. */
export async function razorpayDisputesMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/payments/core/razorpay-disputes")
    >("../../../lib/payments/core/razorpay-disputes")),
    listRazorpayDisputes: (...a: unknown[]) => gatewayReads.listDisputes(...a),
  };
}

/** The stubbed refund door every suite shares (see `../setup.ts`). */
export const refundDoor =
  (await import("../../../lib/payments/operations/booking-refund")) as unknown as {
    refundBookingPayment: Mock;
  };

/** The back-office operator an Ops door suite acts as; a suite seeds the user and sets `id` (and `role` for STAFF). */
export const opsAdmin: { id: string; role: "ADMIN" | "STAFF" } = {
  id: "",
  role: "ADMIN",
};

/** Back-office auth answers `opsAdmin`, freshly signed in, so step-up passes. */
export async function opsAdminAuthMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
      "../../../lib/auth-helpers",
    )),
    requireBackofficeSurface: async () => ({
      session: {
        user: { id: opsAdmin.id, role: opsAdmin.role },
        session: { createdAt: new Date() },
      },
    }),
  };
}

/** No money-ops budget is spent. */
export function moneyBudgetMock(): object {
  return {
    __esModule: true,
    assertMoneyOpsBudget: vi.fn(async () => undefined),
  };
}

/** The gateway barrel for a checkout: every order gets a fresh id, a cancel answers nothing, and a refund succeeds. */
export function orderGatewayMock(): object {
  return {
    __esModule: true,
    createPaymentIntent: vi.fn(async function () {
      return {
        id: `order_${globalThis.crypto.randomUUID()}`,
        client_secret: null,
      };
    }),
    cancelPaymentIntent: vi.fn(async () => undefined),
    createRefund: vi.fn(async ({ amount }: { amount: number }) => ({
      refundId: `rfnd_${globalThis.crypto.randomUUID()}`,
      amount,
      currency: "INR",
      status: "SUCCEEDED",
    })),
  };
}

/** Every consent check passes. */
export function consentGrantedMock(): object {
  return { __esModule: true, checkConsent: vi.fn(async () => true) };
}

/** While on, every email's template throws, as a broken template would. */
export const renderFault = { on: false };

const failIfRenderFault = () => {
  if (renderFault.on) throw new Error("template threw");
};

/** Emails render to a fixed body, so staging never loads the templates. */
export function renderedEmailMock(): object {
  return {
    __esModule: true,
    renderEmail: async () => {
      failIfRenderFault();
      return { html: "<p>rendered</p>", text: "rendered" };
    },
  };
}

/** While set, the outbox write of this email type throws, as a dropped connection would. */
export const stageFault = { emailType: null as string | null };

const writeFault = (emailType: string) =>
  emailType === stageFault.emailType
    ? Promise.reject(new Error(`outbox write failed: ${emailType}`))
    : null;

/** `lib/email/deliver` whose outbox writes, one at a time or in bulk, throw for `stageFault.emailType`. */
export async function stageFaultMock(): Promise<object> {
  const actual: typeof import("../../../lib/email/deliver") =
    await vi.importActual<typeof import("../../../lib/email/deliver")>(
      "../../../lib/email/deliver",
    );
  return {
    ...actual,
    stage: (...args: Parameters<typeof actual.stage>) =>
      writeFault(args[1]) ?? actual.stage(...args),
    stageScreened: (...args: Parameters<typeof actual.stageScreened>) =>
      writeFault(args[2]) ?? actual.stageScreened(...args),
  };
}

/** Emails render to their real markup without React Email's ESM renderer, so a suite can read the copy it stages. */
export async function markupEmailMock(): Promise<object> {
  const { renderToStaticMarkup } =
    await vi.importActual<typeof import("react-dom/server")>(
      "react-dom/server",
    );
  return {
    __esModule: true,
    renderEmail: async (element: import("react").ReactElement) => {
      failIfRenderFault();
      const html = renderToStaticMarkup(element);
      return { html, text: html };
    },
  };
}

/** Holds the checkout at its last read before the seat write until `release` resolves; pricing's earlier reads are `skip`ped. */
export const priorSeatRead = {
  skip: 0,
  release: null as null | (() => Promise<void>),
};

/** The checkout's seat reads, with {@link priorSeatRead} gating the prior-seat read. */
export async function priorSeatReadMock(): Promise<object> {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/seats")
  >("../../../lib/payments/checkout/seats");
  return {
    ...actual,
    findPriorSeatPayment: async (
      ...args: Parameters<typeof actual.findPriorSeatPayment>
    ) => {
      const prior = await actual.findPriorSeatPayment(...args);
      if (priorSeatRead.skip > 0) {
        priorSeatRead.skip -= 1;
        return prior;
      }
      const release = priorSeatRead.release;
      priorSeatRead.release = null;
      await release?.();
      return prior;
    },
  };
}

/** A one-shot hook run between a route's first reads and its transaction, standing in for a request that commits first. */
export const nextTransactionHook = {
  current: null as null | (() => Promise<void>),
};

/** `withSerializableRetry` that first runs and clears `nextTransactionHook`. */
export async function serializableRetryWithHookMock(): Promise<object> {
  const actual = await vi.importActual<
    typeof import("../../../lib/db/serializable-retry")
  >("../../../lib/db/serializable-retry");
  return {
    ...actual,
    withSerializableRetry: async <T>(
      fn: () => Promise<T>,
      maxRetries?: number,
    ) => {
      const hook = nextTransactionHook.current;
      nextTransactionHook.current = null;
      if (hook) await hook();
      return actual.withSerializableRetry(fn, maxRetries);
    },
  };
}

/** The checkout commit's payment rows in write order; with `conflictFirst`, the first loses a write conflict after it lands. */
export const commitWrites = { written: [] as string[], conflictFirst: false };

/** `commit/payment-row` recording into `commitWrites`, the first write answering P2034 when `conflictFirst` is set. */
export async function conflictingPaymentRowMock(): Promise<object> {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/commit/payment-row")
  >("../../../lib/payments/checkout/commit/payment-row");
  return {
    ...actual,
    writeCheckoutPayment: async (
      ...args: Parameters<typeof actual.writeCheckoutPayment>
    ) => {
      const row = await actual.writeCheckoutPayment(...args);
      commitWrites.written.push(row.id);
      if (commitWrites.conflictFirst && commitWrites.written.length === 1) {
        const { Prisma } =
          await vi.importActual<typeof import("@prisma/client")>(
            "@prisma/client",
          );
        throw new Prisma.PrismaClientKnownRequestError(
          "serialization failure",
          {
            code: "P2034",
            clientVersion: "test",
          },
        );
      }
      return row;
    },
  };
}

/** The money doors are open: the maintenance flag lives in Redis, which the database tier does not run. */
export async function moneyDoorsOpenMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/backoffice/maintenance-gate")
    >("../../../lib/backoffice/maintenance-gate")),
    assertMoneyDoorsOpen: async () => undefined,
  };
}

/** Review surfaces are never purged from the public cache. */
export async function reviewCacheKeptMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../../lib/data/public-cache")>(
      "../../../lib/data/public-cache",
    )),
    purgeReviewSurfaces: vi.fn(),
  };
}

/** A job runs without its cron lease. */
export async function cronLockPassThroughMock(): Promise<object> {
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/cron/with-cron-lock")
    >("../../../lib/cron/with-cron-lock")),
    withCronLock: (
      _job: string,
      _opts: unknown,
      run: (lease: { signal: AbortSignal }) => Promise<unknown>,
    ) => run({ signal: new AbortController().signal }),
  };
}

/** A one-shot pause of the next occurrence write to `to`, inside its transaction. */
interface WritePause {
  to: string | null;
  pause: null | (() => Promise<void>);
}

/** Pauses `before` an occurrence write runs and `after` it lands. */
export const occurrenceWritePauses: { before: WritePause; after: WritePause } =
  {
    before: { to: null, pause: null },
    after: { to: null, pause: null },
  };

async function runPause(slot: WritePause, to: string): Promise<void> {
  const { pause } = slot;
  if (!pause || slot.to !== to) return;
  slot.pause = null;
  await pause();
}

/** `lib/booking/transitions` whose occurrence writes honour {@link occurrenceWritePauses}. */
export async function pausingTransitionsMock(): Promise<object> {
  const actual: typeof import("../../../lib/booking/transitions") =
    await vi.importActual<typeof import("../../../lib/booking/transitions")>(
      "../../../lib/booking/transitions",
    );
  return {
    ...actual,
    transitionOccurrenceCompletion: async (
      ...args: Parameters<typeof actual.transitionOccurrenceCompletion>
    ) => {
      await runPause(occurrenceWritePauses.before, args[1].to);
      const moved = await actual.transitionOccurrenceCompletion(...args);
      await runPause(occurrenceWritePauses.after, args[1].to);
      return moved;
    },
  };
}

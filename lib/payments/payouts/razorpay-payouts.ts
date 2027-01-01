/**
 * RazorpayX Payouts Integration
 * Handles fund transfers to experts via RazorpayX Payouts API
 *
 * API Documentation: https://razorpay.com/docs/api/x/payouts/
 */

import * as Sentry from "@sentry/nextjs";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { goLiveProblem } from "@/lib/payments/go-live";
import { PaymentError } from "@/lib/payments/core/types";
import crypto from "crypto";
import { z } from "zod";

// ============================================
// Types
// ============================================

export interface RazorpayXConfig {
  keyId: string;
  keySecret: string;
  accountNumber: string; // RazorpayX account number
  webhookSecret?: string;
}

export interface CreateContactRequest {
  name: string;
  email: string;
  contact?: string;
  type: "vendor" | "customer" | "employee" | "self";
  referenceId?: string;
  notes?: Record<string, string>;
}

export interface Contact {
  id: string;
  entity: string;
  name: string;
  email: string;
  contact: string;
  type: string;
  referenceId?: string;
  batchId?: string;
  active: boolean;
  createdAt: number;
}

export interface CreateFundAccountRequest {
  contactId: string;
  accountType: "bank_account" | "vpa";
  bankAccount?: {
    name: string;
    ifsc: string;
    accountNumber: string;
  };
  vpa?: {
    address: string; // UPI ID
  };
}

export interface FundAccount {
  id: string;
  entity: string;
  contactId: string;
  accountType: string;
  bankAccount?: {
    ifsc: string;
    bankName: string;
    name: string;
    notes: string[];
    accountNumber: string;
  };
  vpa?: {
    username: string;
    handle: string;
    address: string;
  };
  active: boolean;
  createdAt: number;
}

export interface CreatePayoutRequest {
  fundAccountId: string;
  amount: number; // in paise
  currency: string;
  mode: "NEFT" | "RTGS" | "IMPS" | "UPI";
  /**
   * Default system purposes in RazorpayX (`https://razorpay.com/docs/api/x/payouts/create/bank-account/`).
   * Note: RazorpayX's built-in system purposes use SPACES (`"utility bill"`, `"vendor bill"`),
   * whereas `"utility_bill"` / `"vendor_bill"` require a custom purpose created in the RazorpayX Dashboard.
   */
  purpose:
    | "refund"
    | "cashback"
    | "payout"
    | "salary"
    | "utility bill"
    | "vendor bill"
    | "utility_bill"
    | "vendor_bill";
  queueIfLowBalance?: boolean;
  referenceId?: string;
  narration?: string;
  notes?: Record<string, string>;
  idempotencyKey: string; // Required from March 2025
  /** When the calling run must be done (ms epoch); the request is abandoned by then. */
  deadlineAt?: number;
  /** The calling run's lease; once it aborts the request is not started. */
  signal?: AbortSignal;
  /** Runs immediately before the request is sent; a throw means nothing is sent. */
  beforeSend?: () => Promise<void>;
}

export interface RazorpayPayout {
  id: string;
  entity: string;
  fundAccountId: string;
  amount: number;
  currency: string;
  mode: string;
  purpose: string;
  fees: number;
  tax: number;
  status: RazorpayPayoutStatus;
  utr?: string; // Unique Transaction Reference
  referenceId?: string;
  narration?: string;
  batchId?: string;
  /** @deprecated RazorpayX marks top-level `failure_reason` deprecated in favor of `status_details`. */
  failureReason?: string;
  failure_reason?: string | null;
  status_details?: {
    description?: string | null;
    source?: string | null;
    reason?: string | null;
  } | null;
  createdAt: number;
}

export type RazorpayPayoutStatus =
  | "queued"
  | "pending"
  | "processing"
  | "processed"
  | "reversed"
  | "cancelled"
  | "rejected"
  // Terminal failure state returned by the Payouts Entity; the webhook
  // mappers already handle payout.failed events, so the fetch-side type
  // must model it too or a poller switch on remote.status cannot compile.
  | "failed";

export interface PayoutWebhookEvent {
  entity: string;
  accountId: string;
  event: string;
  containsArray: boolean;
  payload: {
    payout: {
      entity: RazorpayPayout;
    };
  };
  createdAt: number;
}

/**
 * The `fund_account.validation` entity as RazorpayX returns it, for both the
 * standard penny drop (`results`) and the reverse penny drop
 * (`validation_results` + `upi_intent`). Only the fields we read are typed.
 */
export interface FundAccountValidationEntity {
  id: string;
  entity: "fund_account.validation";
  status: "created" | "completed" | "failed";
  reference_id?: string | null;
  utr?: string | null;
  results?: {
    account_status?: "active" | "inactive" | "invalid" | "" | null;
    registered_name?: string | null;
    name_match_score?: number | string | null;
    bank_account?: {
      bank_routing_code?: string | null;
      ifsc?: string | null;
      account_number?: string | null;
      bank_name?: string | null;
      account_type?: string | null;
    } | null;
  } | null;
  validation_results?: {
    account_status?: "active" | "inactive" | "invalid" | "" | null;
    registered_name?: string | null;
    name_match_score?: number | string | null;
    bank_account?: {
      bank_routing_code?: string | null;
      ifsc?: string | null;
      account_number?: string | null;
      bank_name?: string | null;
      account_type?: string | null;
    } | null;
  } | null;
  upi_intent?: {
    intent_url?: string | null;
    gpay_url?: string | null;
    phonepe_url?: string | null;
    paytm_url?: string | null;
    bhim_url?: string | null;
    encoded_qr_code?: string | null;
  } | null;
  status_details?: {
    description?: string | null;
    reason?: string | null;
  } | null;
}

/** The one shape every caller reads, whichever validation produced it. */
export interface FundAccountValidationSummary {
  id: string;
  status: "created" | "completed" | "failed";
  referenceId: string | null;
  accountStatus: "valid" | "invalid" | "unknown";
  registeredName: string | null;
  nameMatchScore: number | null;
  failureReason: string | null;
  /** Present only on a completed reverse penny drop; never persisted whole. */
  bankAccount: {
    accountNumber: string;
    ifsc: string;
    bankName: string | null;
    accountType: string | null;
  } | null;
  /** Present only on a freshly created reverse penny drop. */
  upiIntent: {
    intentUrl: string | null;
    gpayUrl: string | null;
    phonepeUrl: string | null;
    paytmUrl: string | null;
    bhimUrl: string | null;
    encodedQrCode: string | null;
  } | null;
}

export function summariseFundAccountValidation(
  raw: FundAccountValidationEntity,
): FundAccountValidationSummary {
  const results = raw.validation_results ?? raw.results ?? null;
  const account =
    raw.validation_results?.bank_account ?? raw.results?.bank_account ?? null;
  let accountStatus: FundAccountValidationSummary["accountStatus"] = "unknown";
  if (raw.status === "completed" && results?.account_status === "active") {
    accountStatus = "valid";
  } else if (
    raw.status === "failed" ||
    results?.account_status === "invalid" ||
    results?.account_status === "inactive"
  ) {
    accountStatus = "invalid";
  }
  const rawScore = results?.name_match_score;
  const parsedScore =
    rawScore === null || rawScore === undefined || rawScore === ""
      ? null
      : Number(rawScore);
  const ifsc = account?.bank_routing_code ?? account?.ifsc ?? null;
  return {
    id: raw.id,
    status: raw.status,
    referenceId: raw.reference_id ?? null,
    accountStatus,
    registeredName: results?.registered_name ?? null,
    nameMatchScore:
      parsedScore !== null && Number.isFinite(parsedScore) ? parsedScore : null,
    failureReason:
      raw.status_details?.description ?? raw.status_details?.reason ?? null,
    bankAccount:
      account?.account_number && ifsc
        ? {
            accountNumber: account.account_number,
            ifsc,
            bankName: account.bank_name ?? null,
            accountType: account.account_type ?? null,
          }
        : null,
    upiIntent: raw.upi_intent
      ? {
          intentUrl: raw.upi_intent.intent_url ?? null,
          gpayUrl: raw.upi_intent.gpay_url ?? null,
          phonepeUrl: raw.upi_intent.phonepe_url ?? null,
          paytmUrl: raw.upi_intent.paytm_url ?? null,
          bhimUrl: raw.upi_intent.bhim_url ?? null,
          encodedQrCode: raw.upi_intent.encoded_qr_code ?? null,
        }
      : null,
  };
}

// ============================================
// RazorpayX Payouts Service
// ============================================

/**
 * #1377 — ceiling on any single RazorpayX HTTP call. Sized against the payout
 * batch: the submission loop runs under a cron lock, and a request that has
 * not answered in half a minute is not going to answer usefully.
 */
const RAZORPAYX_REQUEST_TIMEOUT_MS = 30_000;
/** A balance read runs before the batch, so it may not spend the run's time. */
const BALANCE_READ_TIMEOUT_MS = 10_000;

// Other accounts' rows are only named; ours is read in full.
const bankingBalancesSchema = z.object({
  items: z.array(z.object({ account_number: z.string() }).passthrough()),
});
const bankingBalanceSchema = z.object({
  currency: z.literal("INR"),
  available_amount: z.number().int().safe(),
});

// RazorpayX accepts an `X-Payout-Idempotency` value of 4-36 characters drawn
// from letters, digits, hyphen, underscore and space, and rejects anything else
// with a 400 — so an over-long key is not a weaker duplicate guard, it is a
// payout that never leaves the building.
const PAYOUT_IDEMPOTENCY_MIN_LENGTH = 4;
const PAYOUT_IDEMPOTENCY_MAX_LENGTH = 36;
const PAYOUT_IDEMPOTENCY_ALLOWED_CHARS = /^[A-Za-z0-9 _-]+$/;

/**
 * Fold a caller's idempotency key onto one RazorpayX will accept.
 *
 * #1377 — both money-out paths overshot the limit. An organization payout sends
 * `payout_<uuid>` (43 characters) and an expert payout prefers the
 * `idempotencyKey` persisted on the row, `payout_<profileId>_<batchId>` (72),
 * so every live submission would have been refused at the header rather than
 * deduplicated. The persisted value stays as it is — it is also the row's
 * unique key and the Stripe idempotency key, neither of which is bounded this
 * way — and only the gateway header is narrowed here.
 *
 * The fold is a pure function of the key, so the one property that makes a
 * retry safe survives: the same payout row always derives the same slot, and a
 * request that timed out after RazorpayX accepted it returns the original
 * payout instead of paying a second time.
 */
export function boundPayoutIdempotencyKey(key: string): string {
  if (
    key.length >= PAYOUT_IDEMPOTENCY_MIN_LENGTH &&
    key.length <= PAYOUT_IDEMPOTENCY_MAX_LENGTH &&
    PAYOUT_IDEMPOTENCY_ALLOWED_CHARS.test(key)
  ) {
    return key;
  }
  // 34 characters: inside the limit, inside the charset, and still readable as
  // a payout key in the RazorpayX dashboard.
  return `p_${crypto.createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/**
 * A RazorpayX reply that arrived with a non-2xx status. The status is carried
 * as a number so payout callers classify on it rather than on message text
 * (#1846 N1): only a definitive rejection may fail a payout and release its
 * earnings.
 */
export class RazorpayXHttpError extends PaymentError {
  constructor(
    message: string,
    code: string,
    readonly httpStatus: number,
    originalError?: unknown,
  ) {
    super(message, code, "RAZORPAY", originalError);
    this.name = "RazorpayXHttpError";
  }
}

// 408, 409 and 429 are answers about the request, not about the payout, so
// the payout may still exist at the gateway.
const NON_DEFINITIVE_4XX = new Set([408, 409, 429]);

/**
 * True only when a money-out gateway definitively refused the submission, so
 * no transfer exists and the payout can be failed with its earnings released.
 *
 * #1846 N1 — a timeout, a socket error, an unreadable body, a 5xx or any
 * unrecognised error cannot tell "rejected" from "accepted but the reply was
 * lost". Failing the payout there released the earnings into the next batch,
 * which minted a new row under a new idempotency key and paid twice. The
 * default is therefore "not definitive". Stripe SDK errors carry `statusCode`.
 */
export function isDefinitiveGatewayRejection(error: unknown): boolean {
  let status: number | undefined;
  if (error instanceof RazorpayXHttpError) {
    status = error.httpStatus;
  } else if (
    error &&
    typeof error === "object" &&
    "statusCode" in error &&
    typeof (error as { statusCode: unknown }).statusCode === "number"
  ) {
    status = (error as { statusCode: number }).statusCode;
  }
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    !NON_DEFINITIVE_4XX.has(status)
  );
}

type RazorpayXResponse = Pick<
  Response,
  "ok" | "status" | "statusText" | "json"
>;

interface EgressClient {
  fetch: typeof import("undici").fetch;
  dispatcher: import("undici").ProxyAgent;
}

let egressClient: Promise<EgressClient> | null = null;

/** One proxy agent per process, with undici's own fetch so the dispatcher matches its client. */
function razorpayXEgress(proxyUrl: string): Promise<EgressClient> {
  egressClient ??= import("undici").then(
    ({ ProxyAgent, fetch }) => ({
      fetch,
      dispatcher: new ProxyAgent(proxyUrl),
    }),
    (err: unknown) => {
      egressClient = null;
      throw err;
    },
  );
  return egressClient;
}

export class RazorpayPayoutsService {
  private config: RazorpayXConfig;
  private baseUrl = "https://api.razorpay.com/v1";

  constructor(config: RazorpayXConfig) {
    this.config = config;

    if (!config.keyId || !config.keySecret || !config.accountNumber) {
      throw new Error(
        "RazorpayX credentials not configured. Required: keyId, keySecret, accountNumber",
      );
    }
  }

  /**
   * Check if RazorpayX is configured
   */
  isConfigured(): boolean {
    return !!(
      this.config.keyId &&
      this.config.keySecret &&
      this.config.accountNumber
    );
  }

  /**
   * Make authenticated API request to RazorpayX
   */
  private async apiRequest<T>(
    method: "GET" | "POST" | "PATCH",
    endpoint: string,
    body?: Record<string, unknown>,
    headers?: Record<string, string>,
    deadlineAt?: number,
    lease?: AbortSignal,
    beforeSend?: () => Promise<void>,
  ): Promise<T> {
    // Live RazorpayX answers only allowlisted IPs; a live key never leaves without the static-egress proxy.
    const proxyUrl = process.env.RAZORPAYX_EGRESS_PROXY_URL;
    if (!proxyUrl && this.config.keyId.startsWith("rzp_live_")) {
      throw new PaymentError(
        `RazorpayX live key in use but RAZORPAYX_EGRESS_PROXY_URL is unset; refusing ${method} ${endpoint}`,
        "RAZORPAYX_EGRESS_NOT_CONFIGURED",
        "RAZORPAY",
      );
    }

    const auth = Buffer.from(
      `${this.config.keyId}:${this.config.keySecret}`,
    ).toString("base64");

    // AbortSignal.timeout rejects with a TimeoutError DOMException, and a
    // DNS/socket failure rejects with a TypeError. Neither says whether the
    // request reached RazorpayX, so both are surfaced as one retryable code
    // rather than being flattened into an anonymous Error.
    const didNotComplete = (cause: unknown) =>
      new PaymentError(
        `RazorpayX request ${method} ${endpoint} did not complete: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        "RAZORPAYX_REQUEST_FAILED",
        "RAZORPAY",
        cause,
      );
    const url = `${this.baseUrl}${endpoint}`;
    let send: () => Promise<RazorpayXResponse>;
    try {
      const init = {
        method,
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
        // #1377 — bare `fetch` has no default timeout, so a hung connection to
        // api.razorpay.com hangs the caller for as long as the socket stays
        // open. This is the same hazard `withRazorpaySdkTimeout` exists for on
        // the payments client, and it is worse here: the payout batch holds a
        // cron lock while it submits, so one stalled socket can wedge an
        // entire disbursement run. Every payout submission carries
        // `X-Payout-Idempotency`, so a timed-out request that DID reach
        // RazorpayX returns the original payout on retry rather than paying
        // twice.
        // A caller's run deadline shortens the wait; an aborted submission is an unknown outcome, as a timeout is.
        signal: AbortSignal.timeout(
          deadlineAt === undefined
            ? RAZORPAYX_REQUEST_TIMEOUT_MS
            : Math.max(
                1_000,
                Math.min(RAZORPAYX_REQUEST_TIMEOUT_MS, deadlineAt - Date.now()),
              ),
        ),
      };
      const egress = proxyUrl ? await razorpayXEgress(proxyUrl) : null;
      send = egress
        ? () => egress.fetch(url, { ...init, dispatcher: egress.dispatcher })
        : () => fetch(url, init);
    } catch (cause) {
      throw didNotComplete(cause);
    }
    // The caller's last check before the request; its throw is raised before any byte is sent.
    await beforeSend?.();
    // Checked after the last await before the request: a run that lost its lease starts nothing.
    lease?.throwIfAborted();
    let response: RazorpayXResponse;
    try {
      response = await send();
    } catch (cause) {
      throw didNotComplete(cause);
    }

    if (!response.ok) {
      // Razorpay's error envelope is `{ error: { code, description, reason } }`.
      // The old throw kept only `description`, so callers could not tell a
      // 401 on bad credentials from a 400 on a malformed fund account from a
      // 502 worth retrying — every failure read as one opaque string. Carry
      // the gateway's own code and the HTTP status through instead.
      const parsed: unknown = await response.json().catch(() => null);
      const gatewayError =
        parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        typeof (parsed as { error: unknown }).error === "object"
          ? ((parsed as { error: { code?: string; description?: string } })
              .error ?? {})
          : {};
      throw new RazorpayXHttpError(
        `RazorpayX API error (HTTP ${response.status}) on ${method} ${endpoint}: ${
          gatewayError.description || response.statusText || "no description"
        }`,
        gatewayError.code || `RAZORPAYX_HTTP_${response.status}`,
        response.status,
        parsed,
      );
    }

    // #1377 — the success body is read OUTSIDE the fetch() try above, so a
    // reply whose headers arrived but whose body stalls trips the same
    // AbortSignal here, and a non-JSON body (an edge/WAF error page) throws a
    // SyntaxError. Either would escape as a bare exception and lose the
    // retryable code the payout callers classify on. Neither says whether the
    // payout was accepted, which is exactly the RAZORPAYX_REQUEST_FAILED case.
    try {
      return (await response.json()) as T;
    } catch (cause) {
      throw new PaymentError(
        `RazorpayX response to ${method} ${endpoint} could not be read: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        "RAZORPAYX_REQUEST_FAILED",
        "RAZORPAY",
        cause,
      );
    }
  }

  // ============================================
  // Contacts API
  // ============================================

  /**
   * Create a contact (expert) in RazorpayX
   */
  async createContact(request: CreateContactRequest): Promise<Contact> {
    return this.apiRequest<Contact>("POST", "/contacts", {
      name: request.name,
      email: request.email,
      contact: request.contact,
      type: request.type,
      reference_id: request.referenceId,
      notes: request.notes,
    });
  }

  /**
   * Fetch a contact by ID
   */
  async fetchContact(contactId: string): Promise<Contact> {
    return this.apiRequest<Contact>("GET", `/contacts/${contactId}`);
  }

  /**
   * Update a contact
   */
  async updateContact(
    contactId: string,
    updates: Partial<CreateContactRequest>,
  ): Promise<Contact> {
    return this.apiRequest<Contact>("PATCH", `/contacts/${contactId}`, {
      name: updates.name,
      email: updates.email,
      contact: updates.contact,
      type: updates.type,
      reference_id: updates.referenceId,
      notes: updates.notes,
    });
  }

  /**
   * #1771 row 5 — off-boarding deactivates the contact; RazorpayX keeps the
   * record under its own retention, and `updateContact` cannot send `active`.
   */
  async deactivateContact(contactId: string): Promise<Contact> {
    return this.apiRequest<Contact>("PATCH", `/contacts/${contactId}`, {
      active: false,
    });
  }

  // ============================================
  // Fund Accounts API
  // ============================================

  /**
   * Create a fund account (bank account or UPI) for a contact
   */
  async createFundAccount(
    request: CreateFundAccountRequest,
  ): Promise<FundAccount> {
    const payload: Record<string, unknown> = {
      contact_id: request.contactId,
      account_type: request.accountType,
    };

    if (request.accountType === "bank_account" && request.bankAccount) {
      payload.bank_account = {
        name: request.bankAccount.name,
        ifsc: request.bankAccount.ifsc,
        account_number: request.bankAccount.accountNumber,
      };
    } else if (request.accountType === "vpa" && request.vpa) {
      payload.vpa = {
        address: request.vpa.address,
      };
    }

    return this.apiRequest<FundAccount>("POST", "/fund_accounts", payload);
  }

  /**
   * Fetch a fund account by ID
   */
  async fetchFundAccount(fundAccountId: string): Promise<FundAccount> {
    return this.apiRequest<FundAccount>(
      "GET",
      `/fund_accounts/${fundAccountId}`,
    );
  }

  /**
   * #1771 row 5 — the only off-boarding step for bank data: the account number
   * lives at RazorpayX, and deactivation stops any further payout to it.
   */
  async deactivateFundAccount(fundAccountId: string): Promise<FundAccount> {
    return this.apiRequest<FundAccount>(
      "PATCH",
      `/fund_accounts/${fundAccountId}`,
      { active: false },
    );
  }

  /**
   * Validate a fund account via RazorpayX Penny Drop (`POST /v1/fund_accounts/validations`).
   * Standard bank_account penny drop credits ₹1 (not reversed); VPA validation omits amount.
   */
  async validateBankAccount(
    fundAccountId: string,
    options?: { accountType?: "bank_account" | "vpa" },
  ): Promise<FundAccountValidationSummary> {
    const isVpa = options?.accountType === "vpa";
    const raw = await this.apiRequest<FundAccountValidationEntity>(
      "POST",
      "/fund_accounts/validations",
      {
        fund_account: {
          id: fundAccountId,
        },
        account_number: this.config.accountNumber,
        ...(isVpa
          ? {}
          : {
              amount: 100, // ₹1 in paise
              currency: "INR",
            }),
        notes: {
          purpose: isVpa ? "vpa_account_validation" : "bank_account_validation",
        },
      },
    );
    return summariseFundAccountValidation(raw);
  }

  /**
   * Reverse penny drop: the expert pays ₹1 from their own
   * UPI app and RazorpayX hands back the account behind it. The docs label
   * `source_account_number` ambiguously; their example carries the merchant's
   * RazorpayX account, which is the only number we know at this point.
   * Not available in test mode (docs), so previews cannot exercise it.
   */
  async createReversePennyDrop(request: {
    referenceId: string;
    notes?: Record<string, string>;
  }): Promise<FundAccountValidationSummary> {
    const raw = await this.apiRequest<FundAccountValidationEntity>(
      "POST",
      "/fund_accounts/validations",
      {
        source_account_number: this.config.accountNumber,
        validation_type: "upi_intent",
        reference_id: request.referenceId,
        notes: request.notes,
      },
    );
    return summariseFundAccountValidation(raw);
  }

  /** Poll a validation by id; the reverse flow completes asynchronously. */
  async fetchFundAccountValidation(
    validationId: string,
  ): Promise<FundAccountValidationSummary> {
    const raw = await this.apiRequest<FundAccountValidationEntity>(
      "GET",
      `/fund_accounts/validations/${encodeURIComponent(validationId)}`,
    );
    return summariseFundAccountValidation(raw);
  }

  /**
   * What our RazorpayX account can pay out now, in paise (`available_amount`: less any lien, plus any overdraft),
   * or null when the read fails or does not list the account. The pre-batch preflight holds the batch on a null.
   * https://razorpay.com/docs/api/x/account-validation/balance-fetch-api/
   */
  async getAccountBalance(): Promise<number | null> {
    try {
      const raw = await this.apiRequest<unknown>(
        "GET",
        "/banking_balances?count=100",
        undefined,
        undefined,
        Date.now() + BALANCE_READ_TIMEOUT_MS,
      );
      const ours = bankingBalancesSchema
        .parse(raw)
        .items.find((b) => b.account_number === this.config.accountNumber);
      if (!ours) {
        throw new PaymentError(
          "RazorpayX lists no balance for RAZORPAYX_ACCOUNT_NUMBER",
          "RAZORPAYX_ACCOUNT_NOT_LISTED",
          "RAZORPAY",
        );
      }
      return bankingBalanceSchema.parse(ours).available_amount;
    } catch (error) {
      reportSentryError(error, {
        subsystem: "payments",
        tags: { provider: "razorpay" },
      });
      return null;
    }
  }

  // ============================================
  // Payouts API
  // ============================================

  /**
   * Create a payout to a fund account
   * Note: Idempotency key is REQUIRED from March 2025
   */
  async createPayout(request: CreatePayoutRequest): Promise<RazorpayPayout> {
    return this.apiRequest<RazorpayPayout>(
      "POST",
      "/payouts",
      {
        account_number: this.config.accountNumber,
        fund_account_id: request.fundAccountId,
        amount: request.amount,
        currency: request.currency,
        mode: request.mode,
        purpose: request.purpose,
        queue_if_low_balance: request.queueIfLowBalance ?? true,
        reference_id: request.referenceId,
        narration: request.narration
          ? request.narration
              .replace(/[^A-Za-z0-9 ]/g, " ")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 30)
          : undefined,
        notes: request.notes,
      },
      {
        "X-Payout-Idempotency": boundPayoutIdempotencyKey(
          request.idempotencyKey,
        ),
      },
      request.deadlineAt,
      request.signal,
      request.beforeSend,
    );
  }

  /**
   * Fetch a payout by ID
   */
  async fetchPayout(payoutId: string): Promise<RazorpayPayout> {
    return this.apiRequest<RazorpayPayout>("GET", `/payouts/${payoutId}`);
  }

  /**
   * Cancel a queued payout
   */
  async cancelPayout(payoutId: string): Promise<RazorpayPayout> {
    return this.apiRequest<RazorpayPayout>(
      "POST",
      `/payouts/${payoutId}/cancel`,
    );
  }

  /**
   * List payouts with filters
   */
  async listPayouts(params?: {
    fundAccountId?: string;
    /** The `reference_id` sent at creation, which is our payout row id. */
    referenceId?: string;
    mode?: string;
    status?: RazorpayPayoutStatus;
    from?: number;
    to?: number;
    count?: number;
    skip?: number;
  }): Promise<{
    entity: string;
    count: number;
    items: RazorpayPayout[];
  }> {
    const queryParams = new URLSearchParams();
    queryParams.set("account_number", this.config.accountNumber);

    if (params?.fundAccountId)
      queryParams.set("fund_account_id", params.fundAccountId);
    if (params?.referenceId)
      queryParams.set("reference_id", params.referenceId);
    if (params?.mode) queryParams.set("mode", params.mode);
    if (params?.status) queryParams.set("status", params.status);
    if (params?.from) queryParams.set("from", params.from.toString());
    if (params?.to) queryParams.set("to", params.to.toString());
    if (params?.count) queryParams.set("count", params.count.toString());
    if (params?.skip) queryParams.set("skip", params.skip.toString());

    return this.apiRequest("GET", `/payouts?${queryParams.toString()}`);
  }

  // ============================================
  // Webhook Handling
  // ============================================

  /**
   * Verify webhook signature
   */
  verifyWebhookSignature(payload: string, signature: string): boolean {
    if (!this.config.webhookSecret) {
      Sentry.logger.warn("RazorpayX webhook secret not configured");
      return false;
    }

    const expectedSignature = crypto
      .createHmac("sha256", this.config.webhookSecret)
      .update(payload)
      .digest("hex");

    const sigBuf = Buffer.from(signature, "hex");
    const expectedBuf = Buffer.from(expectedSignature, "hex");
    if (
      signature.length !== expectedSignature.length ||
      sigBuf.byteLength !== expectedBuf.byteLength
    ) {
      reportSentryMessage("RazorpayX webhook signature length mismatch", {
        subsystem: "payments",
        tags: { provider: "razorpay" },
        expected: true,
        level: "warning",
      });
      return false;
    }

    const valid = crypto.timingSafeEqual(sigBuf, expectedBuf);
    if (!valid) {
      reportSentryMessage("RazorpayX webhook signature mismatch", {
        subsystem: "payments",
        tags: { provider: "razorpay" },
        expected: true,
        level: "warning",
      });
    }
    return valid;
  }

  /**
   * Parse and validate webhook event
   */
  parseWebhookEvent(payload: string): PayoutWebhookEvent {
    return JSON.parse(payload);
  }

  /**
   * Map RazorpayX payout status to our internal status.
   *
   * The four terminal RazorpayX states are `processed`, `rejected`,
   * `cancelled`, `reversed` and `failed`; `queued`, `pending` and `processing`
   * are intermediate.
   * https://razorpay.com/docs/x/payouts/status-details/
   */
  mapPayoutStatus(
    status: RazorpayPayoutStatus,
  ): "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED" | "CANCELLED" {
    switch (status) {
      case "queued":
      case "pending":
        return "PENDING";
      case "processing":
        return "PROCESSING";
      case "processed":
        return "COMPLETED";
      case "reversed":
      case "rejected":
      case "failed":
        return "FAILED";
      case "cancelled":
        return "CANCELLED";
      default:
        return "PENDING";
    }
  }

  // ============================================
  // Utility Methods
  // ============================================

  /**
   * Generate idempotency key for payout
   */
  generateIdempotencyKey(payoutId: string): string {
    return `payout_${payoutId}`;
  }

  /**
   * Determine payout mode based on amount
   * - IMPS: Instant, up to ₹5L per transaction
   * - NEFT: Settled in batches, no limit
   * - UPI: For VPA fund accounts up to ₹1L per transaction
   */
  determinePayoutMode(
    amount: number,
    accountType: "bank_account" | "vpa",
  ): "IMPS" | "NEFT" | "UPI" {
    if (accountType === "vpa") {
      if (amount > 10_000_000) {
        throw new Error(
          `UPI payout amount (${amount} paise) exceeds ₹1,00,000 limit; bank_account required`,
        );
      }
      return "UPI";
    }

    const amountInRupees = amount / 100;

    if (amountInRupees <= 500000) {
      return "IMPS";
    }

    return "NEFT";
  }
}

// ============================================
// Factory
// ============================================

let razorpayPayoutsInstance: RazorpayPayoutsService | null = null;

export const LIVE_SETTINGS_MISSING = "RAZORPAYX_LIVE_SETTINGS_MISSING";

/** What live payouts run on; none of it may come from the collection settings. */
const LIVE_PAYOUT_SETTINGS = [
  "RAZORPAYX_KEY_ID",
  "RAZORPAYX_KEY_SECRET",
  "RAZORPAYX_ACCOUNT_NUMBER",
  "RAZORPAYX_WEBHOOK_SECRET",
] as const;

/** The settings live payouts still need, by name; empty when complete, and while live payouts are off. */
export function missingLivePayoutSettings(): string[] {
  if (!ENABLE_LIVE_PAYOUTS) return [];
  const missing: string[] = LIVE_PAYOUT_SETTINGS.filter(
    (name) => !process.env[name]?.trim(),
  );
  // A live key answers only through the static-egress proxy (`apiRequest`).
  if (
    process.env.RAZORPAYX_KEY_ID?.startsWith("rzp_live_") &&
    !process.env.RAZORPAYX_EGRESS_PROXY_URL?.trim()
  ) {
    missing.push("RAZORPAYX_EGRESS_PROXY_URL");
  }
  // A collection secret, current or still in its rotation grace, must never verify a payout.
  const webhookSecret = process.env.RAZORPAYX_WEBHOOK_SECRET?.trim();
  for (const name of [
    "RAZORPAY_WEBHOOK_SECRET",
    "RAZORPAY_WEBHOOK_SECRET_PREVIOUS",
  ] as const) {
    if (webhookSecret && webhookSecret === process.env[name]?.trim()) {
      missing.push(`RAZORPAYX_WEBHOOK_SECRET (same as ${name})`);
    }
  }
  // Live payouts must know which money is practice money before one leaves.
  const goLive = goLiveProblem();
  if (goLive) missing.push(goLive);
  return missing;
}

/**
 * The one place the RazorpayX credential pair is resolved, so disbursement and the status pollers
 * authenticate as the same merchant. The collection pair stands in only while live payouts are off.
 */
export function resolveRazorpayXCredentials(): {
  keyId: string;
  keySecret: string;
} {
  const fallback = ENABLE_LIVE_PAYOUTS
    ? { keyId: "", keySecret: "" }
    : {
        keyId: process.env.RAZORPAY_KEY_ID || "",
        keySecret: process.env.RAZORPAY_SECRET || "",
      };
  return {
    keyId: process.env.RAZORPAYX_KEY_ID || fallback.keyId,
    keySecret: process.env.RAZORPAYX_KEY_SECRET || fallback.keySecret,
  };
}

/**
 * A hash of the RazorpayX debit account and the key payouts are sent under,
 * never either value; null when no debit account is configured.
 */
export function debitAccountFingerprint(): string | null {
  const account = process.env.RAZORPAYX_ACCOUNT_NUMBER;
  if (!account) return null;
  const { keyId } = resolveRazorpayXCredentials();
  const digest = crypto
    .createHash("sha256")
    .update(`${account}\n${keyId}`)
    .digest("hex");
  return `debit-account:${digest.slice(0, 16)}`;
}

export function getRazorpayPayoutsService(): RazorpayPayoutsService {
  if (!razorpayPayoutsInstance) {
    const { keyId, keySecret } = resolveRazorpayXCredentials();

    // PM-10 — ENABLE_LIVE_PAYOUTS, not NODE_ENV, is the posture where real
    // money leaves via RazorpayX: the expert rail holds submissions
    // behind it (payout-service.ts) and the org rail behind the same flag
    // (org-payout-service.ts). A TEST key there means payouts vanish into
    // test mode — no bank account is ever debited — while our ledger marks
    // them COMPLETED. With the flag off, test keys are legitimate (dev,
    // preview, the sandbox smokes under scripts/smoke/, or a prod deploy
    // still under the go-live freeze) and must keep working.
    //
    // Same `next build` exemption as the core client: a build with the flag
    // set moves no money, and module-load throws during page-data collection
    // broke deploys (see razorpay.ts).
    if (
      ENABLE_LIVE_PAYOUTS &&
      process.env.NEXT_PHASE !== "phase-production-build" &&
      /^rzp_test_/.test(keyId)
    ) {
      throw new PaymentError(
        `RAZORPAYX_KEY_ID is set to a Razorpay TEST key (${keyId}) while ENABLE_LIVE_PAYOUTS=true. ` +
          "Live payouts cannot run against test mode: no bank account would ever " +
          "be debited while our ledger marks the payout COMPLETED. " +
          "Fix: set RAZORPAYX_KEY_ID and RAZORPAYX_KEY_SECRET to the RazorpayX LIVE keys, " +
          "or set ENABLE_LIVE_PAYOUTS=false to keep the disbursement freeze on.",
        "RAZORPAYX_TEST_KEYS_IN_LIVE_MODE",
        "RAZORPAY",
      );
    }

    const missing = missingLivePayoutSettings();
    if (
      missing.length > 0 &&
      process.env.NEXT_PHASE !== "phase-production-build"
    ) {
      throw new PaymentError(
        `Live payouts are on but not configured: ${missing.join(", ")}`,
        LIVE_SETTINGS_MISSING,
        "RAZORPAY",
      );
    }

    razorpayPayoutsInstance = new RazorpayPayoutsService({
      keyId,
      keySecret,
      accountNumber: process.env.RAZORPAYX_ACCOUNT_NUMBER || "",
      webhookSecret: process.env.RAZORPAYX_WEBHOOK_SECRET,
    });
  }
  return razorpayPayoutsInstance;
}

/**
 * Check if RazorpayX Payouts is configured
 */
export function isRazorpayPayoutsConfigured(): boolean {
  try {
    const service = getRazorpayPayoutsService();
    return service.isConfigured();
  } catch (error) {
    // Constructor throws only on missing credentials — a modelled
    // "not configured yet" outcome (e.g. local/dev env), not a fault.
    // EXCEPT the PM-10 live-posture guard in getRazorpayPayoutsService:
    // swallowing that into "not configured" would make assertPayoutBalance
    // fail OPEN and wave a payout batch through on test keys. Rethrow so
    // the live gate fails closed with the actionable error.
    if (
      error instanceof PaymentError &&
      error.code === "RAZORPAYX_TEST_KEYS_IN_LIVE_MODE"
    ) {
      throw error;
    }
    // The balance preflight pages an incomplete live configuration, once per payout run.
    if (error instanceof PaymentError && error.code === LIVE_SETTINGS_MISSING) {
      return false;
    }
    reportSentryError(error, {
      subsystem: "payments",
      tags: { provider: "razorpay" },
      expected: true,
    });
    return false;
  }
}

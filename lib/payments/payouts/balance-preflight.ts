import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import {
  getRazorpayPayoutsService,
  LIVE_SETTINGS_MISSING,
  missingLivePayoutSettings,
} from "./razorpay-payouts";

export type BalancePreflight = {
  /** False whenever the balance is not known to cover the batch; the caller holds it. */
  ok: boolean;
  /** Fetched balance in paise, or null when it was not read. */
  balancePaise: number | null;
  /** Why it is held, and the code it is paged under. */
  reason?: string;
  code?:
    | "RAZORPAYX_BALANCE_UNKNOWN"
    | "RAZORPAYX_BALANCE_INSUFFICIENT"
    | typeof LIVE_SETTINGS_MISSING;
};

/**
 * The pre-batch RazorpayX check. Live payouts leave only when every RazorpayX setting is present and the balance
 * was read and covers the batch; otherwise ops is paged and the rows stay APPROVED for the next run. The read uses
 * the host and credentials the payouts would, so a failed one says they would fail too. Off, or with nothing to
 * send, it passes unread.
 */
export async function assertPayoutBalance(
  totalPaise: number,
  opts: { report?: boolean } = {},
): Promise<BalancePreflight> {
  if (!ENABLE_LIVE_PAYOUTS || totalPaise <= 0) {
    return { ok: true, balancePaise: null };
  }

  const missing = missingLivePayoutSettings();
  let preflight: BalancePreflight;
  if (missing.length > 0) {
    preflight = {
      ok: false,
      balancePaise: null,
      code: LIVE_SETTINGS_MISSING,
      reason: `live payouts are on but not configured: ${missing.join(", ")}`,
    };
  } else {
    const balancePaise = await getRazorpayPayoutsService().getAccountBalance();
    if (balancePaise === null) {
      preflight = {
        ok: false,
        balancePaise,
        code: "RAZORPAYX_BALANCE_UNKNOWN",
        reason: "the RazorpayX balance could not be read; payouts are held",
      };
    } else if (balancePaise < totalPaise) {
      preflight = {
        ok: false,
        balancePaise,
        code: "RAZORPAYX_BALANCE_INSUFFICIENT",
        reason: `RazorpayX balance ${balancePaise} < required ${totalPaise} paise`,
      };
    } else {
      return { ok: true, balancePaise };
    }
  }
  // A per-row caller passes report:false and reports once per run itself.
  if (opts.report !== false) reportPayoutBalance(preflight, { totalPaise });
  return preflight;
}

/** Records why a batch is held; a preflight that passed records nothing. */
export function reportPayoutBalance(
  preflight: BalancePreflight,
  context: Record<string, unknown>,
): void {
  if (!preflight.reason) return;
  void recordSystemErrorSafe({
    organizationId: null,
    category: "PAYOUT",
    summary: `${preflight.code} — ${preflight.reason}`,
    err: new Error(preflight.reason),
    context: { ...context, balancePaise: preflight.balancePaise },
  });
}

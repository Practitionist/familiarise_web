"use client";

/**
 * Adding money to the wallet: how much, one order per attempt, Razorpay's
 * window, then waiting for the bank. The wallet changes only when the server
 * says so.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { loadScript } from "@/app/checkout/plans/utils";
import { TextField } from "@/components/dashboard/form/fields";
import { Button } from "@/components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import {
  refusalText,
  RefusalError,
} from "@/lib/dashboard/org-commerce/request";
import {
  buildCheckoutOptions,
  type RazorpayCheckoutResponse,
} from "@/lib/payments/client/checkout-options";
import {
  gatewayFailureMessage,
  reportUnmappedGatewayFailure,
} from "@/lib/payments/gateway-failure-message";
import { normalizeRazorpayContact } from "@/lib/payments/razorpay-prefill";
import type { TopUpStatus } from "@/schemas/wallet";
import {
  fetchTopUpStatus,
  isAbortError,
  startTopUp,
  TopUpNotPendingError,
  verifyTopUp,
  walletKey,
  type StartedTopUp,
  type TopUpSnapshot,
} from "./wallet-api";

const POLL_INTERVAL_MS = 1000;
const POLL_ATTEMPTS = 20;

/**
 * One idempotency key per attempt, so the route replays its order instead of minting a second.
 * The key is kept while the amount stays the same and renewed when it changes or after `forget`.
 */
function useAttemptKey() {
  const last = useRef<{ amountPaise: number; key: string } | null>(null);
  return useMemo(() => {
    const keyFor = (amountPaise: number) => {
      if (last.current?.amountPaise !== amountPaise) {
        // Random v4, not newId(): an idempotency key.
        last.current = { amountPaise, key: globalThis.crypto.randomUUID() };
      }
      return last.current.key;
    };
    return Object.assign(keyFor, {
      forget: () => {
        last.current = null;
      },
    });
  }, []);
}

/** The toast for a top-up the gateway has settled, added or failed. */
export function settledTopUpToast(
  status: Exclude<TopUpStatus, "pending">,
  amountPaise: number,
) {
  return status === "confirmed"
    ? { title: `${rupees(amountPaise)} is in your wallet` }
    : {
        title: "The payment didn’t go through",
        description: "Nothing was taken or added. You can try again.",
        variant: "destructive" as const,
      };
}

async function waitUntilSettled(orgId: string, topUpId: string) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    const status = await fetchTopUpStatus(orgId, topUpId);
    if (status && status.status !== "pending") return status;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

interface Attempt {
  started: StartedTopUp;
  outcome: "closed" | "waiting" | "settled";
  settled: TopUpSnapshot | null;
}

function useAddMoney({
  orgId,
  open,
  onDone,
  onAnnounced,
}: {
  orgId: string;
  /** Whether the dialog is open; closing it renews the key, and never stops a payment under way. */
  open: boolean;
  /** Closes the dialog: before Razorpay's window opens, and again when the attempt ends in case it was reopened. */
  onDone: () => void;
  /** The top-up this flow has already told the person about. */
  onAnnounced: (topUpId: string) => void;
}) {
  const { data: session } = useSession();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const attemptKey = useAttemptKey();
  useEffect(() => {
    if (!open) attemptKey.forget();
  }, [open, attemptKey]);

  return useMutation({
    mutationFn: async (amountPaise: number): Promise<Attempt> => {
      const user = session?.user;
      const contact = normalizeRazorpayContact(user?.phone);
      if (!contact) {
        throw new Error(
          "Add your phone number in your account settings first. The bank asks for one.",
        );
      }
      const started = await startTopUp(
        orgId,
        amountPaise,
        attemptKey(amountPaise),
      );
      const loaded = await loadScript(
        "https://checkout.razorpay.com/v1/checkout.js",
      ).catch(() => false);
      if (!loaded || !window.Razorpay) {
        throw new Error(
          "The payment window couldn’t open. Turn off your ad blocker for this page and try again.",
        );
      }
      const paid = await new Promise<RazorpayCheckoutResponse | null>(
        (resolve) => {
          const rzp = new window.Razorpay(
            buildCheckoutOptions({
              keyId: started.keyId,
              amount: started.amountPaise,
              currency: started.currency,
              name: "Familiarise",
              description: "Money for your wallet",
              orderId: started.razorpayOrderId,
              prefill: {
                ...(user?.name ? { name: user.name } : {}),
                ...(user?.email ? { email: user.email } : {}),
                contact,
              },
              handler: resolve,
              onDismiss: () => resolve(null),
              theme: { color: "#2563EB" },
            }),
          );
          // The window stays open to try again, so only closing it ends the attempt.
          rzp.on("payment.failed", ({ error }) => {
            reportUnmappedGatewayFailure(error, "wallet-top-up");
            toast({
              title: "The payment didn’t go through",
              description: gatewayFailureMessage(error).description,
              variant: "destructive",
            });
          });
          // An open modal covers Razorpay's window and takes its first click.
          onDone();
          rzp.open();
        },
      );
      if (!paid) return { started, outcome: "closed", settled: null };

      // Best effort: the wait below reads the outcome and the webhook backstops it.
      await verifyTopUp(orgId, started.topUpId, paid).catch(() => undefined);
      const settled = await waitUntilSettled(orgId, started.topUpId);
      return { started, outcome: settled ? "settled" : "waiting", settled };
    },
    // An abort is the page's own doing: nothing is shown and nothing is left to pay with.
    onError: (error) => {
      if (isAbortError(error)) onDone();
      if (error instanceof TopUpNotPendingError) attemptKey.forget();
    },
    onSuccess: ({ started, outcome, settled }) => {
      onDone();
      void queryClient.invalidateQueries({ queryKey: walletKey(orgId) });
      if (settled && settled.status !== "pending") {
        onAnnounced(started.topUpId);
        toast(settledTopUpToast(settled.status, settled.amountPaise));
      } else if (outcome === "waiting") {
        // The page keeps checking and says how it ended.
        toast({
          title: "We have your payment",
          description:
            "The bank is still confirming it. Your balance changes once it does, so don’t pay again.",
        });
      }
    },
  });
}

const MIN_RUPEES = 100;

export function AddMoneyDialog({
  orgId,
  open,
  onOpenChange,
  onAnnounced,
}: Readonly<{
  orgId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAnnounced: (topUpId: string) => void;
}>) {
  const [amount, setAmount] = useState("1000");
  const add = useAddMoney({
    orgId,
    open,
    onDone: () => onOpenChange(false),
    onAnnounced,
  });
  const paise = Math.round(Number(amount) * 100);
  const enough = Number.isFinite(paise) && paise >= MIN_RUPEES * 100;
  const { error } = add;

  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (enough && !add.isPending) add.mutate(paise);
          }}
        >
          <ResponsiveModalHeader className="text-left">
            <ResponsiveModalTitle>Add money</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              At least ₹{MIN_RUPEES}. You pay on the next screen.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          <TextField
            label="Amount"
            type="number"
            prefix="₹"
            value={amount}
            onChange={setAmount}
          />
          {error && !isAbortError(error) && (
            <p role="alert" className="text-sm text-destructive">
              {error instanceof RefusalError || error instanceof TypeError
                ? refusalText(error)
                : error.message}
            </p>
          )}
          <ResponsiveModalFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="min-h-10"
              disabled={!enough || add.isPending}
            >
              {add.isPending ? "Opening…" : "Continue"}
            </Button>
          </ResponsiveModalFooter>
        </form>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

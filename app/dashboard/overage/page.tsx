"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, RotateCw } from "lucide-react";
import { z } from "zod";

import { loadScript } from "@/app/checkout/plans/utils";
import { buildCheckoutOptions } from "@/lib/payments/client/checkout-options";
import { goHref } from "@/lib/dashboard/go";
import {
  autoRecheckDelays,
  chargeView,
  loadMarkers,
  markerVerdict,
  storeMarkers,
  upsertMarker,
  verifyOutcome,
  withoutMarker,
  type ChargeView,
  type OverageMarker,
  type VerifyOutcome,
} from "@/lib/dashboard/overage-confirmation";
import { useToast } from "@/hooks/use-toast";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

const chargeSchema = z.object({
  id: z.string(),
  amountPaise: z.number(),
  currency: z.string(),
  status: z.enum(["PENDING", "FAILED"]),
  programName: z.string(),
  orgName: z.string(),
  createdAt: z.string(),
});
const chargesResponseSchema = z.object({ charges: z.array(chargeSchema) });
type Charge = z.infer<typeof chargeSchema>;
type ChargesRead = { charges: Charge[]; startedAt: number };

const orderResponseSchema = z.object({
  orderId: z.string(),
  amount: z.number(),
  currency: z.string(),
  keyId: z.string().nullable(),
});

const CHARGES_KEY = ["member-overages"];
const SUPPORT_HREF = goHref("auto", "support");
const CLOCK_TICK_MS = 15000;
const CONFIRMED_TEXT = "Payment confirmed. The charge is settled.";
const FAILED_TEXT =
  "Your payment didn't go through. You can pay the charge again.";

// startedAt lets a marker trust only reads begun after its checkout.
async function fetchCharges(): Promise<ChargesRead> {
  const startedAt = Date.now();
  const res = await fetch("/api/overage");
  if (!res.ok) throw new Error("Failed to load overage charges");
  return {
    charges: chargesResponseSchema.parse(await res.json()).charges,
    startedAt,
  };
}

async function createOrder(id: string) {
  const res = await fetch(`/api/overage/${id}/order`, { method: "POST" });
  const raw = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      (raw && typeof raw.error === "string" && raw.error) ||
        "Failed to start payment",
    );
  }
  return orderResponseSchema.parse(raw);
}

// The server's confirmation door: sync=true drives the same pipeline as the webhook.
async function verifyOrder(orderId: string): Promise<VerifyOutcome> {
  try {
    const res = await fetch(
      `/api/checkout/verify?payment_intent=${encodeURIComponent(orderId)}&sync=true`,
    );
    const body: unknown = await res.json().catch(() => null);
    return verifyOutcome(res.status, body, res.headers.get("Retry-After"));
  } catch {
    return { kind: "wait", retryAfterMs: null };
  }
}

function formatAmount(amountPaise: number, currency: string): string {
  if (currency === "INR") return `₹${(amountPaise / 100).toFixed(2)}`;
  return `${currency} ${(amountPaise / 100).toFixed(2)}`;
}

const PENDING_COPY: Record<
  Exclude<ChargeView, "pay">,
  { title: string; body: string }
> = {
  confirming: {
    title: "Payment submitted — confirming",
    body: "We're checking with Razorpay. This usually takes under a minute.",
  },
  slow: {
    title: "Still confirming…",
    body: "This can take a few minutes. Recheck, or contact support if it doesn't clear.",
  },
  overdue: {
    title: "Still confirming…",
    body: "If money left your account and this charge still isn't confirmed, contact support. A payment that is never confirmed is refunded automatically by Razorpay within 5 working days.",
  },
};

function PendingConfirmation({
  marker,
  now,
  onSettled,
}: Readonly<{
  marker: OverageMarker;
  now: number;
  onSettled: (chargeId: string) => void;
}>) {
  const queryClient = useQueryClient();
  const [autoDone, setAutoDone] = useState(false);
  const [checking, setChecking] = useState(false);
  const { chargeId, orderId, submittedAt } = marker;

  // Refetch before clearing, so a settled charge leaves the list as its marker goes.
  const check = useCallback(async (): Promise<number | null> => {
    const outcome = await verifyOrder(orderId);
    await queryClient.invalidateQueries({ queryKey: CHARGES_KEY });
    if (outcome.kind === "succeeded") onSettled(chargeId);
    return outcome.kind === "wait" ? outcome.retryAfterMs : null;
  }, [orderId, chargeId, onSettled, queryClient]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delays = autoRecheckDelays(Date.now() - submittedAt);
    const schedule = (index: number, waitMs: number) => {
      timer = setTimeout(async () => {
        const retryAfterMs = await check();
        if (cancelled) return;
        const next = index + 1;
        if (next >= delays.length) {
          setAutoDone(true);
          return;
        }
        schedule(next, Math.max(delays[next], retryAfterMs ?? 0));
      }, waitMs);
    };
    schedule(0, delays[0]);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [check, submittedAt]);

  const view = chargeView(marker, now, autoDone);
  const copy = view === "pay" ? null : PENDING_COPY[view];
  const recheck = async () => {
    setChecking(true);
    try {
      await check();
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div aria-live="polite">
        {copy && (
          <>
            <p className="text-sm font-medium text-zinc-900">{copy.title}</p>
            <p className="text-sm text-zinc-600">{copy.body}</p>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={recheck}
          disabled={checking}
        >
          <RotateCw className="mr-2 h-4 w-4" aria-hidden />
          {checking ? "Checking…" : "Recheck"}
        </Button>
        <Link
          href={SUPPORT_HREF}
          className="text-sm text-blue-600 underline-offset-2 hover:underline"
        >
          Contact support
        </Link>
      </div>
    </div>
  );
}

type Notice = { kind: "confirmed" | "failed"; text: string };

export default function OveragePage() {
  const searchParams = useSearchParams();
  const highlightId = searchParams.get("charge");
  // Back to the org the member came from when the link names it, else the
  // go resolver's role-aware home.
  const fromOrg = searchParams.get("org");
  const backHref =
    fromOrg && /^[A-Za-z0-9_-]+$/.test(fromOrg)
      ? `/dashboard/organization/${fromOrg}`
      : "/dashboard/go/auto";
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const highlightRef = useRef<HTMLDivElement | null>(null);
  // Null until read from storage after mount, so the server render never reads storage.
  const [markers, setMarkers] = useState<OverageMarker[] | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const { data, isLoading, isFetching, isError, dataUpdatedAt, refetch } =
    useQuery({
      queryKey: CHARGES_KEY,
      queryFn: fetchCharges,
    });
  const charges = data?.charges;

  useEffect(() => {
    setMarkers(loadMarkers(Date.now()));
  }, []);

  useEffect(() => {
    if (markers) storeMarkers(markers);
  }, [markers]);

  const hasMarkers = (markers?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasMarkers) return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(tick);
  }, [hasMarkers]);

  // A marker clears only on the server's word: the charge left the list, or is listed FAILED.
  useEffect(() => {
    if (!data || !markers || markers.length === 0) return;
    const verdicts = markers.map((m) => ({ m, v: markerVerdict(m, data) }));
    const decided = verdicts.filter(({ v }) => v !== "pending");
    if (decided.length === 0) return;
    setMarkers(verdicts.filter(({ v }) => v === "pending").map(({ m }) => m));
    setNotice(
      decided.some(({ v }) => v === "failed")
        ? { kind: "failed", text: FAILED_TEXT }
        : { kind: "confirmed", text: CONFIRMED_TEXT },
    );
  }, [data, markers]);

  const onVerified = useCallback((chargeId: string) => {
    setMarkers((prev) => (prev ? withoutMarker(prev, chargeId) : prev));
    setNotice({ kind: "confirmed", text: CONFIRMED_TEXT });
  }, []);

  // Stored at once, so a reload or a closed tab still hides Pay.
  const recordSubmitted = useCallback(
    (marker: OverageMarker) => {
      storeMarkers(upsertMarker(loadMarkers(marker.submittedAt), marker));
      setNotice(null);
      setMarkers((prev) => upsertMarker(prev ?? [], marker));
      void queryClient.invalidateQueries({ queryKey: CHARGES_KEY });
    },
    [queryClient],
  );

  // Novu deep-link nicety: scroll the targeted charge into view once loaded.
  useEffect(() => {
    if (highlightId && highlightRef.current) {
      highlightRef.current.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  }, [highlightId, charges]);

  const payMutation = useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const order = await createOrder(id);

      const loaded = await loadScript(
        "https://checkout.razorpay.com/v1/checkout.js",
      ).catch(() => false);
      if (!loaded || !window.Razorpay) {
        throw new Error(
          "Razorpay checkout failed to load. Please disable ad-blockers and retry.",
        );
      }

      return new Promise<void>((resolve) => {
        const rzp = new window.Razorpay(
          buildCheckoutOptions({
            // keyId can be null when RAZORPAY_KEY_ID is unset; Razorpay's type
            // wants string | undefined, so coerce.
            keyId: order.keyId ?? undefined,
            amount: order.amount,
            currency: order.currency,
            orderId: order.orderId,
            name: "Familiarise",
            description: "Program overage charge",
            // Records even after a payment.failed retry inside the same sheet.
            handler: () => {
              recordSubmitted({
                chargeId: id,
                orderId: order.orderId,
                submittedAt: Date.now(),
              });
              resolve();
            },
            theme: { color: "#2563EB" },
          }),
        );
        rzp.on("payment.failed", () => {
          toast({
            title: "Payment failed",
            description:
              "Your card was declined or the payment timed out. Please try again.",
            variant: "destructive",
          });
          resolve();
        });
        rzp.open();
      });
    },
    onError: (err) => {
      toast({
        title: "Could not start payment",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    },
  });

  const payingId = payMutation.isPending ? payMutation.variables : null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-8">
      {/* A focused settlement task outside any dashboard shell, like /checkout;
          the notification deep link carries no org context, so this link is the way out. */}
      <Link
        href={backHref}
        className="mb-4 inline-flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-900"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to dashboard
      </Link>

      <h1 className="text-xl font-semibold text-zinc-900 mb-1">
        Outstanding charges
      </h1>
      <p className="text-sm text-zinc-500 mb-2">
        Program bookings that exceeded their sponsor&apos;s cap. Settle them to
        keep your access active.
      </p>

      {/* Settlement is webhook-driven, so a freshness line keeps a clearing
          charge from reading as a stale list; dataUpdatedAt bumps per success. */}
      {!isLoading && dataUpdatedAt > 0 && (
        <p className="text-xs text-zinc-400 mb-6" aria-live="polite">
          {isFetching
            ? "Checking for settlement…"
            : `Last updated ${new Date(dataUpdatedAt).toLocaleTimeString("en-IN")}`}
        </p>
      )}

      {notice && (
        <p
          role="status"
          className={
            notice.kind === "confirmed"
              ? "mb-4 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800"
              : "mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
          }
        >
          {notice.text}
        </p>
      )}

      {isError && charges && (
        <div className="mb-4 flex items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <span>Couldn&apos;t refresh — showing the last loaded list.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
          >
            Retry
          </Button>
        </div>
      )}

      {isLoading ? (
        <p className="text-sm text-zinc-500">Loading…</p>
      ) : !charges ? (
        <Card>
          <ErrorState
            title="Couldn't load your charges"
            description="This is a loading problem, not a zero balance."
            onRetry={() => void refetch()}
            retryLabel="Retry"
          />
        </Card>
      ) : charges.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-zinc-500">
            You have no outstanding overage charges.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {charges.map((charge) => {
            const marker = markers?.find((m) => m.chargeId === charge.id);
            return (
              <Card
                key={charge.id}
                ref={charge.id === highlightId ? highlightRef : undefined}
                className={
                  charge.id === highlightId ? "ring-2 ring-blue-500" : undefined
                }
              >
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="text-base">
                      {charge.programName}
                    </CardTitle>
                    {marker ? (
                      <Badge variant="secondary">Confirming</Badge>
                    ) : (
                      charge.status === "FAILED" && (
                        <Badge variant="destructive">Failed</Badge>
                      )
                    )}
                  </div>
                  <CardDescription>{charge.orgName}</CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <span className="text-lg font-semibold text-zinc-900">
                      {formatAmount(charge.amountPaise, charge.currency)}
                    </span>
                    {!marker && (
                      <Button
                        onClick={() => payMutation.mutate(charge.id)}
                        disabled={payMutation.isPending}
                      >
                        {payingId === charge.id ? "Opening…" : "Pay"}
                      </Button>
                    )}
                  </div>
                  {marker && (
                    <PendingConfirmation
                      marker={marker}
                      now={now}
                      onSettled={onVerified}
                    />
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

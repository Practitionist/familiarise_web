"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { z } from "zod";

import { loadScript } from "@/app/checkout/plans/utils";
import { buildCheckoutOptions } from "@/lib/payments/client/checkout-options";
import {
  gatewayFailureMessage,
  reportUnmappedGatewayFailure,
} from "@/lib/payments/gateway-failure-message";
import { goHref } from "@/lib/dashboard/go";
import { useSession } from "@/lib/auth-client";
import {
  autoRecheckDelays,
  chargeView,
  loadMarkers,
  markServerPaid,
  markerVerdict,
  removeMarkers,
  updateStoredMarkers,
  upsertMarker,
  verifyOutcome,
  type ChargeView,
  type OverageMarker,
  type VerifyOutcome,
} from "@/lib/dashboard/overage-confirmation";
import { useToast } from "@/hooks/use-toast";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Note } from "@/components/dashboard/form/parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";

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
const PAID_TEXT = "Payment confirmed. This session is paid.";
const CLEARED_TEXT = "You no longer owe this.";
const FAILED_TEXT = "Your payment didn’t go through. You can pay again.";

// startedAt lets a marker trust only reads begun after its checkout.
async function fetchCharges(): Promise<ChargesRead> {
  const startedAt = Date.now();
  const res = await fetch("/api/overage");
  if (!res.ok) throw new Error("Could not load what is owed");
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
        "We couldn’t start the payment, and nothing was taken. Try again.",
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

const PENDING_COPY: Record<
  Exclude<ChargeView, "pay">,
  { title: string; body: string }
> = {
  confirming: {
    title: "We’re confirming your payment.",
    body: "It usually takes less than a minute. Don’t pay twice.",
  },
  slow: {
    title: "Still confirming.",
    body: "This can take a few minutes. Don’t pay twice.",
  },
  overdue: {
    title: "Still confirming.",
    body: "If money left your account and nothing changes, it comes back by itself within 5 working days.",
  },
};

function PendingConfirmation({
  marker,
  now,
  onServerPaid,
}: Readonly<{
  marker: OverageMarker;
  now: number;
  onServerPaid: (marker: OverageMarker) => void;
}>) {
  const queryClient = useQueryClient();
  const [autoDone, setAutoDone] = useState(false);
  const [checking, setChecking] = useState(false);
  const { chargeId, orderId, submittedAt } = marker;

  // A SUCCEEDED Payment can still leave the charge listed, so only the list read clears the marker.
  const check = useCallback(async (): Promise<number | null> => {
    const outcome = await verifyOrder(orderId);
    if (outcome.kind === "succeeded") {
      onServerPaid({ chargeId, orderId, submittedAt });
    }
    await queryClient.invalidateQueries({ queryKey: CHARGES_KEY });
    return outcome.kind === "wait" ? outcome.retryAfterMs : null;
  }, [chargeId, orderId, submittedAt, onServerPaid, queryClient]);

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
    <li className="px-4 py-3 sm:px-5">
      <Note
        tone="plain"
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              onClick={recheck}
              disabled={checking}
            >
              {checking ? "Checking…" : "Check again"}
            </Button>
            <Button asChild variant="outline" className="min-h-10">
              <Link href={SUPPORT_HREF}>Get help</Link>
            </Button>
          </div>
        }
      >
        {copy && (
          <>
            <strong className="font-semibold">{copy.title}</strong> {copy.body}
          </>
        )}
      </Note>
    </li>
  );
}

type Notice = { kind: "paid" | "cleared" | "failed"; text: string };

const NOTICE_CLASS: Record<Notice["kind"], string> = {
  paid: "border-emerald-200 bg-emerald-50 text-emerald-950",
  cleared: "border-border bg-card text-foreground",
  failed: "border-rose-200 bg-rose-50 text-rose-950",
};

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
  const highlightRef = useRef<HTMLSpanElement | null>(null);
  const viewer = useViewerZone();
  const userId = useSession().data?.user?.id ?? null;
  // Null until read from storage after mount, so the server render never reads storage.
  const [markers, setMarkers] = useState<OverageMarker[] | null>(null);
  const markersRef = useRef<OverageMarker[] | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: CHARGES_KEY,
    queryFn: fetchCharges,
  });
  const charges = data?.charges;

  useEffect(() => {
    setMarkers(userId ? loadMarkers(userId, Date.now()) : null);
  }, [userId]);

  useEffect(() => {
    markersRef.current = markers;
  }, [markers]);

  // Every change re-reads storage and merges, so two tabs never drop each other's markers.
  const applyMarkers = useCallback(
    (op: (list: readonly OverageMarker[]) => OverageMarker[]) => {
      if (!userId) return;
      const next = updateStoredMarkers(
        userId,
        Date.now(),
        markersRef.current ?? [],
        op,
      );
      markersRef.current = next;
      setMarkers(next);
    },
    [userId],
  );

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
    applyMarkers((list) =>
      removeMarkers(
        list,
        decided.map(({ m }) => m),
      ),
    );
    setNotice(
      decided.some(({ v }) => v === "failed")
        ? { kind: "failed", text: FAILED_TEXT }
        : decided.every(({ v }) => v === "paid")
          ? { kind: "paid", text: PAID_TEXT }
          : { kind: "cleared", text: CLEARED_TEXT },
    );
  }, [data, markers, applyMarkers]);

  // Stored at once, so a reload or a closed tab still hides Pay.
  const recordSubmitted = useCallback(
    (marker: OverageMarker) => {
      applyMarkers((list) => upsertMarker(list, marker));
      setNotice(null);
      void queryClient.invalidateQueries({ queryKey: CHARGES_KEY });
    },
    [applyMarkers, queryClient],
  );

  const recordServerPaid = useCallback(
    (marker: OverageMarker) => {
      applyMarkers((list) => markServerPaid(list, marker));
    },
    [applyMarkers],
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
          "The payment window didn’t open. Turn off any ad blocker and try again.",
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
            description: "Extra session on your program",
            // Records even after a payment.failed retry inside the same sheet.
            handler: () => {
              recordSubmitted({
                chargeId: id,
                orderId: order.orderId,
                submittedAt: Date.now(),
              });
              resolve();
            },
            // Closing the sheet unpaid frees the Pay buttons again.
            onDismiss: () => resolve(),
            theme: { color: "#2563EB" },
          }),
        );
        rzp.on("payment.failed", ({ error }) => {
          reportUnmappedGatewayFailure(error, "overage");
          toast({
            title: "Payment didn’t go through",
            description: gatewayFailureMessage(error).description,
            variant: "destructive",
          });
          resolve();
        });
        rzp.open();
      });
    },
    onError: (err) => {
      toast({
        title: "Payment not started",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    },
  });

  const payingId = payMutation.isPending ? payMutation.variables : null;

  const total = charges?.reduce((sum, c) => sum + c.amountPaise, 0) ?? 0;

  let body: ReactNode;
  if (isLoading) {
    body = <PanelRowsSkeleton />;
  } else if (!charges) {
    body = (
      <Panel>
        <ErrorState
          title="We couldn’t load what you owe"
          description="This isn’t a zero. Check your connection and try again."
          onRetry={() => void refetch()}
        />
      </Panel>
    );
  } else if (charges.length === 0) {
    body = (
      <Panel>
        <EmptyState
          title="Nothing to pay"
          description="If a session goes past your program’s limit, it shows here."
        />
      </Panel>
    );
  } else {
    body = (
      <>
        <Panel title="To pay" count={rupees(total)}>
          <PanelRows>
            {charges.map((charge) => {
              const marker = markers?.find((m) => m.chargeId === charge.id);
              const highlighted = charge.id === highlightId;
              return (
                <Fragment key={charge.id}>
                  <PanelRow
                    className={highlighted ? "bg-muted" : undefined}
                    title={
                      <span ref={highlighted ? highlightRef : undefined}>
                        {charge.programName}
                      </span>
                    }
                    detail={`${formatForViewer(charge.createdAt, viewer, "d MMMM yyyy")} · ${charge.orgName}`}
                    status={
                      <span className="flex items-center gap-3">
                        {!marker && charge.status === "FAILED" && (
                          <StatusBadge
                            label="Didn’t go through"
                            tone="critical"
                            withDot
                          />
                        )}
                        <span className="text-sm font-semibold tabular-nums">
                          {rupees(charge.amountPaise)}
                        </span>
                      </span>
                    }
                    actions={
                      !marker && (
                        <Button
                          className="min-h-10"
                          onClick={() => payMutation.mutate(charge.id)}
                          disabled={payMutation.isPending}
                        >
                          {payingId === charge.id ? "Opening…" : "Pay"}
                        </Button>
                      )
                    }
                  />
                  {marker && (
                    <PendingConfirmation
                      marker={marker}
                      now={now}
                      onServerPaid={recordServerPaid}
                    />
                  )}
                </Fragment>
              );
            })}
          </PanelRows>
        </Panel>
        <p className="text-sm text-muted-foreground">
          You can keep booking on your program once this is paid.
        </p>
      </>
    );
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:py-10">
      {/* Outside every dashboard, like checkout, so this link is the way out. */}
      <Link
        href={backHref}
        className="mb-3 inline-flex min-h-10 items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden />
        Overview
      </Link>
      <PageHeader
        title="Extra sessions to pay for"
        description="These went past what a program covers."
      />
      <div className="space-y-6">
        {notice && (
          <p
            role="status"
            className={cn(
              "rounded-xl border px-4 py-3 text-sm sm:px-5",
              NOTICE_CLASS[notice.kind],
            )}
          >
            {notice.text}
          </p>
        )}
        {isError && charges && (
          <Note
            action={
              <Button
                type="button"
                variant="outline"
                className="min-h-10"
                onClick={() => void refetch()}
              >
                Try again
              </Button>
            }
          >
            We couldn’t check for changes. This is the list we had before.
          </Note>
        )}
        {body}
      </div>
    </div>
  );
}

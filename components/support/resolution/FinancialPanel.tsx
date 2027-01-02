"use client";

import { useId, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { refundDetailLines } from "@/lib/appointments/payment-display";
import { throwSupportError } from "@/lib/support/error-copy";
import { STAFF_REFUND_ROLLING_PAISE } from "@/lib/support/staff-refund-limits";
import { TYPED_CONFIRM_WORDS, typedWordFor } from "@/lib/ui/typed-confirm";
import {
  DestructiveNotice,
  TypedConfirmField,
} from "@/components/dashboard/TypedConfirm";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";
import { RefundPurposeField } from "@/components/dashboard/backoffice/RefundPurposeField";
import { REFUND_PURPOSE_COPY } from "@/lib/booking/refund-purpose-choice";
import {
  refundPurposeSchema,
  type RefundPurposeChoice,
} from "@/schemas/refund-purpose";
import { ReasonAction } from "./ReasonAction";
import {
  rupeesToPaise,
  type CaseResolution,
  type RunCaseAction,
} from "./resolution-data";
import type { FundingRail } from "@/lib/payments/funding-rail";

type Recommendation = CaseResolution["recommendations"][number];
type PlanRefund = NonNullable<CaseResolution["planRefund"]>;

/** Whole sessions typed into the box, within what the plan can still give back. */
function parseSessions(text: string, plan: PlanRefund): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const sessions = Number(text.trim());
  return sessions >= 1 && sessions <= plan.removable ? sessions : null;
}

/** The plain per-session sum staff see before recommending. */
function sessionRefundCopy(
  plan: PlanRefund,
  sessions: number,
  amountPaise: number,
) {
  const share = plan.shares[sessions - 1];
  const each = inr(Math.floor(share.paise / sessions));
  const capped =
    amountPaise < share.paise
      ? ` (capped at the ${inr(plan.refundablePaise)} still refundable)`
      : "";
  const left = plan.sessionsTotal - plan.sessionsRefunded - sessions;
  const member =
    share.memberPaise > 0
      ? ` The member also gets ${inr(share.memberPaise)} back for the extra charge they paid.`
      : "";
  return `${sessions} of ${plan.sessionsTotal} sessions × about ${each} each = ${inr(amountPaise)}${capped}.${member} These sessions come off the plan when the refund is approved; ${left} stay on it.`;
}

/** Mirrors the server's send grace: an approval this recent may still be sending its refund. */
const REFUND_SEND_GRACE_MS = 15 * 60 * 1000;

const Preview = z.object({
  data: z.object({
    refundablePaise: z.number(),
    amountPaise: z.number(),
    rail: z.string(),
    blockedReason: z.string().nullable(),
    /** Plain copy for a remedy that moves no money, e.g. a 100% discount booking. */
    note: z.string().nullable(),
    committedPaise: z.number(),
    /** What it also gives back on each payment a member made for a session past the limit. */
    memberCharges: z.array(
      z.object({ newPaise: z.number(), priorPaise: z.number() }),
    ),
    /** What a staff reviewer may still refund before their rolling limit; null for an admin. */
    roomLeftPaise: z.number().nullable(),
    /** What a money-only refund on a plan is for; null on any other. */
    purpose: refundPurposeSchema.nullable(),
    sessionsRemoved: z.number().nullable(),
    /** The lost sessions ticked on the recommendation. */
    coveredSessions: z.array(
      z.object({ id: z.string(), startsAt: z.string() }),
    ),
  }),
});
type RefundPreview = z.infer<typeof Preview>["data"] & {
  recommendationId: string;
};

const when = (iso: string) => <OperatorTime value={iso} />;
const inr = (paise: number) => formatCurrencyAmount(paise, "INR");

/** An approved remedy with no live refund: it failed, was cancelled, or never started. */
export function unsentRefund(rec: Recommendation, now: number): boolean {
  if (!rec.isApproved || rec.voidedAt) return false;
  if (rec.refund) return ["FAILED", "CANCELLED"].includes(rec.refund.status);
  return (
    rec.decidedAt !== null &&
    now - new Date(rec.decidedAt).getTime() >= REFUND_SEND_GRACE_MS
  );
}

/** The line under the sessions box: the sum, the allowed range, or what it is for. */
function sessionsHint(
  plan: PlanRefund,
  sessions: number | null,
  amountPaise: number | null,
  bySessions: boolean,
): string {
  if (plan.removable === 0)
    return "Nothing is left to refund by session count on this plan.";
  if (sessions !== null && amountPaise !== null)
    return sessionRefundCopy(plan, sessions, amountPaise);
  if (bySessions)
    return `Enter 1 to ${plan.removable}: only sessions not yet booked or delivered can be refunded.`;
  return "Refund missed sessions by count, or leave this empty and enter an amount for a money-only refund.";
}

function removesLabel(sessionsRemoved: number | null): string {
  if (!sessionsRemoved) return "";
  const noun = sessionsRemoved === 1 ? "session" : "sessions";
  return ` · Removes ${sessionsRemoved} ${noun} from the plan`;
}

/** A void gives back the plan sessions a session-count remedy removed. */
function voidSessionsNote(sessionsRemoved: number | null): string {
  if (!sessionsRemoved) return "";
  return sessionsRemoved === 1
    ? " 1 session goes back to the plan."
    : ` ${sessionsRemoved} sessions go back to the plan.`;
}

function heldEarningsLabel(count: number) {
  if (count === 0) return "No unpaid earnings to hold";
  return count === 1
    ? "1 unpaid earning held"
    : `${count} unpaid earnings held`;
}

function recommendationStatus(rec: Recommendation): React.ReactNode {
  if (rec.voidedAt) return <>Voided {when(rec.voidedAt)}</>;
  if (!rec.decidedAt) return "Awaiting review";
  if (!rec.isApproved) return "Declined";
  return rec.refund
    ? `Approved · Refund ${humanizeEnum(rec.refund.status).toLowerCase()}`
    : "Approved · Refund not sent yet";
}

/** What the recommendation says the refund is for: its purpose, or the sessions it takes off the plan. */
function RefundCause({ preview }: Readonly<{ preview: RefundPreview }>) {
  const { purpose, sessionsRemoved, coveredSessions } = preview;
  if (!purpose && !sessionsRemoved) return null;
  return (
    <dl className="space-y-1 text-sm">
      {purpose && (
        <div>
          <dt className="text-xs text-muted-foreground">
            What this refund is for
          </dt>
          <dd>
            {REFUND_PURPOSE_COPY[purpose].label}:{" "}
            {REFUND_PURPOSE_COPY[purpose].hint}
          </dd>
        </div>
      )}
      {sessionsRemoved && (
        <div>
          <dt className="text-xs text-muted-foreground">
            Lost sessions ticked, of {sessionsRemoved} taken off the plan
          </dt>
          {coveredSessions.length === 0 ? (
            <dd>None ticked</dd>
          ) : (
            coveredSessions.map((o) => <dd key={o.id}>{when(o.startsAt)}</dd>)
          )}
        </div>
      )}
    </dl>
  );
}

function VoidDialog({
  payerName,
  rec,
  busy,
  onClose,
  run,
}: Readonly<{
  payerName?: string | null;
  rec: Recommendation | null;
  busy: boolean;
  onClose: () => void;
  run: RunCaseAction;
}>) {
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const toPayer = payerName ? ` to ${payerName}` : "";
  return (
    <AlertDialog
      open={rec !== null}
      onOpenChange={(open) => {
        if (!open) {
          setReason("");
          onClose();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Void this approved refund?</AlertDialogTitle>
          <AlertDialogDescription>
            {rec &&
              `${inr(rec.amountPaise)}${toPayer} will not be retried. No money moves; the approval is withdrawn and recorded on the case.${voidSessionsNote(rec.sessionsRemoved)}`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <label htmlFor={reasonId} className="text-sm font-medium">
          Reason for voiding
        </label>
        <Textarea
          id={reasonId}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Why this refund should not be sent"
        />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={busy || !reason.trim()}
            onClick={() => {
              if (rec)
                run(
                  {
                    action: "VOID_RECOMMENDATION",
                    recommendationId: rec.id,
                    reason: reason.trim(),
                  },
                  () => {
                    setReason("");
                    onClose();
                  },
                );
            }}
          >
            Void refund
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ReviewDialog({
  payerName,
  preview,
  limitPaise,
  busy,
  onClose,
  run,
}: Readonly<{
  payerName?: string | null;
  preview: RefundPreview | null;
  limitPaise: number | null;
  busy: boolean;
  onClose: () => void;
  run: RunCaseAction;
}>) {
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const word = preview
    ? typedWordFor(TYPED_CONFIRM_WORDS.refund, preview.amountPaise)
    : undefined;
  const givesBackAll =
    preview !== null &&
    preview.blockedReason === null &&
    (preview.rail === "CREDITS" ||
      preview.amountPaise >= preview.refundablePaise);
  const memberCharges = preview?.memberCharges ?? [];
  const memberPaise = memberCharges.reduce((sum, c) => sum + c.newPaise, 0);
  // Each payment is held to the limit by itself.
  const overLimit =
    preview !== null &&
    limitPaise !== null &&
    [
      preview.committedPaise + preview.amountPaise,
      ...memberCharges.map((c) => c.priorPaise + c.newPaise),
    ].some((paise) => paise > limitPaise);
  // All the cash it sends against the staff rolling room; the approval refuses above it.
  const roomLeftPaise = preview?.roomLeftPaise ?? null;
  const overRoom =
    preview !== null &&
    roomLeftPaise !== null &&
    preview.amountPaise + memberPaise > roomLeftPaise;
  return (
    <AlertDialog
      open={preview !== null}
      onOpenChange={(open) => {
        if (!open) {
          setReason("");
          setTyped("");
          onClose();
        }
      }}
    >
      <AlertDialogContent className="max-h-[calc(100dvh-1.5rem)] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {payerName ? `Review refund to ${payerName}` : "Review refund"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {preview &&
              (preview.rail === "CREDITS"
                ? (preview.note ??
                  "Restore the booking's credits in full. No cash refund is sent.")
                : `${inr(preview.amountPaise)} of the ${inr(preview.refundablePaise)} that can still be refunded.`)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {preview && <RefundCause preview={preview} />}
        <DestructiveNotice>
          This sends the refund to the buyer the way they paid. A refund cannot
          be undone.
        </DestructiveNotice>
        {givesBackAll && (
          <p className="text-sm">
            This gives back everything left, so it ends what they booked: a 1:1,
            mentorship or trial with sessions still to come is cancelled, and a
            class or webinar place is taken away.
          </p>
        )}
        {memberPaise > 0 && (
          <p className="text-sm">
            {refundDetailLines({
              currency: "INR",
              memberRefundPaise: memberPaise,
            }).trim()}
          </p>
        )}
        {preview !== null && preview.committedPaise > 0 && (
          <p className="text-xs text-muted-foreground">
            Already refunded or committed on this payment:{" "}
            {inr(preview.committedPaise)}.
          </p>
        )}
        {preview !== null && preview.roomLeftPaise !== null && (
          <p className="text-xs text-muted-foreground">
            You can refund up to {inr(preview.roomLeftPaise)} more. Your limit
            counts the last 24 hours.
          </p>
        )}
        {preview?.blockedReason && (
          <p role="alert" className="text-sm text-destructive">
            This refund can’t be sent. {preview.blockedReason}.
          </p>
        )}
        {overLimit && limitPaise !== null && (
          <p role="alert" className="text-sm text-destructive">
            This takes the payment past your {inr(limitPaise)} limit. Ask an
            admin to send it.
          </p>
        )}
        {overRoom && roomLeftPaise !== null && (
          <p role="alert" className="text-sm text-destructive">
            This refund is more than the {inr(roomLeftPaise)} left of your{" "}
            {inr(STAFF_REFUND_ROLLING_PAISE)} limit for the last 24 hours. Ask
            an admin to send it.
          </p>
        )}
        <label htmlFor={reasonId} className="text-sm font-medium">
          Refund review reason
        </label>
        <Textarea
          id={reasonId}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-describedby={`${reasonId}-hint`}
        />
        <p
          id={`${reasonId}-hint`}
          className="text-[13px] text-muted-foreground"
        >
          At least 5 characters.
        </p>
        {word && (
          <TypedConfirmField
            word={word}
            value={typed}
            onChange={setTyped}
            disabled={busy}
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button
            disabled={
              busy ||
              overLimit ||
              overRoom ||
              (word !== undefined && typed !== word) ||
              Boolean(preview?.blockedReason) ||
              reason.trim().length < 5
            }
            onClick={() => {
              if (preview)
                run(
                  {
                    action: "REVIEW_REFUND",
                    recommendationId: preview.recommendationId,
                    approve: true,
                    reason: reason.trim(),
                    expectedRefundablePaise: preview.refundablePaise,
                    expectedMemberPaise: memberPaise,
                    ...(word ? { confirm: typed } : {}),
                  },
                  () => {
                    setReason("");
                    setTyped("");
                    onClose();
                  },
                );
            }}
          >
            Confirm refund review
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RecommendForm({
  paymentId,
  creditFunded,
  plan,
  limitPaise,
  busy,
  run,
}: Readonly<{
  paymentId: string;
  /** The credits rail returns the whole booking, so the seat is always released. */
  creditFunded: boolean;
  /** Set for a 1:1 plan payment: the refund may be priced in sessions. */
  plan: PlanRefund | null;
  limitPaise: number | null;
  busy: boolean;
  run: RunCaseAction;
}>) {
  const seatId = useId();
  const [amount, setAmount] = useState("");
  const [sessionsText, setSessionsText] = useState("");
  const [reason, setReason] = useState("");
  const [releaseChosen, setReleaseChosen] = useState(false);
  const [purpose, setPurpose] = useState<RefundPurposeChoice | null>(null);
  const [covered, setCovered] = useState<string[]>([]);
  const releasesSeat = creditFunded || releaseChosen;
  const sessions = plan ? parseSessions(sessionsText, plan) : null;
  const sessionAmount =
    plan && sessions !== null
      ? Math.min(plan.shares[sessions - 1].paise, plan.refundablePaise)
      : null;
  const bySessions = plan !== null && sessionsText.trim() !== "";
  const amountPaise = bySessions ? sessionAmount : rupeesToPaise(amount);
  const asksPurpose = plan !== null && !bySessions;
  const tooManyCovered = bySessions && covered.length > (sessions ?? 0);
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (amountPaise === null) return;
        run(
          {
            action: "RECOMMEND_REFUND",
            paymentId,
            amountPaise,
            reason: reason.trim(),
            releasesSeat,
            ...(bySessions && sessions !== null
              ? {
                  sessions,
                  ...(covered.length > 0
                    ? { coveredOccurrenceIds: covered }
                    : {}),
                }
              : {}),
            ...(asksPurpose && purpose ? { purpose } : {}),
          },
          () => {
            setAmount("");
            setSessionsText("");
            setReason("");
            setReleaseChosen(false);
            setPurpose(null);
            setCovered([]);
          },
        );
      }}
    >
      {plan && (
        <div className="space-y-1.5">
          <Label htmlFor={`${seatId}-sessions`}>Sessions to refund</Label>
          <Input
            id={`${seatId}-sessions`}
            type="number"
            min="1"
            max={plan.removable}
            step="1"
            disabled={plan.removable === 0}
            value={sessionsText}
            onChange={(event) => setSessionsText(event.target.value)}
            aria-describedby={`${seatId}-sessions-hint`}
          />
          <p
            id={`${seatId}-sessions-hint`}
            className="text-[13px] text-muted-foreground"
          >
            {sessionsHint(plan, sessions, sessionAmount, bySessions)}
          </p>
        </div>
      )}
      {plan && bySessions && plan.voided.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">
            Which lost sessions is this for?
          </legend>
          <p className="text-[13px] text-muted-foreground">
            A session you tick is not refunded again if the plan is cancelled
            later. With none ticked, the refund counts for the session this case
            is about, if it is about one.
          </p>
          {plan.voided.map((o) => (
            <label key={o.id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={covered.includes(o.id)}
                onChange={(event) =>
                  setCovered((ids) =>
                    event.target.checked
                      ? [...ids, o.id]
                      : ids.filter((id) => id !== o.id),
                  )
                }
              />
              {when(o.startsAt)}
            </label>
          ))}
          {tooManyCovered && (
            <p role="alert" className="text-[13px] text-destructive">
              Tick at most as many sessions as you refund.
            </p>
          )}
        </fieldset>
      )}
      {!bySessions && (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={`${seatId}-amount`}>Amount (₹)</Label>
            <Input
              id={`${seatId}-amount`}
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              aria-describedby={
                creditFunded ? `${seatId}-amount-hint` : undefined
              }
            />
            {creditFunded && (
              <p
                id={`${seatId}-amount-hint`}
                className="text-[13px] text-muted-foreground"
              >
                Paid with credits: enter 0 to give all the credits back.
              </p>
            )}
          </div>
          {asksPurpose && (
            <RefundPurposeField
              value={purpose}
              onChange={setPurpose}
              disabled={busy}
            />
          )}
        </>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={`${seatId}-reason`}>Reason</Label>
        <Textarea
          id={`${seatId}-reason`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-describedby={`${seatId}-reason-hint`}
        />
        <p
          id={`${seatId}-reason-hint`}
          className="text-[13px] text-muted-foreground"
        >
          Kept on the case. The reviewer adds their own, at least 5 characters.
        </p>
      </div>
      <div className="flex items-start gap-3">
        <input
          id={seatId}
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
          checked={releasesSeat}
          disabled={creditFunded}
          aria-describedby={`${seatId}-hint`}
          onChange={(event) => setReleaseChosen(event.target.checked)}
        />
        <div className="space-y-1">
          <label htmlFor={seatId} className="block font-medium">
            Also take away their place
          </label>
          <p
            id={`${seatId}-hint`}
            className="text-[13px] text-muted-foreground"
          >
            {creditFunded
              ? "Always on for credits. "
              : "Unticked, they keep their place, unless this gives back everything left: that ends a 1:1, mentorship or trial, or their class or webinar place. "}
            Ticked, they lose the sessions and recordings once the refund is
            sent, and someone else can take a class or webinar seat. A part
            refund does not cancel the booking.
          </p>
        </div>
      </div>
      {limitPaise !== null && (
        <p className="text-[13px] text-muted-foreground">
          You can send up to {inr(limitPaise)} on one payment, counting all
          support refunds on it. An admin sends more.
        </p>
      )}
      <Button
        className="min-h-10 w-full sm:w-auto"
        disabled={
          busy ||
          !reason.trim() ||
          amountPaise === null ||
          tooManyCovered ||
          (asksPurpose && !purpose)
        }
      >
        Recommend refund
      </Button>
    </form>
  );
}

/** The case's refund recommendations with their review, retry and void, and the form that recommends one. */
export function RefundPanel({
  caseId,
  payerName,
  paymentId,
  paymentRail,
  data,
  busy,
  run,
}: Readonly<{
  caseId: string;
  /** Who paid `paymentId`, so who its refund goes back to. */
  payerName?: string | null;
  paymentId?: string;
  paymentRail?: FundingRail;
  data: CaseResolution;
  busy: boolean;
  run: RunCaseAction;
}>) {
  const { toast } = useToast();
  const [preview, setPreview] = useState<RefundPreview | null>(null);
  const [voiding, setVoiding] = useState<Recommendation | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const canMoney = data.canExecuteMoney;
  const now = Date.now();
  // A recommendation can be for another payment on the case, whose payer isn't known here.
  const payerOf = (rec?: Recommendation | null) =>
    rec?.paymentId === paymentId ? payerName : null;
  const loadPreview = async (recommendationId: string) => {
    setPreviewLoading(true);
    try {
      const response = await fetch(
        `/api/support/cases/${caseId}/recommendations/${recommendationId}/preview`,
      );
      if (!response.ok) await throwSupportError(response, "refund preview");
      setPreview({
        ...Preview.parse(await response.json()).data,
        recommendationId,
      });
    } catch (error) {
      toast({
        title: "Refund preview unavailable",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setPreviewLoading(false);
    }
  };
  return (
    <>
      <div className="space-y-4">
        {data.recommendations.map((rec) => {
          const unsent = unsentRefund(rec, now);
          return (
            <div
              key={rec.id}
              className="space-y-1.5 rounded-lg border border-border p-3 text-[13px]"
            >
              <p>
                {inr(rec.amountPaise)} · {rec.reason}
              </p>
              <p>
                {recommendationStatus(rec)}
                {rec.releasesSeat ? " · Releases the seat" : ""}
                {removesLabel(rec.sessionsRemoved)}
                {rec.purpose && ` · ${REFUND_PURPOSE_COPY[rec.purpose].label}`}
              </p>
              <div className="flex flex-wrap gap-2">
                {canMoney && !rec.decidedAt && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || previewLoading}
                    onClick={() => void loadPreview(rec.id)}
                  >
                    Review refund
                  </Button>
                )}
                {canMoney && unsent && rec.refund?.status !== "CANCELLED" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || previewLoading}
                    onClick={() => void loadPreview(rec.id)}
                  >
                    Retry refund
                  </Button>
                )}
                {data.canVoidRecommendations && unsent && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setVoiding(rec)}
                  >
                    Void
                  </Button>
                )}
                {canMoney && !rec.decidedAt && (
                  <ReasonAction
                    label="Decline"
                    confirmLabel="Decline recommendation"
                    minLength={5}
                    busy={busy}
                    onConfirm={(reason, done) =>
                      run(
                        {
                          action: "REVIEW_REFUND",
                          recommendationId: rec.id,
                          approve: false,
                          reason,
                        },
                        done,
                      )
                    }
                  />
                )}
              </div>
            </div>
          );
        })}
        {paymentId && (
          <RecommendForm
            paymentId={paymentId}
            creditFunded={paymentRail === "CREDITS"}
            plan={
              data.planRefund?.paymentId === paymentId ? data.planRefund : null
            }
            limitPaise={data.refundLimitPaise}
            busy={busy}
            run={run}
          />
        )}
        {canMoney && !paymentId && data.refundLimitPaise !== null && (
          <p className="text-[13px] text-muted-foreground">
            You can approve up to {inr(data.refundLimitPaise)} per payment; an
            admin sends anything larger.
          </p>
        )}
      </div>
      <ReviewDialog
        payerName={payerOf(
          data.recommendations.find((r) => r.id === preview?.recommendationId),
        )}
        preview={preview}
        limitPaise={data.refundLimitPaise}
        busy={busy}
        onClose={() => setPreview(null)}
        run={run}
      />
      <VoidDialog
        payerName={payerOf(voiding)}
        rec={voiding}
        busy={busy}
        onClose={() => setVoiding(null)}
        run={run}
      />
    </>
  );
}

/** A member's extra charges on the case's booking, and the action that lets them off one they have not paid. */
export function MemberChargesPanel({
  data,
  busy,
  run,
}: Readonly<{ data: CaseResolution; busy: boolean; run: RunCaseAction }>) {
  return (
    <div className="space-y-3">
      {data.memberCharges.map((charge) => (
        <div
          key={charge.id}
          className="space-y-2 rounded-lg border border-border p-3 text-[13px]"
        >
          <p>
            {inr(charge.amountPaise)} ·{" "}
            {charge.waivedAt ? (
              <>
                Waived {when(charge.waivedAt)}
                {charge.reason && ` · ${charge.reason}`}
              </>
            ) : (
              "Not paid"
            )}
          </p>
          {data.canExecuteMoney && !charge.waivedAt && (
            <ReasonAction
              label={`Waive ${inr(charge.amountPaise)}`}
              confirmLabel="Waive this charge"
              minLength={5}
              busy={busy}
              onConfirm={(reason, done) =>
                run(
                  {
                    action: "WAIVE_CHARGE",
                    overageEventId: charge.id,
                    expectedPaise: charge.amountPaise,
                    reason,
                  },
                  done,
                )
              }
            />
          )}
        </div>
      ))}
    </div>
  );
}

/** The payout holds placed from this case, and the action that places one on its payment. */
export function PayoutHoldPanel({
  paymentId,
  data,
  busy,
  run,
}: Readonly<{
  paymentId?: string;
  data: CaseResolution;
  busy: boolean;
  run: RunCaseAction;
}>) {
  return (
    <div className="space-y-3">
      {data.holds.map((hold) => (
        <div
          key={hold.id}
          className="space-y-1 rounded border border-border p-2 text-xs"
        >
          <p>
            {hold.reason} ·{" "}
            {hold.releasedAt ? (
              <>Released {when(hold.releasedAt)}</>
            ) : (
              <>Payout held since {when(hold.createdAt)}</>
            )}
          </p>
          {!hold.releasedAt && (
            <p className="text-muted-foreground">
              {heldEarningsLabel(hold.earningsHeld)}
            </p>
          )}
          {data.canManageHolds && !hold.releasedAt && (
            <ReasonAction
              label="Release hold"
              confirmLabel="Release this hold"
              busy={busy}
              onConfirm={(reason, done) =>
                run({ action: "RELEASE_HOLD", holdId: hold.id, reason }, done)
              }
            />
          )}
        </div>
      ))}
      {data.canManageHolds && paymentId && (
        <ReasonAction
          defaultOpen={data.holds.every((hold) => hold.releasedAt !== null)}
          label="Hold payout"
          confirmLabel="Hold this payout"
          busy={busy}
          onConfirm={(reason, done) =>
            run({ action: "APPLY_HOLD", paymentId, reason }, done)
          }
        />
      )}
    </div>
  );
}

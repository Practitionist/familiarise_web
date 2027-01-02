"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { PanelRow } from "@/components/dashboard/Panel";
import { OperatorTime } from "@/lib/time/operator-time";
import type { CaseBooking, StaffCasePayment } from "@/types/support-case";
import { formatCurrencyAmount } from "@/utils/formatting";
import { cn } from "@/utils/tailwind";
import { CaseAttachments } from "../CaseAttachments";
import {
  MemberChargesPanel,
  PayoutHoldPanel,
  RefundPanel,
  unsentRefund,
} from "./FinancialPanel";
import { ReasonAction } from "./ReasonAction";
import {
  DECISION_APPEAL_DAYS,
  decisionInForce,
  Outcome,
  outcomeLabel,
  outcomesFor,
  useCaseAction,
  useCaseResolution,
  useLegalHold,
  type RunCaseAction,
  type CaseResolution,
  type DecisionOutcome,
} from "./resolution-data";
import {
  SELF_REVIEW_REASON_MAX,
  SELF_REVIEW_REASON_MIN,
} from "@/schemas/support-case-decision";

type Run = RunCaseAction;
const when = (iso: string) => <OperatorTime value={iso} />;

/** A rule that keeps the viewer from acting here, said where the form would be. */
function Blocked({ why }: Readonly<{ why: string }>) {
  return <p className="text-sm text-muted-foreground">{why}</p>;
}

/**
 * One line of "Put it right": what is true now, and one button that opens one
 * small dialog. The dialog's content is mounted only while it is open.
 */
function ActRow({
  title,
  detail,
  button,
  buttonName,
  heading,
  description,
  open,
  onOpenChange,
  wide = false,
  children,
}: Readonly<{
  title: string;
  detail: ReactNode;
  button: string;
  /** The button's full name, where its one word wouldn't say what it opens. */
  buttonName: string;
  heading: string;
  description: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  wide?: boolean;
  children: (close: () => void) => ReactNode;
}>) {
  const [own, setOwn] = useState(false);
  const shown = open ?? own;
  const change = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  return (
    <PanelRow
      title={title}
      detail={detail}
      actions={
        <>
          <Button
            variant="outline"
            className="min-h-10"
            aria-label={buttonName}
            onClick={() => change(true)}
          >
            {button}
          </Button>
          <Dialog open={shown} onOpenChange={change}>
            <DialogContent
              className={cn(
                "max-h-[calc(100dvh-3rem)] overflow-y-auto",
                wide ? "sm:max-w-2xl" : "sm:max-w-md",
              )}
            >
              <DialogHeader className="text-left">
                <DialogTitle>{heading}</DialogTitle>
                <DialogDescription>{description}</DialogDescription>
              </DialogHeader>
              <div className="space-y-4 text-sm">
                {children(() => change(false))}
              </div>
            </DialogContent>
          </Dialog>
        </>
      }
    />
  );
}

/**
 * Records the case's decision. Once one exists only an admin may supersede it,
 * while its appeal window is open; the correction keeps that window. The
 * operator whose decision is under appeal also gives a self-review reason.
 */
function DecisionForm({
  data,
  busy,
  run,
  onDone,
}: Readonly<{
  data: CaseResolution;
  busy: boolean;
  run: Run;
  onDone: () => void;
}>) {
  const fieldId = useId();
  const outcomes = outcomesFor(data);
  const [outcome, setOutcome] = useState<DecisionOutcome>(
    outcomes[0] ?? "NO_REMEDY",
  );
  const [explanation, setExplanation] = useState("");
  const [privateRationale, setPrivateRationale] = useState("");
  const [selfReviewReason, setSelfReviewReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const selfReview = data.selfReviewRequired === true;
  const reviewLength = selfReviewReason.trim().length;
  const ready =
    explanation.trim() !== "" &&
    (!selfReview ||
      (reviewLength >= SELF_REVIEW_REASON_MIN &&
        reviewLength <= SELF_REVIEW_REASON_MAX));
  const current = decisionInForce(data.decisions);
  const supersedable =
    current?.appealUntil !== null &&
    current?.appealUntil !== undefined &&
    new Date(current.appealUntil).getTime() > Date.now();
  if (current && !(data.isAdmin && supersedable))
    return (
      <Blocked why="Only an admin can change a decided case, while its appeal window is open." />
    );
  const appealUntil = current?.appealUntil
    ? new Date(current.appealUntil)
    : new Date(Date.now() + DECISION_APPEAL_DAYS * 86_400_000);
  return (
    <>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) setConfirming(true);
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor={`${fieldId}-outcome`}>What did you decide?</Label>
          <select
            id={`${fieldId}-outcome`}
            className="min-h-10 w-full rounded-md border bg-background px-2"
            value={outcome}
            onChange={(event) => setOutcome(Outcome.parse(event.target.value))}
          >
            {outcomes.map((value) => (
              <option key={value} value={value}>
                {outcomeLabel(data, value)}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${fieldId}-explanation`}>
            What the customer will read
          </Label>
          <Textarea
            id={`${fieldId}-explanation`}
            value={explanation}
            onChange={(event) => setExplanation(event.target.value)}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${fieldId}-note`}>
            Note for the team (optional)
          </Label>
          <Textarea
            id={`${fieldId}-note`}
            value={privateRationale}
            onChange={(event) => setPrivateRationale(event.target.value)}
          />
        </div>
        {selfReview && (
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-self`}>
              Why you are reviewing your own decision
            </Label>
            <Textarea
              id={`${fieldId}-self`}
              value={selfReviewReason}
              onChange={(event) => setSelfReviewReason(event.target.value)}
              maxLength={SELF_REVIEW_REASON_MAX}
              aria-describedby={`${fieldId}-self-hint`}
              required
            />
            <p
              id={`${fieldId}-self-hint`}
              className="text-[13px] text-muted-foreground"
            >
              {SELF_REVIEW_REASON_MIN} to {SELF_REVIEW_REASON_MAX} characters.
              The customer is told the same person reviewed it, and where else
              they can go.
            </p>
          </div>
        )}
        <Button className="min-h-10" disabled={busy || !ready}>
          {current ? "Review decision" : "Record decision"}
        </Button>
      </form>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {current ? "Supersede this decision?" : "Record this decision?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {current
                ? "The new decision replaces the one in force and notifies the customer. The case stays resolved."
                : "Decisions can't be edited once recorded. Recording one resolves the case and notifies the customer."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Outcome</dt>
              <dd className="font-medium">{outcomeLabel(data, outcome)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                The customer will read
              </dt>
              <dd className="whitespace-pre-wrap rounded border border-border p-2">
                {explanation.trim()}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Appeal window</dt>
              <dd>
                The customer can appeal until {current ? "" : "about "}
                <OperatorTime value={appealUntil} />.
              </dd>
            </div>
          </dl>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep editing</AlertDialogCancel>
            <Button
              disabled={busy}
              onClick={() =>
                run(
                  {
                    action: "DECIDE",
                    outcome,
                    explanation: explanation.trim(),
                    ...(privateRationale.trim()
                      ? { privateRationale: privateRationale.trim() }
                      : {}),
                    ...(current ? { supersedesDecisionId: current.id } : {}),
                    ...(selfReview
                      ? { selfReviewReason: selfReviewReason.trim() }
                      : {}),
                  },
                  () => {
                    setConfirming(false);
                    setExplanation("");
                    setPrivateRationale("");
                    setSelfReviewReason("");
                    onDone();
                  },
                )
              }
            >
              {current ? "Supersede decision" : "Record decision and resolve"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function LegalHoldToggle({
  caseId,
  legalHoldAt,
}: Readonly<{ caseId: string; legalHoldAt: string | null }>) {
  const hold = useLegalHold(caseId);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <p className="text-muted-foreground">
        {legalHoldAt ? (
          <>
            Legal hold since {when(legalHoldAt)}: evidence is kept past the
            retention period.
          </>
        ) : (
          "No legal hold: files are deleted 1 year and case text 3 years after the case closes."
        )}
      </p>
      <Button
        size="sm"
        variant="outline"
        disabled={hold.isPending}
        onClick={() => hold.mutate(!legalHoldAt)}
      >
        {legalHoldAt ? "Lift legal hold" : "Place legal hold"}
      </Button>
    </div>
  );
}

function EvidenceRequestsPanel({
  caseId,
  data,
  busy,
  run,
}: Readonly<{
  caseId: string;
  data: CaseResolution;
  busy: boolean;
  run: Run;
}>) {
  const [recipient, setRecipient] = useState("");
  const [prompt, setPrompt] = useState("");
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Responses stay with the platform review team.
      </p>
      {data.evidenceRequests.map((request) => {
        let status = "Awaiting response";
        if (request.cancelledAt) status = "Cancelled";
        else if (request.respondedAt) status = "Responded";
        const late =
          request.respondedAt !== null &&
          new Date(request.respondedAt) > new Date(request.dueAt);
        return (
          <div
            key={request.id}
            className="space-y-1 rounded border border-border p-2 text-xs"
          >
            <p>{request.prompt}</p>
            <p className="text-muted-foreground">
              Due {when(request.dueAt)} · {status}
            </p>
            {request.responseBody && (
              <p className="whitespace-pre-wrap">{request.responseBody}</p>
            )}
            {late && (
              <p className="text-muted-foreground">
                Received after the requested deadline
              </p>
            )}
            <CaseAttachments caseId={caseId} evidenceRequestId={request.id} />
            {!request.respondedAt && !request.cancelledAt && (
              <ReasonAction
                label="Cancel request"
                confirmLabel="Cancel evidence request"
                busy={busy}
                onConfirm={(reason, done) =>
                  run(
                    {
                      action: "CANCEL_EVIDENCE",
                      requestId: request.id,
                      reason,
                    },
                    done,
                  )
                }
              />
            )}
          </div>
        );
      })}
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          run(
            {
              action: "REQUEST_EVIDENCE",
              recipientUserId: recipient,
              prompt: prompt.trim(),
            },
            () => setPrompt(""),
          );
        }}
      >
        <select
          aria-label="Evidence recipient"
          className="w-full rounded-md border bg-background p-2"
          value={recipient}
          onChange={(event) => setRecipient(event.target.value)}
          required
        >
          <option value="">Select recipient</option>
          {data.recipients.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name ?? person.id}
            </option>
          ))}
        </select>
        <Textarea
          aria-label="Evidence request"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder="Ask for specific evidence"
          required
        />
        <Button size="sm" disabled={busy || !recipient || !prompt.trim()}>
          Request evidence
        </Button>
      </form>
    </div>
  );
}

const inr = (paise: number, currency: string) =>
  formatCurrencyAmount(paise, currency);

type Payment = StaffCasePayment;
type Refunded = NonNullable<CaseBooking["facts"]["refunded"]> | null;

/** "was paid" is said only of a payment that succeeded. */
function moneyNow(payment: Payment | null | undefined): string {
  if (!payment) return "";
  const amount = inr(payment.amountPaise, payment.currency);
  if (payment.status === "SUCCEEDED") return `${amount} was paid. `;
  return `The ${amount} payment is ${payment.status.toLowerCase()}, not paid. `;
}

/**
 * What is true of the money now. A refunded total is named only where the case
 * carries one: `undefined` means it is not known here.
 */
function refundLine(
  data: CaseResolution,
  payment: Payment | null | undefined,
  refunded: Refunded | undefined,
): string {
  const parts: string[] = [];
  if (payment && payment.status !== "SUCCEEDED")
    parts.push(
      `${inr(payment.amountPaise, payment.currency)} payment ${payment.status.toLowerCase()}`,
    );
  else if (payment) {
    const paid = `${inr(payment.amountPaise, payment.currency)} paid`;
    if (refunded)
      parts.push(`${paid}, ${inr(refunded.paise, refunded.currency)} refunded`);
    else if (refunded === null) parts.push(`${paid}, nothing refunded yet`);
    else parts.push(paid);
  }
  const waiting = data.recommendations.filter(
    (rec) => !rec.decidedAt && !rec.voidedAt,
  ).length;
  if (waiting > 0)
    parts.push(
      waiting === 1
        ? "1 refund waits for review"
        : `${waiting} refunds wait for review`,
    );
  const unsent = data.recommendations.filter((rec) =>
    unsentRefund(rec, Date.now()),
  ).length;
  if (unsent > 0)
    parts.push(
      unsent === 1
        ? "1 approved refund was not sent"
        : `${unsent} approved refunds were not sent`,
    );
  return parts.join(". ");
}

function holdLine(data: CaseResolution): ReactNode {
  const held = data.holds.find((hold) => !hold.releasedAt);
  if (held) return <>Held from this case since {when(held.createdAt)}</>;
  return "Not held from this case";
}

function memberChargeLine(data: CaseResolution): string {
  const unpaid = data.memberCharges.filter((charge) => !charge.waivedAt);
  if (unpaid.length === 0) return "Waived by our team";
  const total = unpaid.reduce((sum, charge) => sum + charge.amountPaise, 0);
  return `The member has not paid ${formatCurrencyAmount(total, "INR")}`;
}

function proofLine(data: CaseResolution): ReactNode {
  const open = data.evidenceRequests.filter(
    (request) => !request.respondedAt && !request.cancelledAt,
  );
  const answered = data.evidenceRequests.filter((r) => r.respondedAt).length;
  if (open.length > 0) {
    const who = data.recipients.find((p) => p.id === open[0].recipientUserId);
    return (
      <>
        {who?.name ?? "Someone"} was asked. Due {when(open[0].dueAt)}
      </>
    );
  }
  if (answered > 0)
    return answered === 1 ? "1 answer is in" : `${answered} answers are in`;
  return "Nobody has been asked";
}

/** The decision in force and earlier ones, each with what the customer read. */
function Decisions({ data }: Readonly<{ data: CaseResolution }>) {
  const superseded = new Set(
    data.decisions.map((decision) => decision.supersedesDecisionId),
  );
  return data.decisions.map((decision) => (
    <div key={decision.id} className="space-y-2 border-b border-border pb-3">
      <p className="font-medium">
        {outcomeLabel(data, decision.outcome)}
        {superseded.has(decision.id) ? " · Superseded" : ""}
      </p>
      <p className="whitespace-pre-wrap">{decision.explanation}</p>
      {decision.privateRationale && (
        <p className="rounded border border-dashed border-border p-2 text-xs">
          Note for the team: {decision.privateRationale}
        </p>
      )}
      {decision.selfReviewReason && (
        <p className="rounded border border-dashed border-border p-2 text-xs">
          Self-review by the original decider: {decision.selfReviewReason}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Decided {when(decision.createdAt)}
        {decision.appealUntil && (
          <> · Appealable until {when(decision.appealUntil)}</>
        )}
      </p>
    </div>
  ));
}

function decisionLine(data: CaseResolution): ReactNode {
  const current = decisionInForce(data.decisions);
  if (!current) return "Not decided yet";
  return (
    <>
      {outcomeLabel(data, current.outcome)}. {current.explanation}
      {current.appealUntil && (
        <> Appealable until {when(current.appealUntil)}</>
      )}
    </>
  );
}

/** What shows in place of the actions while they load, fail or are not the viewer's. */
function Unmanageable({
  loading,
  failed,
  onRetry,
  decideOpen,
  onDecideOpenChange,
  solveWithNote,
}: Readonly<{
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  decideOpen?: boolean;
  onDecideOpenChange?: (open: boolean) => void;
  solveWithNote: ReactNode;
}>) {
  let state: ReactNode = null;
  if (loading) state = "Loading what you can do…";
  else if (failed)
    state = (
      <Button variant="outline" className="min-h-10" onClick={onRetry}>
        Retry case resolution
      </Button>
    );
  return (
    <>
      {state && (
        <li className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
          {state}
        </li>
      )}
      {decideOpen && (
        <Dialog open onOpenChange={onDecideOpenChange}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader className="text-left">
              <DialogTitle>Decide and solve</DialogTitle>
              <DialogDescription>
                A decision isn’t open to you on this case.
              </DialogDescription>
            </DialogHeader>
            {solveWithNote}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/**
 * The case's actions as rows of "Put it right": decide, refund, payout hold,
 * proof and legal hold. Each dialog keeps its own reason, so text never crosses
 * actions.
 */
export function StaffCaseResolution({
  caseId,
  payment,
  refunded,
  personName,
  expertName,
  refundHref,
  decideOpen,
  onDecideOpenChange,
  onSolveWithNote,
}: Readonly<{
  caseId: string;
  payment?: Payment | null;
  refunded?: Refunded;
  personName?: string | null;
  expertName?: string | null;
  /** Where an admin issues a refund on the case's payment; absent when they cannot. */
  refundHref?: string;
  /** Set when the page's own button opens the decision. */
  decideOpen?: boolean;
  onDecideOpenChange?: (open: boolean) => void;
  /** Solving with a note and no decision; absent on a solved case. */
  onSolveWithNote?: () => void;
}>) {
  const query = useCaseResolution(caseId);
  const action = useCaseAction(caseId);
  const solveWithNote = onSolveWithNote && (
    <Button variant="link" className="h-10 px-0" onClick={onSolveWithNote}>
      Solve with a note only
    </Button>
  );
  const data = query.data;
  // Solving with a note needs no case resolution, so the header's button still works without it.
  if (!data?.canManage) {
    return (
      <Unmanageable
        loading={query.isPending}
        failed={query.isError}
        onRetry={() => void query.refetch()}
        decideOpen={decideOpen}
        onDecideOpenChange={onDecideOpenChange}
        solveWithNote={solveWithNote}
      />
    );
  }
  const busy = action.isPending;
  const run: Run = (payload, onDone) =>
    action.mutate(payload, {
      onSuccess: () => onDone?.(),
    });
  const person = personName ?? "the customer";
  const expert = expertName ?? "the expert";
  const thisPayment = payment
    ? `this ${inr(payment.amountPaise, payment.currency)} payment`
    : "this payment";
  return (
    <>
      <ActRow
        title="Decision"
        detail={decisionLine(data)}
        button={data.decisions.length > 0 ? "See" : "Decide"}
        buttonName={
          data.decisions.length > 0 ? "See the decision" : "Decide this case"
        }
        heading="Decide and solve"
        description={`${person} gets this in the app and by email. It can’t be edited after you send it.`}
        open={decideOpen}
        onOpenChange={onDecideOpenChange}
        wide
      >
        {(close) => (
          <>
            <Decisions data={data} />
            {data.caseKind === "PROBLEM" ? (
              <Blocked why="A problem record is resolved, not decided. Record decisions on its linked incidents." />
            ) : (
              <DecisionForm data={data} busy={busy} run={run} onDone={close} />
            )}
            {solveWithNote}
          </>
        )}
      </ActRow>
      {(refundHref || payment || data.recommendations.length > 0) && (
        <ActRow
          title="Refund"
          detail={refundLine(data, payment, refunded)}
          button="Refund"
          buttonName="Refund"
          heading={`Refund ${payment?.payerName ?? "the payer"}`}
          description={`${moneyNow(payment)}A refund goes back the way it was paid and can’t be undone. Recommending one sends nothing until it is reviewed.`}
          wide
        >
          {() => (
            <>
              <RefundPanel
                caseId={caseId}
                payerName={payment?.payerName}
                paymentId={payment?.id}
                paymentRail={payment?.rail}
                data={data}
                busy={busy}
                run={run}
              />
              {refundHref && (
                <p className="border-t border-border pt-4 text-[13px] text-muted-foreground">
                  Admins can also skip the review and{" "}
                  <Link
                    href={refundHref}
                    className="font-medium text-foreground underline underline-offset-4"
                  >
                    refund from the payment page
                  </Link>
                  .
                </p>
              )}
            </>
          )}
        </ActRow>
      )}
      {data.memberCharges.length > 0 && (
        <ActRow
          title="Extra charge"
          detail={memberChargeLine(data)}
          button="Open"
          buttonName="Open the member’s extra charge"
          heading="Extra charge past the sponsor’s limit"
          description="Waiving ends the charge: the member is not asked again, the sponsor is not billed, and money that still arrives is returned. If the sponsor’s invoice already has it, a credit note takes it off; an administrator is told when its GST is left there. The member is told. It can’t be undone."
        >
          {() => <MemberChargesPanel data={data} busy={busy} run={run} />}
        </ActRow>
      )}
      {(data.holds.length > 0 || (data.canManageHolds && payment)) && (
        <ActRow
          title={expertName ? `${expertName}’s pay` : "The expert’s pay"}
          detail={holdLine(data)}
          button={
            data.holds.some((h) => !h.releasedAt) ? "See hold" : "Hold it"
          }
          buttonName={
            data.holds.some((h) => !h.releasedAt)
              ? "See hold on the payout"
              : "Hold it: the payout"
          }
          heading={`Hold ${expert}’s pay`}
          description={`Unpaid earnings from ${thisPayment} stay out of ${expert}’s next payout until you release them. You can release the hold later.`}
        >
          {() => (
            <PayoutHoldPanel
              paymentId={payment?.id}
              data={data}
              busy={busy}
              run={run}
            />
          )}
        </ActRow>
      )}
      <ActRow
        title="Ask for proof"
        detail={proofLine(data)}
        button="Ask"
        buttonName="Ask for proof"
        heading="Ask for proof"
        description="Only the platform team sees the answer."
      >
        {() => (
          <EvidenceRequestsPanel
            caseId={caseId}
            data={data}
            busy={busy}
            run={run}
          />
        )}
      </ActRow>
      {data.isAdmin && (
        <ActRow
          title="Keep everything for a legal reason"
          detail={
            data.legalHoldAt ? (
              <>Kept since {when(data.legalHoldAt)}</>
            ) : (
              "Files go after 1 year, words after 3"
            )
          }
          button={data.legalHoldAt ? "Lift" : "Keep"}
          buttonName={
            data.legalHoldAt ? "Lift legal hold" : "Keep for a legal reason"
          }
          heading="Legal hold"
          description="While it is on, nothing on this case is deleted."
        >
          {() => (
            <LegalHoldToggle caseId={caseId} legalHoldAt={data.legalHoldAt} />
          )}
        </ActRow>
      )}
    </>
  );
}

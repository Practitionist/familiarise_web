"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  Facts,
  plural,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import { TextField } from "@/components/dashboard/form/fields";
import { DestructiveNotice } from "@/components/dashboard/TypedConfirm";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";

/** Razorpay's evidence lists, in its own field names (razorpay-disputes.ts). */
const CATEGORIES = [
  { key: "proof_of_service", label: "Proof the session was given" },
  { key: "customer_communication", label: "Messages with them" },
  { key: "refund_cancellation_policy", label: "Our refund policy" },
  { key: "term_and_conditions", label: "Our terms" },
  { key: "explanation_letter", label: "A letter that explains it" },
  { key: "others", label: "Anything else" },
] as const;
type CategoryKey = (typeof CATEGORIES)[number]["key"];
type Doc = { id: string; name: string };
type Docs = Record<CategoryKey, Doc[]>;

const EMPTY: Docs = {
  proof_of_service: [],
  customer_communication: [],
  refund_cancellation_policy: [],
  term_and_conditions: [],
  explanation_letter: [],
  others: [],
};
const SUMMARY_MAX = 1000;

const without = (list: Doc[], id: string) => list.filter((d) => d.id !== id);

function useCountdown(dueAt: string | null): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!dueAt) return null;
  const ms = new Date(dueAt).getTime() - now;
  if (ms <= 0) return "The deadline has passed.";
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  return `${plural(days, "day")} and ${plural(hours, "hour")} left.`;
}

async function readError(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error ?? fallback;
}

/**
 * Evidence for one dispute, in two steps: write it and add files, each uploaded
 * to Razorpay as it is picked, then read what goes and send it. Sending is
 * final and needs at least one file; a draft can be saved and changed.
 */
export function RazorpayEvidenceForm({
  disputeId,
  payer,
  amountPaise: disputedPaise,
  dueAt,
  queryKey,
  onClose,
}: Readonly<{
  disputeId: string;
  payer: string;
  /** The whole amount in dispute. */
  amountPaise: number;
  dueAt: string | null;
  queryKey: readonly unknown[];
  onClose: () => void;
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const countdown = useCountdown(dueAt);
  const [docs, setDocs] = useState<Docs>(EMPTY);
  const [otherType, setOtherType] = useState("");
  const [summary, setSummary] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [uploading, setUploading] = useState<CategoryKey | null>(null);
  // The last step: what goes to the bank, read once more before it is sent.
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const docCount = Object.values(docs).reduce((n, d) => n + d.length, 0);

  const upload = async (key: CategoryKey, file: File) => {
    setUploading(key);
    setFailure(null);
    try {
      const form = new FormData();
      form.append("disputeId", disputeId);
      form.append("file", file);
      const res = await fetch("/api/payments/disputes", {
        method: "POST",
        body: form,
      });
      if (!res.ok) throw new Error(await readError(res, "Upload failed"));
      const doc = (await res.json()) as { documentId: string; name: string };
      setDocs((d) => ({
        ...d,
        [key]: [...d[key], { id: doc.documentId, name: doc.name }],
      }));
    } catch (err) {
      setFailure(
        `That file wasn’t added. ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setUploading(null);
    }
  };

  const contest = useMutation({
    mutationFn: async (action: "draft" | "submit") => {
      const ids = (key: CategoryKey) => docs[key].map((d) => d.id);
      const evidence = {
        proof_of_service: ids("proof_of_service"),
        customer_communication: ids("customer_communication"),
        refund_cancellation_policy: ids("refund_cancellation_policy"),
        term_and_conditions: ids("term_and_conditions"),
        explanation_letter: ids("explanation_letter"),
        others:
          docs.others.length > 0
            ? [
                {
                  type: otherType.trim() || "other",
                  document_ids: ids("others"),
                },
              ]
            : [],
      };
      const res = await fetch("/api/payments/disputes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputeId,
          action,
          summary: summary.trim(),
          ...(amountPaise ? { amountPaise } : {}),
          evidence,
          reason: reason.trim(),
        }),
      });
      if (!res.ok) throw new Error(await readError(res, "Razorpay refused it"));
      const json = (await res.json()) as { localStampFailed?: boolean };
      return { action, localStampFailed: json.localStampFailed === true };
    },
    onSuccess: ({ action, localStampFailed }) => {
      toast({
        title:
          action === "submit" ? "Evidence sent to the bank" : "Draft saved",
        // Razorpay has it; only our copy lags. Sending again would be refused.
        description: localStampFailed
          ? "Razorpay has it, but this page couldn’t note it yet. Don’t send it again: engineering has been told."
          : undefined,
      });
      onClose();
    },
    onError: (err: Error, action) =>
      setFailure(
        `${action === "submit" ? "The evidence wasn’t sent." : "The draft wasn’t saved."} ${err.message}`,
      ),
    // A refusal can mean the dispute moved on, so it is read again either way.
    onSettled: () =>
      void queryClient.invalidateQueries({ queryKey: [...queryKey] }),
  });

  const removeDoc = (key: CategoryKey, id: string) =>
    setDocs((all) => ({ ...all, [key]: without(all[key], id) }));
  // Empty = contest the whole amount; anything else must be whole paise.
  const amountPaise = amount.trim() === "" ? null : rupeesToPaise(amount);
  const amountOk = amount.trim() === "" || (amountPaise ?? 0) > 0;
  const ready =
    summary.trim().length > 0 && reason.trim().length >= 5 && amountOk;

  const contested =
    amountPaise ?? (amount.trim() === "" ? disputedPaise : null);
  const busy = contest.isPending;
  const files = CATEGORIES.flatMap((cat) =>
    docs[cat.key].map((doc) => ({ ...doc, kind: cat.label })),
  );

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-1.5rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader className="text-left">
          <DialogTitle>
            {checking ? "Send this to the bank?" : "Evidence for the bank"}
          </DialogTitle>
          <DialogDescription>
            {payer}, {rupees(disputedPaise)}. The bank decides.
            {countdown && ` ${countdown}`}
          </DialogDescription>
        </DialogHeader>
        {checking ? (
          <div className="space-y-4">
            <DestructiveNotice>
              You can send it once. After that, nothing can be added, changed or
              taken back.
            </DestructiveNotice>
            <Facts
              items={[
                [
                  "Amount we contest",
                  contested === null ? "" : rupees(contested),
                ],
                [
                  "Files",
                  <ul key="files" className="space-y-1">
                    {files.map((file) => (
                      <li key={file.id} className="[overflow-wrap:anywhere]">
                        {file.name}
                        <span className="block text-xs text-muted-foreground">
                          {file.kind}
                        </span>
                      </li>
                    ))}
                  </ul>,
                ],
              ]}
            />
            <div className="space-y-1">
              <p className="text-sm font-medium">What happened</p>
              <p className="whitespace-pre-wrap text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {summary.trim()}
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="space-y-1.5">
              <Label htmlFor="rzp-summary">What happened</Label>
              <Textarea
                id="rzp-summary"
                value={summary}
                maxLength={SUMMARY_MAX}
                onChange={(e) => setSummary(e.target.value)}
                rows={4}
                aria-describedby="rzp-summary-count"
              />
              <p
                id="rzp-summary-count"
                className="text-[13px] text-muted-foreground"
              >
                The bank reads this. {summary.length} of {SUMMARY_MAX}{" "}
                characters.
              </p>
            </div>
            <TextField
              id="rzp-amount"
              label="How much we contest (₹)"
              inputMode="decimal"
              value={amount}
              onChange={setAmount}
              placeholder={paiseToRupees(disputedPaise)}
              hint="Leave it empty to contest all of it."
              problem={amountOk ? null : "Enter rupees, like 1500 or 1500.50."}
            />
            <fieldset className="space-y-3">
              <legend className="text-sm font-medium">Files</legend>
              <p className="text-[13px] text-muted-foreground">
                JPG, PNG or PDF, up to 4 MB each. At least one is needed to
                send.
              </p>
              <div className="divide-y divide-border rounded-lg border border-border">
                {CATEGORIES.map((cat) => (
                  <div key={cat.key} className="space-y-2 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label htmlFor={`rzp-${cat.key}`}>{cat.label}</Label>
                      <Input
                        id={`rzp-${cat.key}`}
                        type="file"
                        accept=".jpg,.jpeg,.png,.pdf"
                        className="min-h-10 w-full sm:w-64"
                        disabled={uploading !== null}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void upload(cat.key, file);
                          e.target.value = "";
                        }}
                      />
                    </div>
                    {cat.key === "others" && docs.others.length > 0 && (
                      <Input
                        aria-label="What the other files are"
                        placeholder="What these files are"
                        className="min-h-10"
                        value={otherType}
                        onChange={(e) => setOtherType(e.target.value)}
                      />
                    )}
                    {uploading === cat.key && (
                      <output className="block text-[13px] text-muted-foreground">
                        Adding the file…
                      </output>
                    )}
                    {docs[cat.key].map((d) => (
                      <div
                        key={d.id}
                        className="flex items-center justify-between gap-2 text-sm"
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {d.name}
                        </span>
                        <Button
                          variant="ghost"
                          onClick={() => removeDoc(cat.key, d.id)}
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </fieldset>
            <div className="space-y-1.5">
              <Label htmlFor="rzp-reason">Why, for the team</Label>
              <Textarea
                id="rzp-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                aria-describedby="rzp-reason-hint"
              />
              <p
                id="rzp-reason-hint"
                className="text-[13px] text-muted-foreground"
              >
                At least 5 characters. Kept in the activity log; the bank
                doesn’t see it.
              </p>
            </div>
          </div>
        )}
        {failure && (
          <p role="alert" className="text-sm text-rose-700">
            {failure}
          </p>
        )}
        <DialogFooter className="gap-2 sm:gap-0">
          {checking ? (
            <>
              <Button
                variant="outline"
                className="min-h-10"
                disabled={busy}
                onClick={() => setChecking(false)}
              >
                Go back
              </Button>
              <Button
                variant="destructive"
                className="min-h-10"
                disabled={busy}
                onClick={() => contest.mutate("submit")}
              >
                {busy ? "Sending…" : "Send to the bank"}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                className="min-h-10"
                disabled={!ready || busy}
                onClick={() => contest.mutate("draft")}
              >
                Save a draft
              </Button>
              <Button
                className="min-h-10"
                disabled={!ready || docCount === 0 || busy}
                onClick={() => {
                  setFailure(null);
                  setChecking(true);
                }}
              >
                Check and send
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

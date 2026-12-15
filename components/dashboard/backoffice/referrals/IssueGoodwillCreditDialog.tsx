"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { istDayEnd } from "@/lib/backoffice/list-date-range";

import {
  MIN_AUDIT_REASON_LENGTH,
  newIdempotencyKey,
  parseInrInputToPaise,
} from "./referral-shared";

type GoodwillSource = "COMPENSATION" | "MANUAL";

interface IssueCreditPayload {
  userId: string;
  amountPaise: number;
  source: GoodwillSource;
  expiresAt: string | null;
  reason: string;
  idempotencyKey: string;
}

/** The form as the payload the route takes, or the message that says what to fix. */
function issuePayload(form: {
  userId: string;
  amountINR: string;
  source: GoodwillSource;
  expiresAt: string;
  reason: string;
  idempotencyKey: string;
}): IssueCreditPayload | string {
  const userId = form.userId.trim();
  if (!userId) return "User ID or email is required.";
  const amountPaise = parseInrInputToPaise(form.amountINR);
  if (amountPaise === null) {
    return "Amount (₹) must be a positive number with up to 2 decimal places.";
  }
  const reason = form.reason.trim();
  if (reason.length < MIN_AUDIT_REASON_LENGTH) {
    return "Reason must be at least 5 characters.";
  }
  let expiresAt: string | null = null;
  if (form.expiresAt.trim()) {
    // The typed day is an India day, and the grant lasts until that day ends.
    const end = istDayEnd(form.expiresAt);
    if (!end || end <= new Date()) {
      return "Expiry date must be today or later.";
    }
    expiresAt = end.toISOString();
  }
  return {
    userId,
    amountPaise,
    source: form.source,
    expiresAt,
    reason,
    idempotencyKey: form.idempotencyKey,
  };
}

/** Admin only: grants one person a credit, replay-safe on its idempotency key. */
export function IssueGoodwillCreditDialog({
  open,
  onOpenChange,
}: Readonly<{
  open: boolean;
  onOpenChange: (v: boolean) => void;
}>) {
  const queryClient = useQueryClient();
  const [userId, setUserId] = useState("");
  const [amountINR, setAmountINR] = useState("");
  const [source, setSource] = useState<GoodwillSource>("COMPENSATION");
  const [expiresAt, setExpiresAt] = useState("");
  const [reason, setReason] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(() =>
    newIdempotencyKey(),
  );
  const [hasUncertainFailure, setHasUncertainFailure] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A changed form is a new request, unless the last one may still have landed.
  const rotateKeyIfCertain = () => {
    if (!hasUncertainFailure) {
      setIdempotencyKey(newIdempotencyKey());
    }
  };

  const reset = () => {
    setUserId("");
    setAmountINR("");
    setSource("COMPENSATION");
    setExpiresAt("");
    setReason("");
    setHasUncertainFailure(false);
    setIdempotencyKey(newIdempotencyKey());
    setError(null);
  };

  const issueMutation = useMutation({
    mutationFn: async (payload: IssueCreditPayload) => {
      let res: Response;
      try {
        res = await fetch("/api/admin/referrals/credits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } catch (networkErr) {
        setHasUncertainFailure(true);
        throw networkErr;
      }
      const json: { error?: string } = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status >= 500) {
          setHasUncertainFailure(true);
        } else {
          setHasUncertainFailure(false);
          setIdempotencyKey(newIdempotencyKey());
        }
        throw new Error(json.error ?? "Failed to issue credit");
      }
      setHasUncertainFailure(false);
      return json;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-referral-credits"] });
      reset();
      onOpenChange(false);
    },
    onError: (err: Error) => setError(err.message),
  });

  const handleSubmit = () => {
    setError(null);
    const payload = issuePayload({
      userId,
      amountINR,
      source,
      expiresAt,
      reason,
      idempotencyKey,
    });
    if (typeof payload === "string") {
      setError(payload);
      return;
    }
    issueMutation.mutate(payload);
  };

  return (
    <ResponsiveModal
      open={open}
      onOpenChange={(v) => {
        if (!v) reset();
        onOpenChange(v);
      }}
    >
      <ResponsiveModalContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Issue goodwill credit</ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="issue-user-id">User ID or email *</Label>
            <Input
              id="issue-user-id"
              value={userId}
              onChange={(e) => {
                setUserId(e.target.value);
                rotateKeyIfCertain();
              }}
              placeholder="user_123 or learner@example.com"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="issue-amount-inr">Amount (₹) *</Label>
              <Input
                id="issue-amount-inr"
                type="number"
                min={1}
                step="1"
                value={amountINR}
                onChange={(e) => {
                  setAmountINR(e.target.value);
                  rotateKeyIfCertain();
                }}
                placeholder="e.g. 500"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="issue-source">Credit source *</Label>
              <Select
                value={source}
                onValueChange={(val) => {
                  if (val === "COMPENSATION" || val === "MANUAL") {
                    setSource(val);
                    rotateKeyIfCertain();
                  }
                }}
              >
                <SelectTrigger id="issue-source">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="COMPENSATION">Compensation</SelectItem>
                  <SelectItem value="MANUAL">Manual</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="issue-expires-at">Expires on (optional)</Label>
            <Input
              id="issue-expires-at"
              type="date"
              value={expiresAt}
              onChange={(e) => {
                setExpiresAt(e.target.value);
                rotateKeyIfCertain();
              }}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="issue-reason">Reason *</Label>
            <Input
              id="issue-reason"
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                rotateKeyIfCertain();
              }}
              placeholder="Support case reference, goodwill credit for a missed session"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={issueMutation.isPending}>
            {issueMutation.isPending ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" /> Issuing…
              </>
            ) : (
              "Issue credit"
            )}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

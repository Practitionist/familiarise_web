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
  sendReferralAction,
  type FeeWaiverItem,
} from "./referral-shared";

const WAIVERS_ENDPOINT = "/api/admin/referrals/waivers";
const WAIVERS_QUERY_KEY = ["admin-fee-waivers"];
const REASON_TOO_SHORT = "Reason must be at least 5 characters.";

type GrantableReason = "REFERRED_EXPERT" | "REFERRING_EXPERT";

/** The grant as the route takes it; `consultantUserId` is the route's name for the expert. */
interface GrantWaiverPayload extends Record<string, unknown> {
  action: "GRANT";
  consultantUserId: string;
  waiverReason: GrantableReason;
  sessionsGranted: number;
  expiresAt?: string;
  reason: string;
}

/** The form as the payload the route takes, or the message that says what to fix. */
function grantPayload(form: {
  expert: string;
  waiverReason: GrantableReason;
  sessionsGranted: string;
  expiresAt: string;
  reason: string;
}): GrantWaiverPayload | string {
  const expert = form.expert.trim();
  if (!expert) return "Expert email, user ID or profile ID is required.";
  const sessions = Number.parseInt(form.sessionsGranted, 10);
  if (!Number.isInteger(sessions) || sessions < 1 || sessions > 50) {
    return "Sessions granted must be between 1 and 50.";
  }
  const reason = form.reason.trim();
  if (reason.length < MIN_AUDIT_REASON_LENGTH) return REASON_TOO_SHORT;
  let expiresAt: string | undefined;
  if (form.expiresAt.trim()) {
    // The typed day is an India day, and the grant lasts until that day ends.
    const end = istDayEnd(form.expiresAt);
    if (!end || end <= new Date()) {
      return "Expiry date must be today or later.";
    }
    expiresAt = end.toISOString();
  }
  return {
    action: "GRANT",
    consultantUserId: expert,
    waiverReason: form.waiverReason,
    sessionsGranted: sessions,
    expiresAt,
    reason,
  };
}

/** Admin only: grants an expert sessions with no platform fee. */
export function GrantFeeWaiverDialog({
  open,
  onOpenChange,
}: Readonly<{
  open: boolean;
  onOpenChange: (v: boolean) => void;
}>) {
  const queryClient = useQueryClient();
  const [expert, setExpert] = useState("");
  const [waiverReason, setWaiverReason] =
    useState<GrantableReason>("REFERRED_EXPERT");
  const [sessionsGranted, setSessionsGranted] = useState("3");
  const [expiresAt, setExpiresAt] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setExpert("");
    setWaiverReason("REFERRED_EXPERT");
    setSessionsGranted("3");
    setExpiresAt("");
    setReason("");
    setError(null);
  };

  const grantMutation = useMutation({
    mutationFn: (payload: GrantWaiverPayload) =>
      sendReferralAction(
        WAIVERS_ENDPOINT,
        "POST",
        payload,
        "Failed to grant fee waiver",
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: WAIVERS_QUERY_KEY });
      reset();
      onOpenChange(false);
    },
    onError: (err: Error) => setError(err.message),
  });

  const handleSubmit = () => {
    setError(null);
    const payload = grantPayload({
      expert,
      waiverReason,
      sessionsGranted,
      expiresAt,
      reason,
    });
    if (typeof payload === "string") {
      setError(payload);
      return;
    }
    grantMutation.mutate(payload);
  };

  return (
    <ResponsiveModal
      open={open}
      onOpenChange={(v) => {
        if (!v) reset();
        onOpenChange(v);
      }}
    >
      <ResponsiveModalContent className="sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Grant fee waiver</ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="waiver-expert">
              Expert email, user ID or profile ID *
            </Label>
            <Input
              id="waiver-expert"
              value={expert}
              onChange={(e) => setExpert(e.target.value)}
              placeholder="expert@example.com or user_123"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="waiver-sessions">Sessions granted *</Label>
              <Input
                id="waiver-sessions"
                type="number"
                min={1}
                max={50}
                value={sessionsGranted}
                onChange={(e) => setSessionsGranted(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="waiver-reason-kind">Kind *</Label>
              <Select
                value={waiverReason}
                onValueChange={(val) => {
                  if (val === "REFERRED_EXPERT" || val === "REFERRING_EXPERT") {
                    setWaiverReason(val);
                  }
                }}
              >
                <SelectTrigger id="waiver-reason-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="REFERRED_EXPERT">
                    Referred expert
                  </SelectItem>
                  <SelectItem value="REFERRING_EXPERT">
                    Referring expert
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="waiver-expires">Expires on (optional)</Label>
            <Input
              id="waiver-expires"
              type="date"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="waiver-audit-reason">Reason *</Label>
            <Input
              id="waiver-audit-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Fee waiver agreed at onboarding"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={grantMutation.isPending}>
            {grantMutation.isPending ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" /> Granting…
              </>
            ) : (
              "Grant waiver"
            )}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

/** Admin only: removes the sessions a waiver still holds, with a reason. */
export function RevokeFeeWaiverDialog({
  waiver,
  open,
  onOpenChange,
}: Readonly<{
  waiver: FeeWaiverItem;
  open: boolean;
  onOpenChange: (v: boolean) => void;
}>) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const revokeMutation = useMutation({
    mutationFn: (auditReason: string) =>
      sendReferralAction(
        WAIVERS_ENDPOINT,
        "POST",
        { action: "REVOKE", waiverId: waiver.id, reason: auditReason },
        "Failed to revoke fee waiver",
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: WAIVERS_QUERY_KEY });
      setReason("");
      setError(null);
      onOpenChange(false);
    },
    onError: (err: Error) => setError(err.message),
  });

  const handleConfirm = () => {
    setError(null);
    const trimmed = reason.trim();
    if (trimmed.length < MIN_AUDIT_REASON_LENGTH) {
      setError(REASON_TOO_SHORT);
      return;
    }
    revokeMutation.mutate(trimmed);
  };

  const expert = waiver.expertProfile;
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="sm:max-w-md">
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>Revoke fee waiver</ResponsiveModalTitle>
        </ResponsiveModalHeader>

        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            This removes the remaining{" "}
            <strong className="text-foreground">
              {waiver.sessionsRemaining} fee-free sessions
            </strong>{" "}
            from{" "}
            <strong className="text-foreground">
              {expert.user.email || expert.user.name || expert.userId}
            </strong>
            .
          </p>

          <div className="space-y-1.5">
            <Label htmlFor="revoke-waiver-reason">Reason *</Label>
            <Input
              id="revoke-waiver-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Referral disqualified"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <ResponsiveModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleConfirm}
            disabled={revokeMutation.isPending}
          >
            {revokeMutation.isPending ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" /> Revoking…
              </>
            ) : (
              "Revoke waiver"
            )}
          </Button>
        </ResponsiveModalFooter>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

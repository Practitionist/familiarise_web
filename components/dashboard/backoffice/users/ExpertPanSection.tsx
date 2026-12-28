"use client";

import { useState } from "react";

import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Lines } from "@/components/dashboard/backoffice/record-parts";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import type { User360Pan } from "@/lib/backoffice/user-360-schemas";
import type { Tone } from "@/lib/ui/tone";

const PAN_STATE: Record<User360Pan["state"], { label: string; tone: Tone }> = {
  VERIFIED: { label: "Verified", tone: "success" },
  PENDING: { label: "Pending verification", tone: "caution" },
  NOT_PROVIDED: { label: "Not provided", tone: "neutral" },
};

/** Verify or reject the PAN on file; a name mismatch needs the override ticked. */
function PanDoor({
  userId,
  decision,
  pan,
  onDone,
}: Readonly<{
  userId: string;
  decision: "VERIFY" | "REJECT";
  pan: User360Pan;
  onDone: () => void;
}>) {
  const [override, setOverride] = useState(false);
  const verify = decision === "VERIFY";
  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          {verify ? "Verify PAN" : "Reject PAN"}
        </Button>
      }
      title={verify ? "Verify this PAN?" : "Reject this PAN?"}
      description={
        verify
          ? "Payouts then withhold TDS at the with-PAN rate."
          : "Payouts then withhold TDS at the no-PAN rate."
      }
      confirmLabel={verify ? "Verify PAN" : "Reject PAN"}
      tone={verify ? "default" : "destructive"}
      requireReason={{}}
      onConfirm={async ({ reason }) => {
        await callOpsDoor(`/api/admin/users/${userId}/tax-info/verify-pan`, {
          decision,
          reason,
          // What this panel showed, so a change since it loaded is refused, never attested.
          reviewedPanLast4: pan.panLast4,
          reviewedPanHolderName: pan.panHolderName,
          reviewedPanVersion: pan.reviewVersion,
          ...(verify && override ? { overrideNameMismatch: true } : {}),
        });
        onDone();
      }}
    >
      {verify && !pan.namesMatch && (
        <div className="flex items-center gap-2">
          <Checkbox
            id={`pan-override-${decision}`}
            checked={override}
            onCheckedChange={(c) => setOverride(c === true)}
          />
          <Label htmlFor={`pan-override-${decision}`}>
            The names differ; verify anyway
          </Label>
        </div>
      )}
    </ConfirmDialog>
  );
}

/** Whether the verified payout account's holder matches the PAN's name; nothing without a verified account. */
function holderNameHint(pan: User360Pan): string | undefined {
  if (!pan.payoutHolderName) return undefined;
  const verdict = pan.namesMatch ? "Matches" : "Does not match";
  return `${verdict} the account name`;
}

/** The PAN on file with the name stated on it, beside the verified payout account's holder, with the decision for a viewer who may take it. */
export function ExpertPanSection({
  userId,
  pan,
  canDecide,
  onDone,
}: Readonly<{
  userId: string;
  pan: User360Pan;
  canDecide: boolean;
  onDone: () => void;
}>) {
  const hint = holderNameHint(pan);
  return (
    <Panel title="Tax">
      <Lines
        items={[
          [
            "PAN",
            <StatusBadge key="state" {...PAN_STATE[pan.state]} />,
            pan.panLast4 ? `Ending ${pan.panLast4}` : undefined,
          ],
          ["Name stated on PAN", pan.panHolderName ?? "Not stated"],
          [
            "Payout account holder",
            pan.payoutHolderName ?? "No verified account",
            hint,
          ],
        ]}
      />
      {canDecide && pan.state !== "NOT_PROVIDED" && (
        <div className="flex justify-end border-t border-border px-4 py-3 sm:px-5">
          <PanDoor
            key={pan.state}
            userId={userId}
            decision={pan.state === "VERIFIED" ? "REJECT" : "VERIFY"}
            pan={pan}
            onDone={onDone}
          />
        </div>
      )}
    </Panel>
  );
}

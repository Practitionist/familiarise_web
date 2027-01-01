"use client";

import { useState } from "react";
import { z } from "zod";

import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { IdentityFact } from "@/lib/compliance/privacy-link";
import { OperatorTime } from "@/lib/time/operator-time";

import { postDoor } from "./post-door";
import {
  Check,
  FactChecks,
  type addressCheckSchema,
} from "./PrivacyRequestPanel";

export const addressMovesSchema = z.array(
  z.object({
    id: z.string(),
    at: z.string(),
    kind: z.enum(["away", "onward", "back"]),
  }),
);
type AddressMoves = z.infer<typeof addressMovesSchema>;
const MOVED: Record<AddressMoves[number]["kind"], string> = {
  away: "Moved off the company address",
  onward: "Moved on to another personal address",
  back: "Moved back to the company address",
};

/** What the admin checked before the code went out; the move sends it again. */
interface Checked {
  email: string;
  facts: IdentityFact[];
  videoCallMade: boolean;
}
const NOTHING_CHECKED: Checked = { email: "", facts: [], videoCallMade: false };

function SendCode({
  url,
  name,
  ownFacts,
  onSent,
}: Readonly<{
  url: string;
  name: string;
  ownFacts: IdentityFact[];
  onSent: (c: Checked) => void;
}>) {
  const [checked, setChecked] = useState(NOTHING_CHECKED);
  const { email, facts, videoCallMade } = checked;

  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          Send a code
        </Button>
      }
      title={`Send a code to ${name}'s new address?`}
      description="Stay on the call: they read the code to you. It works for 30 minutes and replaces an earlier one."
      confirmLabel="Send the code"
      wide
      canConfirm={email.trim().length > 0 && facts.length >= 2 && videoCallMade}
      requireReason={{ label: "Why, without personal details" }}
      onOpenChange={() => setChecked(NOTHING_CHECKED)}
      onConfirm={async ({ reason }) => {
        const sent = { ...checked, email: email.trim() };
        await postDoor(`${url}/code`, { ...sent, reason });
        onSent(sent);
      }}
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="move-email">New email</Label>
          <Input
            id="move-email"
            type="email"
            maxLength={320}
            value={email}
            onChange={(e) =>
              setChecked((held) => ({ ...held, email: e.target.value }))
            }
          />
        </div>
        <div className="space-y-3">
          <FactChecks
            idPrefix="move-fact"
            own={ownFacts}
            facts={facts}
            onChange={(next) =>
              setChecked((held) => ({ ...held, facts: next }))
            }
          />
          <Check
            id="move-video"
            label="I am speaking to them in a video call"
            checked={videoCallMade}
            onChange={(on) =>
              setChecked((held) => ({ ...held, videoCallMade: on }))
            }
          />
        </div>
      </div>
    </ConfirmDialog>
  );
}

function MoveAccount({
  url,
  name,
  sent,
  onMoved,
}: Readonly<{
  url: string;
  name: string;
  sent: Checked;
  onMoved: () => Promise<void>;
}>) {
  const [code, setCode] = useState("");
  return (
    <ConfirmDialog
      trigger={<Button className="min-h-10">Enter the code</Button>}
      title={`Move ${name}'s account to ${sent.email}?`}
      description="They are signed out everywhere, and their password, passkeys and connected sign-ins are removed. They choose a new password with the new address. The old address is told, without the new one."
      confirmLabel="Move the account"
      tone="destructive"
      canConfirm={/^\d{6}$/.test(code.trim())}
      requireReason={{ label: "Why, without personal details" }}
      onOpenChange={() => setCode("")}
      onConfirm={async ({ reason }) => {
        await postDoor(`${url}/move`, { ...sent, code: code.trim(), reason });
        await onMoved();
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="move-code">Code</Label>
        <Input
          id="move-code"
          inputMode="numeric"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
      </div>
    </ConfirmDialog>
  );
}

/** Moves somebody who left an organisation off its address, on or back, and lists the moves made. */
export function CompanyAddressPanel({
  userId,
  name,
  moves,
  check,
  canMove,
  onMoved,
}: Readonly<{
  userId: string;
  name: string;
  moves: AddressMoves;
  check: z.infer<typeof addressCheckSchema>;
  canMove: boolean;
  onMoved: () => Promise<void>;
}>) {
  const [sent, setSent] = useState<Checked | null>(null);
  const url = `/api/admin/users/${encodeURIComponent(userId)}/company-address`;
  const movable = canMove && (check.onCompanyAddress || moves.length > 0);
  const nothingToAsk = check.ownFacts.length < 2;
  if (!movable && moves.length === 0) return null;

  return (
    <ListPanel
      title="Company address"
      loading={false}
      failed={false}
      onRetry={() => undefined}
      isEmpty={false}
      empty={null}
    >
      {movable && (
        <ListRow
          title="Move the account to another address"
          detail={
            nothingToAsk
              ? "Not possible: they have no booking, payment or sale without an organisation, so there is nothing of their own to carry over. They start a new account."
              : sent
                ? `We sent a code to ${sent.email}.`
                : "For somebody who left the organisation. An account moved to the wrong person can go to another address, or back, here."
          }
          actions={
            !nothingToAsk && (
              <>
                <SendCode
                  url={url}
                  name={name}
                  ownFacts={check.ownFacts}
                  onSent={setSent}
                />
                {sent && (
                  <MoveAccount
                    url={url}
                    name={name}
                    sent={sent}
                    onMoved={async () => {
                      setSent(null);
                      await onMoved();
                    }}
                  />
                )}
              </>
            )
          }
        />
      )}
      {moves.map((move) => (
        <ListRow
          key={move.id}
          title={MOVED[move.kind]}
          detail={<OperatorTime value={move.at} />}
        />
      ))}
    </ListPanel>
  );
}

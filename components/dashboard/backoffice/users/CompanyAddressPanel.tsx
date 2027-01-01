"use client";

import { useState, type ReactNode } from "react";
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
  canNameFacts,
  Check,
  FactChecks,
  type UsableFacts,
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

/** A move that waits, because the account already moved once. */
export const addressMoveRequestSchema = z.object({
  state: z.enum(["waiting", "ready", "unsent", "unreachable"]),
  to: z.string(),
  readyAt: z.string().optional(),
  lapsesAt: z.string(),
});
type MoveRequest = z.infer<typeof addressMoveRequestSchema>;

function RequestRow({ request }: Readonly<{ request: MoveRequest }>) {
  const { state, to, readyAt, lapsesAt } = request;
  const detail: Record<MoveRequest["state"], ReactNode> = {
    waiting: (
      <>
        We told the current address. The move can happen from{" "}
        <OperatorTime value={readyAt ?? lapsesAt} />. Until then whoever holds
        that address keeps the account.
      </>
    ),
    ready: (
      <>
        The 7 days are over. Send the code before{" "}
        <OperatorTime value={lapsesAt} />.
      </>
    ),
    unsent:
      "Our mail to the current address has not left us. Ask for the move again to send it once more; the 7 days start when it is sent.",
    unreachable:
      "Our mail to the current address came back, so its holder can't know about the move. It can't go through here. Take it to the owner.",
  };
  return (
    <ListRow title={`A move to ${to} was asked for`} detail={detail[state]} />
  );
}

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
  usable,
  asks,
  openFor,
  onSent,
}: Readonly<{
  url: string;
  name: string;
  usable: UsableFacts;
  /** The account already moved once, so this only asks for the move. */
  asks: boolean;
  /** The masked address of an open request. */
  openFor: string | null;
  /** Null when no code went out, because the move has to wait first. */
  onSent: (c: Checked | null) => Promise<void>;
}>) {
  const [checked, setChecked] = useState(NOTHING_CHECKED);
  const [replace, setReplace] = useState(false);
  const { email, facts, videoCallMade } = checked;

  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          {asks ? "Ask for another move" : "Send a code"}
        </Button>
      }
      title={
        asks
          ? `Ask to move ${name}'s account again?`
          : `Send a code to ${name}'s new address?`
      }
      description={
        asks
          ? "We tell the current address now, and its holder can stop the move for 7 days. After that you send the code. If they stop it, no further move is possible here. Nothing locks the account meanwhile without cancelling its bookings."
          : "Stay on the call: they read the code to you. It works for 30 minutes and replaces an earlier one."
      }
      confirmLabel={asks ? "Ask for the move" : "Send the code"}
      wide
      canConfirm={email.trim().length > 0 && facts.length >= 2 && videoCallMade}
      requireReason={{ label: "Why, without personal details" }}
      onOpenChange={() => {
        setChecked(NOTHING_CHECKED);
        setReplace(false);
      }}
      onConfirm={async ({ reason }) => {
        const sent = { ...checked, email: email.trim() };
        const { waitsUntil } = await postDoor(`${url}/code`, {
          ...sent,
          reason,
          ...(replace ? { replaceRequest: true } : {}),
        });
        await onSent(waitsUntil ? null : sent);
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
          {openFor && (
            <Check
              id="move-replace"
              label={`This is another address: replace the open request to ${openFor}. The 7 days start again.`}
              checked={replace}
              onChange={setReplace}
            />
          )}
        </div>
        <div className="space-y-3">
          <FactChecks
            idPrefix="move-fact"
            usable={usable}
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
  request,
  canMove,
  onChanged,
}: Readonly<{
  userId: string;
  name: string;
  moves: AddressMoves;
  check: z.infer<typeof addressCheckSchema>;
  request: MoveRequest | null;
  canMove: boolean;
  onChanged: () => Promise<void>;
}>) {
  const [sent, setSent] = useState<Checked | null>(null);
  const url = `/api/admin/users/${encodeURIComponent(userId)}/company-address`;
  const movable =
    canMove &&
    !check.moveObjectedAt &&
    request?.state !== "unreachable" &&
    (check.onCompanyAddress || moves.length > 0);
  const movedBefore = moves[0]?.kind === "away" || moves[0]?.kind === "onward";
  const nothingToAsk = !canNameFacts(check.facts);
  if (!movable && moves.length === 0 && !check.moveObjectedAt && !request)
    return null;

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
                  usable={check.facts}
                  asks={movedBefore && request?.state !== "ready"}
                  openFor={request?.to ?? null}
                  onSent={async (checked) => {
                    setSent(checked);
                    await onChanged();
                  }}
                />
                {sent && (
                  <MoveAccount
                    url={url}
                    name={name}
                    sent={sent}
                    onMoved={async () => {
                      setSent(null);
                      await onChanged();
                    }}
                  />
                )}
              </>
            )
          }
        />
      )}
      {check.moveObjectedAt && (
        <ListRow
          title="A move was stopped from the account's mailbox"
          detail={
            <>
              On <OperatorTime value={check.moveObjectedAt} />. Two people claim
              this account, so no further move goes through here. Take it to the
              owner.
            </>
          }
        />
      )}
      {request && <RequestRow request={request} />}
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

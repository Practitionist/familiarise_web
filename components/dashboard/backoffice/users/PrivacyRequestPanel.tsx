"use client";

import { useState } from "react";
import { z } from "zod";

import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

import {
  IDENTITY_FACTS,
  OWN_FACTS,
  type IdentityFact,
} from "@/lib/compliance/privacy-link";

import { postDoor } from "./post-door";

const FACT_KINDS = Object.keys(IDENTITY_FACTS) as IdentityFact[];

/** Whether the account is on a company's address, and the facts that count for it. */
export const addressCheckSchema = z.object({
  onCompanyAddress: z.boolean(),
  facts: z.object({
    ownOnly: z.boolean(),
    kinds: z.array(z.enum(FACT_KINDS)),
  }),
  moveObjectedAt: z.string().nullable(),
});
type AddressCheck = z.infer<typeof addressCheckSchema>;
export type UsableFacts = AddressCheck["facts"];

/** Mirrors `canNameFacts`: below this, facts can't show who is asking. */
export const canNameFacts = ({ kinds }: UsableFacts) => kinds.length >= 2;

const WHY = { label: "Why, without personal details" };

export function Check({
  id,
  label,
  checked,
  onChange,
}: Readonly<{
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}>) {
  return (
    <div className="flex items-start gap-3">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
      />
      <Label htmlFor={id} className="leading-5">
        {label}
      </Label>
    </div>
  );
}

/** The facts an admin ticks: only those the account holds and that count for it. */
export function FactChecks({
  idPrefix,
  usable,
  facts,
  onChange,
}: Readonly<{
  idPrefix: string;
  usable: UsableFacts;
  facts: IdentityFact[];
  onChange: (facts: IdentityFact[]) => void;
}>) {
  const { ownOnly, kinds } = usable;
  return (
    <>
      <p className="text-sm">
        Which facts did they get right? At least two. We record only the kind,
        so don&apos;t write what they said.
      </p>
      {ownOnly && (
        <p className="text-sm">
          Ask only about bookings, payments, sales and payouts without an
          organisation. Their company can&apos;t look these up, but its mailbox
          may still hold our receipts. So check the answers against the experts
          or sessions they name.
        </p>
      )}
      {kinds.map((kind) => (
        <Check
          key={kind}
          id={`${idPrefix}-${kind}`}
          label={(ownOnly ? OWN_FACTS : IDENTITY_FACTS)[kind]}
          checked={facts.includes(kind)}
          onChange={(on) =>
            onChange(on ? [...facts, kind] : facts.filter((k) => k !== kind))
          }
        />
      ))}
    </>
  );
}

const CALL_REASON_MIN = 20;

function OpenErasure({
  url,
  name,
  usable,
  onDone,
}: Readonly<{
  url: string;
  name: string;
  usable: UsableFacts;
  onDone: () => Promise<void>;
}>) {
  const [identity, setIdentity] = useState("EMAIL_CODE");
  const [code, setCode] = useState("");
  const [facts, setFacts] = useState<IdentityFact[]>([]);
  const [call, setCall] = useState(false);
  const byCode = identity === "EMAIL_CODE";
  const byCall = identity === "CALL_ONLY";
  const withFacts = canNameFacts(usable);
  const without = usable.ownOnly ? " without an organisation" : "";
  const canConfirm = byCode
    ? /^\d{6}$/.test(code.trim())
    : call && (byCall || facts.length >= 2);

  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          Open a request
        </Button>
      }
      title={`Open an erasure request for ${name}?`}
      description="It can be processed after 7 days. We email their address now, so the account's owner can stop it."
      confirmLabel="Open the request"
      wide
      canConfirm={canConfirm}
      requireReason={
        byCall
          ? {
              label: "Why you believe it is them, without personal details",
              minLength: CALL_REASON_MIN,
            }
          : WHY
      }
      onOpenChange={() => {
        setIdentity("EMAIL_CODE");
        setCode("");
        setFacts([]);
        setCall(false);
      }}
      onConfirm={async ({ reason }) => {
        await postDoor(`${url}/erasure-request`, {
          identity,
          reason,
          ...(byCode ? { code: code.trim() } : { videoCallMade: call }),
          ...(byCode || byCall ? {} : { facts }),
        });
        await onDone();
      }}
    >
      <div className="space-y-4">
        <RadioGroup
          value={identity}
          onValueChange={setIdentity}
          aria-label="How you know it is them"
        >
          <p className="text-sm font-medium">How do you know it is them?</p>
          <div className="flex items-center gap-3">
            <RadioGroupItem id="identity-code" value="EMAIL_CODE" />
            <Label htmlFor="identity-code">
              They read back the code from their email
            </Label>
          </div>
          <div className="flex items-center gap-3">
            <RadioGroupItem
              id="identity-call"
              value="FACTS_AND_CALL"
              disabled={!withFacts}
            />
            <Label htmlFor="identity-call">
              {withFacts
                ? "They lost that mailbox"
                : `They lost that mailbox, and name two facts: not possible, the account has no booking, payment or sale${without}`}
            </Label>
          </div>
          <div className="flex items-center gap-3">
            <RadioGroupItem
              id="identity-call-only"
              value="CALL_ONLY"
              disabled={withFacts}
            />
            <Label htmlFor="identity-call-only">
              {withFacts
                ? "A video call alone: not possible, the account has bookings or payments they could name"
                : "They lost that mailbox, and there is nothing they could name. A colleague has to agree too"}
            </Label>
          </div>
        </RadioGroup>
        {byCode ? (
          <div className="space-y-2">
            <Label htmlFor="identity-code-value">Code</Label>
            <Input
              id="identity-code-value"
              inputMode="numeric"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
        ) : (
          <div className="space-y-3">
            {!byCall && (
              <FactChecks
                idPrefix="fact"
                usable={usable}
                facts={facts}
                onChange={setFacts}
              />
            )}
            <Check
              id="identity-video"
              label="I spoke to them in a video call"
              checked={call}
              onChange={setCall}
            />
          </div>
        )}
      </div>
    </ConfirmDialog>
  );
}

/** What an admin can do about the data of a person who cannot sign in. */
export function PrivacyRequestPanel({
  userId,
  name,
  check,
  onDone,
}: Readonly<{
  userId: string;
  name: string;
  check: AddressCheck;
  onDone: () => Promise<void>;
}>) {
  const url = `/api/admin/users/${encodeURIComponent(userId)}/privacy`;
  const [sent, setSent] = useState<string | null>(null);
  const mail = (path: string, done: string) =>
    async function send({ reason }: { reason?: string }) {
      await postDoor(`${url}/${path}`, { reason });
      setSent(done);
    };

  return (
    <ListPanel
      title="Privacy requests when they can’t sign in"
      loading={false}
      failed={false}
      onRetry={() => undefined}
      isEmpty={false}
      empty={null}
    >
      <ListRow
        title="Code to delete the account"
        detail="Emails a 6-digit code to the account’s address. Ask them to read it to you, then open the request below."
        actions={
          <ConfirmDialog
            trigger={
              <Button variant="outline" className="min-h-10">
                Send a code
              </Button>
            }
            title="Send a code to their email?"
            description="It works for 30 minutes and replaces an earlier one."
            confirmLabel="Send the code"
            requireReason={WHY}
            onConfirm={mail("identity-code", "We sent the code.")}
          />
        }
      />
      <ListRow
        title="Erase their account"
        detail="Opens a request for them. You process it on the Compliance page after 7 days."
        actions={
          <OpenErasure
            url={url}
            name={name}
            usable={check.facts}
            onDone={onDone}
          />
        }
      />
      <ListRow
        title="A copy of their data"
        detail="Emails a link to the account’s own address, and never to another one."
        actions={
          <ConfirmDialog
            trigger={
              <Button variant="outline" className="min-h-10">
                Send the link
              </Button>
            }
            title="Send them a link to their data?"
            description="It works once, for 72 hours. If they lost that mailbox, no copy can be sent."
            confirmLabel="Send the link"
            requireReason={WHY}
            onConfirm={mail("export-link", "We sent the link.")}
          />
        }
      />
      {sent && (
        <li role="status" className="px-4 py-3 text-sm sm:px-5">
          {sent}
        </li>
      )}
    </ListPanel>
  );
}

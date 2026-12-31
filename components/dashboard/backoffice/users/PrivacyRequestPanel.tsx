"use client";

import { useState } from "react";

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
  type IdentityFact,
} from "@/lib/compliance/privacy-link";

import { postDoor } from "./post-door";

export const FACTS = Object.entries(IDENTITY_FACTS) as [IdentityFact, string][];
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

function OpenErasure({ url, name }: Readonly<{ url: string; name: string }>) {
  const [identity, setIdentity] = useState("EMAIL_CODE");
  const [code, setCode] = useState("");
  const [facts, setFacts] = useState<IdentityFact[]>([]);
  const [call, setCall] = useState(false);
  const byCode = identity === "EMAIL_CODE";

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
      canConfirm={
        byCode ? /^\d{6}$/.test(code.trim()) : facts.length >= 2 && call
      }
      requireReason={WHY}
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
          ...(byCode ? { code: code.trim() } : { facts, videoCallMade: call }),
        });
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
            <RadioGroupItem id="identity-call" value="FACTS_AND_CALL" />
            <Label htmlFor="identity-call">They lost that mailbox</Label>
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
            <p className="text-sm">
              Which facts did they get right? At least two. We record only the
              kind, so don&apos;t write what they said.
            </p>
            {FACTS.map(([kind, label]) => (
              <Check
                key={kind}
                id={`fact-${kind}`}
                label={label}
                checked={facts.includes(kind)}
                onChange={(on) =>
                  setFacts((held) =>
                    on ? [...held, kind] : held.filter((k) => k !== kind),
                  )
                }
              />
            ))}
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
}: Readonly<{ userId: string; name: string }>) {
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
        actions={<OpenErasure url={url} name={name} />}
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

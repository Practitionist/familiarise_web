"use client";

import { useState } from "react";
import { z } from "zod";

import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { KeyValueList } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { OperatorTime } from "@/lib/time/operator-time";

import { postDoor } from "./post-door";

export const companySignInSchema = z.object({
  identities: z.array(
    z.object({
      providerId: z.string(),
      organizationName: z.string(),
      linkedAt: z.string(),
    }),
  ),
  lastSignInAt: z.string().nullable(),
  bookings: z.number(),
  payments: z.number(),
});
type CompanySignIn = z.infer<typeof companySignInSchema>;

interface PanelProps {
  userId: string;
  name: string;
  company: CompanySignIn;
  onDone: () => Promise<void>;
}

/** Removes one company sign-in, for the same person coming back with a new identity. */
function RemoveCompanySignIn({
  userId,
  name,
  company,
  identity,
  onDone,
}: Readonly<PanelProps & { identity: CompanySignIn["identities"][number] }>) {
  const [caseReference, setCaseReference] = useState("");
  const [answer, setAnswer] = useState("");

  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          Remove company sign-in
        </Button>
      }
      title={`Remove ${identity.organizationName}'s sign-in from ${name}?`}
      description="For a person the company deleted and made again, whose sign-in is now refused. They are signed out everywhere and told by email. Their next company sign-in connects by itself."
      confirmLabel="Remove sign-in"
      tone="destructive"
      wide
      canConfirm={answer === "yes" && caseReference.trim().length > 0}
      requireReason={{ label: "How you checked it is the same person" }}
      onOpenChange={() => {
        setCaseReference("");
        setAnswer("");
      }}
      onConfirm={async ({ reason }) => {
        await postDoor(
          `/api/admin/users/${encodeURIComponent(userId)}/sso-identity/unlink`,
          {
            providerId: identity.providerId,
            caseReference: caseReference.trim(),
            samePerson: answer === "yes",
            reason,
          },
        );
        await onDone();
      }}
    >
      <div className="space-y-4">
        <KeyValueList
          items={[
            { label: "Name on the account", value: name },
            {
              label: "Last sign-in",
              value: company.lastSignInAt ? (
                <OperatorTime value={company.lastSignInAt} />
              ) : (
                "None in the last 180 days"
              ),
            },
            { label: "Bookings", value: company.bookings },
            { label: "Payments", value: company.payments },
          ]}
        />
        <div className="space-y-2">
          <Label htmlFor="unlink-case">Support case the owner opened</Label>
          <Input
            id="unlink-case"
            value={caseReference}
            maxLength={20}
            onChange={(e) => setCaseReference(e.target.value)}
          />
        </div>
        <RadioGroup
          value={answer}
          onValueChange={setAnswer}
          aria-label="Is it the same person?"
        >
          <p className="text-sm font-medium">Is it the same person?</p>
          <div className="flex items-center gap-3">
            <RadioGroupItem id="same-person-yes" value="yes" />
            <Label htmlFor="same-person-yes">Yes, I checked</Label>
          </div>
          <div className="flex items-center gap-3">
            <RadioGroupItem id="same-person-no" value="no" />
            <Label htmlFor="same-person-no">No, or I can&apos;t tell</Label>
          </div>
        </RadioGroup>
        {answer === "no" && (
          <p role="alert" className="text-sm">
            Then this can&apos;t be done: somebody else must not get into this
            account. Its owner first changes their email or deletes the account.
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}

/** The company sign-ins on an account, each with the way to remove it. */
export function CompanySignInPanel(props: Readonly<PanelProps>) {
  const { can } = useBackofficeCapability();
  return (
    <ListPanel
      title="Company sign-in"
      loading={false}
      failed={false}
      onRetry={() => undefined}
      isEmpty={false}
      empty={null}
    >
      {props.company.identities.map((identity) => (
        <ListRow
          key={identity.providerId}
          title={identity.organizationName}
          detail={
            <>
              Connected <OperatorTime value={identity.linkedAt} />
            </>
          }
          actions={
            can("users.unlinkSso") && (
              <RemoveCompanySignIn {...props} identity={identity} />
            )
          }
        />
      ))}
    </ListPanel>
  );
}

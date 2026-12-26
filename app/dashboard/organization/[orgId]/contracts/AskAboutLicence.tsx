"use client";

/** In place of a licence's fee fields: only Familiarise sets one up or changes it. */
import { useState } from "react";

import { AskUsDialog } from "@/components/dashboard/shared/support/AskUsDialog";
import { Button } from "@/components/ui/button";
import { useOrgRole } from "../useOrgRole";

export function AskAboutLicenceDialog({
  orgId,
  onClose,
}: Readonly<{ orgId: string; onClose: () => void }>) {
  const { can, orgName } = useOrgRole(orgId);
  return (
    <AskUsDialog
      title="Ask us about a licence"
      description="We agree the fee with you and set it up."
      subject={`${orgName} is asking about a licence`}
      about={
        can("supportCases.billing.manage") ? { organizationId: orgId } : null
      }
      fields={[
        {
          key: "need",
          label: "What do you need?",
          placeholder: "For example, a yearly licence for about 200 people",
        },
      ]}
      onClose={onClose}
    />
  );
}

export function AskAboutLicenceButton({ orgId }: Readonly<{ orgId: string }>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-10"
        onClick={() => setOpen(true)}
      >
        Ask us
      </Button>
      {open && (
        <AskAboutLicenceDialog orgId={orgId} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

export function AskAboutLicence({
  orgId,
  text,
}: Readonly<{ orgId: string; text: string }>) {
  return (
    <div className="space-y-3">
      <p className="text-sm">{text}</p>
      <AskAboutLicenceButton orgId={orgId} />
    </div>
  );
}

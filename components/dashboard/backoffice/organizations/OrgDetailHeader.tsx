"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { StaffSupportComposeDialog } from "@/components/dashboard/backoffice/support/StaffSupportComposeDialog";
import { More } from "@/components/dashboard/form/parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import { formatPerson } from "@/lib/backoffice/person";
import { orgStatus } from "@/lib/labels/backoffice-labels";

import { orgAuditHref } from "./org-detail-links";
import { orgFundingLabel } from "./organization-columns";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

const LINK =
  "font-medium text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The owner, linked to their account for a viewer who may open it. */
function OwnerLine({ owner }: Readonly<{ owner: OrgDetail["owner"] }>) {
  const { basePath, can } = useBackofficeCapability();
  if (!owner) return <span>No owner</span>;
  const name = formatPerson(owner).primary;
  if (!can("users.read")) return <span>Owner: {name}</span>;
  return (
    <span>
      Owner:{" "}
      <Link
        href={`${basePath}/users/${encodeURIComponent(owner.id)}`}
        className={LINK}
      >
        {name}
      </Link>
    </span>
  );
}

/** Lifts the wallet freeze through its audited route; shown only while the wallet is frozen. */
function UnfreezeWallet({
  billingAccountId,
}: Readonly<{ billingAccountId: string }>) {
  const { basePath } = useBackofficeCapability();
  const router = useRouter();
  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          Unfreeze wallet
        </Button>
      }
      title="Unfreeze this wallet?"
      description={
        <>
          Unfreeze only after the balance mismatch is fixed.{" "}
          <Link href={`${basePath}/system-jobs`} className={LINK}>
            Check System health
          </Link>
        </>
      }
      confirmLabel="Unfreeze"
      requireReason={{ label: "What was fixed" }}
      onConfirm={async ({ reason }) => {
        await callOpsDoor(
          `/api/admin/billing-accounts/${billingAccountId}/unfreeze`,
          { reason },
        );
        router.refresh();
      }}
    />
  );
}

/**
 * Which organisation this is: how it pays, its status, its GSTIN and its
 * owner. Writing to the owner is the button; the wallet can be unfrozen while
 * it is frozen; what we did there sits in the menu.
 */
export function OrgDetailHeader({ org }: Readonly<{ org: OrgDetail }>) {
  const { basePath, can } = useBackofficeCapability();
  const [caseOpen, setCaseOpen] = useState(false);
  const { owner, billingAccount } = org;
  const gstin = org.taxInfo?.gstin;
  const canOpenCase = owner !== null && can("tickets.manage");

  return (
    <>
      <PageHeader
        title={org.name}
        breadcrumbs={recordCrumbs("organization", basePath, org.name)}
        meta={
          <>
            <span>Funding: {orgFundingLabel(billingAccount)}</span>
            <StatusBadge {...orgStatus(org.status)} />
            {org.walletFrozen && (
              <StatusBadge label="Wallet frozen" tone="critical" />
            )}
            {gstin && (
              <span className="inline-flex items-center gap-1.5">
                GSTIN <CopyId value={gstin} label="GSTIN" />
              </span>
            )}
            <OwnerLine owner={owner} />
          </>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {can("opsLog.read") && (
              <More
                items={[
                  {
                    label: "Everything we did here",
                    href: orgAuditHref(basePath, org.id),
                  },
                ]}
              />
            )}
            {billingAccount && org.walletFrozen && (
              <UnfreezeWallet billingAccountId={billingAccount.id} />
            )}
            {canOpenCase && (
              <Button
                className="min-h-10 flex-1"
                onClick={() => setCaseOpen(true)}
              >
                Write to the owner
              </Button>
            )}
          </div>
        }
      />
      {caseOpen && owner && (
        <StaffSupportComposeDialog
          open
          onOpenChange={setCaseOpen}
          initial={{ user: owner, title: "" }}
        />
      )}
    </>
  );
}

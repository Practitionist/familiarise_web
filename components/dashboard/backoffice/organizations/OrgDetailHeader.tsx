"use client";

import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { StaffSupportComposeDialog } from "@/components/dashboard/backoffice/support/StaffSupportComposeDialog";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
        <Button size="sm" variant="outline">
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
 * owner. "Open case" writes to the owner; the wallet can be unfrozen while it
 * is frozen; the audit log sits in the overflow menu.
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
            <StatusBadge {...orgStatus(org.status)} size="sm" />
            {org.walletFrozen && (
              <StatusBadge label="Wallet frozen" tone="critical" size="sm" />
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
          <>
            {canOpenCase && (
              <Button size="sm" onClick={() => setCaseOpen(true)}>
                Open case
              </Button>
            )}
            {billingAccount && org.walletFrozen && (
              <UnfreezeWallet billingAccountId={billingAccount.id} />
            )}
            {can("opsLog.read") && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="outline" aria-label="More actions">
                    <MoreHorizontal className="h-4 w-4" aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem asChild>
                    <Link href={orgAuditHref(basePath, org.id)}>Audit log</Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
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

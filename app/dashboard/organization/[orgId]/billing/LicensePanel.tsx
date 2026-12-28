"use client";

/** Billing › Licence: the fee and dates recorded on the licence contract in force. */
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Panel, PanelLink } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { longDay, rupees } from "@/lib/dashboard/org-commerce/days";
import { useParams } from "next/navigation";
import {
  AskAboutLicence,
  AskAboutLicenceButton,
} from "../contracts/AskAboutLicence";
import { useOrgRole } from "../useOrgRole";
import type { BillingSummary } from "./billing-api";

const CYCLE = {
  MONTHLY: "a month",
  QUARTERLY: "every three months",
  ANNUAL: "a year",
} as const;

type Subscription = NonNullable<
  NonNullable<BillingSummary["licenseContract"]>["subscription"]
>;

function fee(sub: Subscription): string {
  if (sub.model === "FLAT_FEE") {
    return sub.flatFeePaise === null
      ? "Not agreed yet"
      : `${rupees(sub.flatFeePaise)} ${CYCLE[sub.cycle]}`;
  }
  if (sub.ratePerSeatPaise === null || sub.ratePerSeatPaise === undefined) {
    return "A fee for each person, on the contract";
  }
  return `${rupees(sub.ratePerSeatPaise)} for each person ${CYCLE[sub.cycle]}, ${sub.activeSeatCount ?? 0} now`;
}

export function LicensePanel({
  contract,
}: Readonly<{ contract: BillingSummary["licenseContract"] }>) {
  const { orgId } = useParams<{ orgId: string }>();
  const { can } = useOrgRole(orgId);
  const contracts = `/dashboard/organization/${orgId}/contracts`;
  const sub = contract?.subscription;
  if (!contract || !sub) {
    return (
      <Panel>
        <EmptyState
          className="px-5"
          title="No licence in force"
          description="Only Familiarise sets up a licence and its fee. Its dates show here once it starts, and until then members can’t book on your programs."
          action={
            <div className="flex flex-wrap items-center justify-center gap-4">
              <AskAboutLicenceButton orgId={orgId} />
              {can("contracts.read") && (
                <PanelLink href={contracts}>Contracts</PanelLink>
              )}
            </div>
          }
        />
      </Panel>
    );
  }
  return (
    <Panel
      title="Your licence"
      action={
        can("contracts.read") && (
          <PanelLink href={`${contracts}/${contract.id}`}>
            The contract
          </PanelLink>
        )
      }
      padded
    >
      <KeyValueList
        items={[
          { label: "Fee", value: fee(sub) },
          {
            label: "This period",
            value: `${longDay(sub.currentCycleStart)} to ${longDay(sub.currentCycleEnd)}`,
          },
          { label: "Next invoice", value: longDay(sub.nextInvoiceAt) },
          {
            label: "Renews by itself",
            value: contract.autoRenew ? "Yes" : "No",
          },
        ]}
      />
      <p className="mt-4 text-sm text-muted-foreground">
        It covers the sessions on your programs, so bookings aren’t charged one
        by one.
      </p>
      <div className="mt-4">
        <AskAboutLicence
          orgId={orgId}
          text="Only Familiarise changes the fee."
        />
      </div>
    </Panel>
  );
}

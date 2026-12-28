"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { SectionTabs } from "@/components/dashboard/backoffice/money/money-parts";
import { MentorshipsTab } from "@/components/dashboard/backoffice/payments/MentorshipsTab";
import { PaymentsList } from "@/components/dashboard/backoffice/payments/PaymentsList";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { useListParams } from "@/hooks/useListParams";
import { replaceUrl } from "@/lib/navigation/history";

const TAB_KEYS = ["tab"] as const;
const MENTORSHIPS = "mentorships";
const PAYMENTS = "payments";

const TABS = [
  { value: PAYMENTS, label: "All payments" },
  { value: MENTORSHIPS, label: "Mentorships" },
];

/**
 * Payments, and for a viewer who may read them, the mentorships those payments
 * bought as a second tab.
 */
export function PaymentsPage() {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const showMentorships = can("mentorships.read");
  const mentorships = showMentorships && filters.tab === MENTORSHIPS;

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onChange = (value: string) =>
    replaceUrl(
      value === MENTORSHIPS ? `${pathname}?tab=${MENTORSHIPS}` : pathname,
    );
  const body = mentorships ? <MentorshipsTab /> : <PaymentsList />;

  return (
    <>
      <PageHeader
        title="Payments"
        description={
          mentorships
            ? "The mentorships people bought, newest first."
            : "Everything people paid, newest first."
        }
      />
      {showMentorships ? (
        <SectionTabs
          tabs={TABS}
          value={mentorships ? MENTORSHIPS : PAYMENTS}
          onChange={onChange}
        >
          {body}
        </SectionTabs>
      ) : (
        body
      )}
    </>
  );
}

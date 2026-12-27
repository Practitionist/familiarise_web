"use client";

import { usePathname } from "next/navigation";

import { AboutPanel } from "@/components/dashboard/backoffice/users/AboutPanel";
import { ExpertTab } from "@/components/dashboard/backoffice/users/ExpertTab";
import {
  BookingsPanel,
  CasesPanel,
  PaymentsPanel,
  ReportsPanel,
} from "@/components/dashboard/backoffice/users/PersonRecords";
import { SignInsTab } from "@/components/dashboard/backoffice/users/SignInsTab";
import { User360Header } from "@/components/dashboard/backoffice/users/User360Header";
import { RecordLayout } from "@/components/dashboard/backoffice/record-parts";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import { useListParams } from "@/hooks/useListParams";
import { personasOf } from "@/lib/auth/personas";
import { formatPerson } from "@/lib/backoffice/person";
import type { User360 } from "@/lib/backoffice/user-360";

const TAB_KEYS = ["tab"] as const;

type Tab = "expert" | "all" | "signins";
const TAB_LABEL: Record<Tab, string> = {
  expert: "As an expert",
  all: "Everything",
  signins: "Sign-ins",
};

/**
 * One person across every queue. The header and the About facts arrive with the
 * page; each list reads its own rows. An expert opens on "As an expert"; the
 * tab is in the URL (`?tab=`).
 */
export function User360Client({ data }: Readonly<{ data: User360 }>) {
  const pathname = usePathname();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const { profile } = data;
  const isExpert = personasOf({
    expertProfileId: profile.expertProfile?.id,
  }).includes("EXPERT");
  const tabs: Tab[] = isExpert
    ? ["expert", "all", "signins"]
    : ["all", "signins"];
  // A tab the person does not have opens their first one.
  const tab = tabs.find((key) => key === filters.tab) ?? tabs[0];
  const href = (key: Tab) =>
    key === tabs[0] ? pathname : `${pathname}?tab=${key}`;

  const person = { name: profile.name, email: profile.email };
  const name = formatPerson(profile).primary;
  const lists = { userId: profile.id, person };

  return (
    <>
      <User360Header data={data} />
      <LinkTabs
        current={href(tab)}
        tabs={tabs.map((key) => ({ label: TAB_LABEL[key], href: href(key) }))}
      />
      {tab === "expert" && profile.expertProfile && (
        <ExpertTab
          userId={profile.id}
          name={name}
          verification={profile.expertProfile.verificationStatus}
        />
      )}
      {tab === "all" && (
        <RecordLayout side={<AboutPanel data={data} person={person} />}>
          <CasesPanel {...lists} />
          <BookingsPanel {...lists} />
          <PaymentsPanel {...lists} />
          <ReportsPanel
            {...lists}
            name={name}
            banned={profile.banned === true}
          />
        </RecordLayout>
      )}
      {tab === "signins" && <SignInsTab userId={profile.id} name={name} />}
    </>
  );
}

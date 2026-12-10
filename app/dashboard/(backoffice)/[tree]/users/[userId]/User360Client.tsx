"use client";

import { usePathname } from "next/navigation";

import { BookingsTab } from "@/components/dashboard/backoffice/users/BookingsTab";
import { CasesTab } from "@/components/dashboard/backoffice/users/CasesTab";
import { ExpertTab } from "@/components/dashboard/backoffice/users/ExpertTab";
import { OverviewTab } from "@/components/dashboard/backoffice/users/OverviewTab";
import { PaymentsTab } from "@/components/dashboard/backoffice/users/PaymentsTab";
import { User360Header } from "@/components/dashboard/backoffice/users/User360Header";
import { UserReportsTab } from "@/components/dashboard/backoffice/users/UserReportsTab";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { personasOf } from "@/lib/auth/personas";
import { formatPerson } from "@/lib/backoffice/person";
import type { User360 } from "@/lib/backoffice/user-360";
import {
  USER_360_TABS,
  type User360Tab,
} from "@/lib/backoffice/user-360-schemas";
import { replaceUrl } from "@/lib/navigation/history";

const TAB_KEYS = ["tab"] as const;

const TAB_LABEL: Record<User360Tab, string> = {
  overview: "Overview",
  bookings: "Bookings",
  payments: "Payments",
  cases: "Cases",
  reports: "Reports",
  expert: "Expert",
};

function TabBody({ tab, data }: Readonly<{ tab: User360Tab; data: User360 }>) {
  const { profile } = data;
  const person = { name: profile.name, email: profile.email };
  switch (tab) {
    case "overview":
      return <OverviewTab data={data} person={person} />;
    case "bookings":
      return <BookingsTab userId={profile.id} person={person} />;
    case "payments":
      return <PaymentsTab userId={profile.id} person={person} />;
    case "cases":
      return <CasesTab userId={profile.id} person={person} />;
    case "reports":
      return (
        <UserReportsTab
          userId={profile.id}
          person={person}
          name={formatPerson(profile).primary}
          banned={profile.banned === true}
        />
      );
    case "expert":
      return profile.expertProfile ? (
        <ExpertTab
          userId={profile.id}
          verification={profile.expertProfile.verificationStatus}
        />
      ) : null;
  }
}

/**
 * One person across every queue. The header and the Overview arrive with the
 * page; each other tab is in the URL (`?tab=`) and reads its rows when opened.
 * The Expert tab shows only for an account that holds an expert profile.
 */
export function User360Client({ data }: Readonly<{ data: User360 }>) {
  const pathname = usePathname();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const { profile } = data;
  const isExpert = personasOf({
    expertProfileId: profile.expertProfile?.id,
  }).includes("EXPERT");
  const tabs = USER_360_TABS.filter((key) => key !== "expert" || isExpert);
  // A tab the person does not have opens the Overview.
  const tab = tabs.find((key) => key === filters.tab) ?? "overview";
  const onTabChange = (value: string) =>
    replaceUrl(value === "overview" ? pathname : `${pathname}?tab=${value}`);

  return (
    <>
      <User360Header data={data} />
      <DashboardContent>
        <Tabs value={tab} onValueChange={onTabChange}>
          <TabsList>
            {tabs.map((key) => (
              <TabsTrigger key={key} value={key}>
                {TAB_LABEL[key]}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={tab} className="space-y-4">
            <TabBody tab={tab} data={data} />
          </TabsContent>
        </Tabs>
      </DashboardContent>
    </>
  );
}

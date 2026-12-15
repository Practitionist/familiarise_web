import type { ReactNode } from "react";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import type { SellPage, SellTab } from "@/lib/dashboard/sell-pages";

import { NewOfferingMenu } from "./NewOfferingMenu";
import { SellTabLinks } from "./SellTabLinks";

export interface SellTabs<T extends SellTab> {
  page: SellPage;
  options: readonly { value: T; label: string }[];
  active: T;
}

/**
 * A Sell page: the "+ New" picker, `?tab=` links that navigate (the server
 * renders only the active panel), and that panel.
 */
export function SellPageShell<T extends SellTab>({
  consultantId,
  title,
  description,
  tabs,
  children,
}: Readonly<{
  consultantId: string;
  title: string;
  description: string;
  /** Omitted on a page with a single list. */
  tabs?: SellTabs<T>;
  children: ReactNode;
}>) {
  return (
    <>
      <DashboardHeader
        title={title}
        description={description}
        actions={<NewOfferingMenu consultantId={consultantId} />}
      />
      {tabs ? (
        <SellTabLinks
          consultantId={consultantId}
          title={title}
          page={tabs.page}
          options={tabs.options}
          active={tabs.active}
        >
          {children}
        </SellTabLinks>
      ) : (
        <DashboardContent>{children}</DashboardContent>
      )}
    </>
  );
}

"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  FileCheck,
  Lightbulb,
  MessagesSquare,
  ShieldCheck,
  Users,
} from "lucide-react";
import { cn } from "@/utils/tailwind";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { CreateTicketDialog } from "@/components/dashboard/shared/support/CreateTicketDialog";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { PendingSwap, usePendingNav } from "@/components/dashboard/PendingNav";
import { Button } from "@/components/ui/button";
import { LinkPendingLabel } from "@/components/ui/NavLink";

/** Secondary page navigation stays out of request details so forms retain their full width. */
export function HelpSupportLayout({
  basePath,
  organization = false,
  canTriage = false,
  ask,
  children,
}: Readonly<{
  basePath: string;
  organization?: boolean;
  canTriage?: boolean;
  /** Set for someone who may open a case for the organisation. */
  ask?: {
    organizationId: string;
    ownershipScope: "ORG_OPERATIONS" | "ORG_BILLING";
  };
  children: ReactNode;
}>) {
  const pathname = usePathname();
  const { shownKey, isPending, onNavClick } = usePendingNav(pathname);
  const root = `${basePath}/support`;
  if (
    pathname.startsWith(`${root}/requests/`) ||
    pathname.startsWith(`${root}/evidence/`)
  )
    return children;
  const items = [
    {
      label: organization ? "Cases" : "Support cases",
      href: root,
      icon: MessagesSquare,
    },
    {
      label: organization ? "Your answer needed" : "Evidence requests",
      href: `${root}/evidence`,
      icon: FileCheck,
    },
    ...(!organization
      ? [
          {
            label: "Reports & appeals",
            href: `${root}/reports`,
            icon: ShieldCheck,
          },
          {
            label: "Product feedback",
            href: `${root}/feedback`,
            icon: Lightbulb,
          },
        ]
      : []),
    ...(organization && canTriage
      ? [
          {
            label: "Members’ sessions",
            href: `${root}/activity`,
            icon: Users,
          },
        ]
      : []),
  ];
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        title="Help & support"
        description={
          organization
            ? "Ask Familiarise, and see how members are being helped."
            : "Get help, follow support cases, and share product feedback."
        }
        actions={
          ask && (
            <CreateTicketDialog
              defaults={ask}
              trigger={<Button className="min-h-10">Ask for help</Button>}
            />
          )
        }
        className="mb-0"
      />
      <nav aria-label="Help and support pages" className="min-w-0 space-y-3">
        <div className="-mx-1 overflow-x-auto px-1 py-1">
          <ul className="flex min-w-max items-center gap-6 border-b border-border">
            {items.map(({ label, href, icon: Icon }) => (
              <li key={href} className="shrink-0">
                <Link
                  href={href}
                  aria-current={pathname === href ? "page" : undefined}
                  onClick={onNavClick(href)}
                  className={cn(
                    "-mb-px inline-flex items-center justify-center gap-2 whitespace-nowrap border-b-2 px-0.5 py-3 text-sm font-medium transition-colors focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                    shownKey === href
                      ? "border-foreground text-foreground"
                      : "border-transparent text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground",
                  )}
                >
                  <LinkPendingLabel className="inline-flex items-center gap-2">
                    <Icon className="h-4 w-4 shrink-0" aria-hidden />
                    {label}
                  </LinkPendingLabel>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </nav>
      <div className="min-w-0">
        <PendingSwap isPending={isPending} fallback={<PanelSkeleton />}>
          {children}
        </PendingSwap>
      </div>
    </div>
  );
}

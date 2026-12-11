import Link from "next/link";
import type { ReactNode } from "react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";

export interface SeeAllLink {
  label: string;
  href: string;
}

/** The link under a tab's rows to the full list they came from. */
export function SeeAll({ link }: Readonly<{ link: SeeAllLink | null }>) {
  if (!link) return null;
  return (
    <Link
      href={link.href}
      className="inline-block text-sm font-medium text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {link.label}
    </Link>
  );
}

/** A User 360 tab's rows with their loading, failed and empty states, and the "See all" link. */
export function SectionTable<T>({
  columns,
  rows,
  getRowId,
  getRowHref,
  rowActions,
  isLoading,
  isError,
  onRetry,
  emptyTitle,
  seeAll = null,
}: Readonly<{
  columns: ResponsiveColumn<T>[];
  rows: T[];
  getRowId: (row: T) => string;
  getRowHref?: (row: T) => string | undefined;
  rowActions?: (row: T) => ReactNode;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  emptyTitle: string;
  seeAll?: SeeAllLink | null;
}>) {
  return (
    <div className="space-y-3">
      <ResponsiveTable<T>
        columns={columns}
        rows={rows}
        getRowId={getRowId}
        getRowHref={getRowHref}
        rowActions={rowActions}
        isLoading={isLoading}
        error={isError}
        onRetry={onRetry}
        empty={<EmptyState title={emptyTitle} />}
      />
      <SeeAll link={seeAll} />
    </div>
  );
}

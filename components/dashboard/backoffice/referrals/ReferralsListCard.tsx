"use client";

import { Plus } from "lucide-react";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import {
  FilterBar,
  type FilterBarProps,
} from "@/components/dashboard/FilterBar";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import type { PersonLike } from "@/lib/backoffice/person";

import { REFERRAL_PAGE_SIZE } from "./referral-shared";

/** A person in a referral row, linked to their account page when the viewer may open it. */
export function ReferralPerson({
  person,
}: Readonly<{ person: PersonLike | null | undefined }>) {
  const { basePath, can } = useBackofficeCapability();
  return (
    <PersonLink
      person={person}
      basePath={basePath}
      canOpenUsers={can("users.read")}
    />
  );
}

/** One referral list: its count, one sentence, its filters, the table and the pager. */
export function ReferralsListCard<T extends { id: string }>({
  title,
  description,
  actionLabel,
  onAction,
  filters,
  isLoading,
  error,
  onRetry,
  emptyTitle,
  columns,
  rows,
  rowActions,
  page,
  total,
  onPageChange,
}: Readonly<{
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  filters: FilterBarProps;
  isLoading: boolean;
  /** A failed load: shown in place of the list, never as an empty one. */
  error: Error | null;
  onRetry: () => void;
  /** What the list says when it holds nothing and no filter is set. */
  emptyTitle: string;
  columns: ResponsiveColumn<T>[];
  rows: T[];
  rowActions?: (item: T) => React.ReactNode;
  page: number;
  total: number;
  onPageChange: (page: number) => void;
}>) {
  return (
    <Card>
      <CardHeader className="space-y-3">
        <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
          <div>
            <CardTitle className="text-base">{title}</CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
          {actionLabel && onAction && (
            <Button size="sm" onClick={onAction}>
              <Plus className="mr-1 h-4 w-4" /> {actionLabel}
            </Button>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        <ResponsiveTable<T>
          toolbar={<FilterBar {...filters} />}
          columns={columns}
          rows={rows}
          getRowId={(r) => r.id}
          rowActions={rowActions}
          isLoading={isLoading}
          error={error ?? undefined}
          onRetry={onRetry}
          empty={
            filters.canClear ? (
              <NoResults onClear={filters.onClear} />
            ) : (
              <EmptyState title={emptyTitle} />
            )
          }
        />
        {total > 0 && (
          <TablePagination
            page={page}
            pageSize={REFERRAL_PAGE_SIZE}
            total={total}
            onPageChange={onPageChange}
          />
        )}
      </CardContent>
    </Card>
  );
}

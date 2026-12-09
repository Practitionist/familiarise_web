"use client";

import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { PERSONA_LABEL, userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OperatorTime } from "@/lib/time/operator-time";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { countLabel } from "@/lib/ui/count-label";
import {
  userListPageSchema,
  userListSearchParams,
  userPersonaFilterSchema,
  type UserListItem,
  type UserPersonaFilter,
} from "@/lib/backoffice/people-list-schemas";

const PAGE_SIZE = 20; // the route's fixed page size

const ROLE_OPTIONS = ["CONSULTANT", "LEARNER", "STAFF", "ADMIN"].map(
  (value) => ({ value, label: userRoleLabel(value) }),
);

const ANY_PERSONA = "ANY";
const PERSONA_OPTIONS = [
  { value: ANY_PERSONA, label: "Any persona" },
  ...userPersonaFilterSchema.options.map((value) => ({
    value,
    label: PERSONA_LABEL[value],
  })),
];

const initials = (u: UserListItem) =>
  (u.name || u.email || "?")
    .split(" ")
    .map((n) => n[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);

const columns: ResponsiveColumn<UserListItem>[] = [
  {
    key: "user",
    header: "User",
    primary: true,
    cell: (user) => (
      <PersonCell
        person={user}
        leading={
          <Avatar>
            <AvatarImage src={user.image || ""} />
            <AvatarFallback>{initials(user)}</AvatarFallback>
          </Avatar>
        }
      />
    ),
  },
  {
    key: "role",
    header: "Role",
    cell: (user) => userRoleLabel(user.role),
  },
  {
    key: "status",
    header: "Onboarding",
    cell: (user) =>
      user.onboardingCompleted ? (
        <StatusBadge label="Complete" tone="success" variant="dot" />
      ) : (
        <StatusBadge label="Not finished" tone="caution" variant="dot" />
      ),
  },
  {
    key: "joined",
    header: "Joined",
    className: "text-sm text-muted-foreground",
    cell: (user) => <OperatorTime value={user.createdAt} kind="date" />,
  },
];

/**
 * #1527 — the user directory. Each row opens User 360 (it used to open a
 * profile-only modal); the verification queue moved to its own page.
 */
export function OperatorUsersPage() {
  const { basePath } = useBackofficeCapability();
  const [search, setSearch] = useState("");
  const [role, setRole] = useState<string | null>(null);
  const [persona, setPersona] = useState<UserPersonaFilter | null>(null);
  const [page, setPage] = useState(1);

  const { data, isPending, error, refetch } = useQuery({
    queryKey: ["operator-users", page, search, role, persona],
    queryFn: async () => {
      const params = userListSearchParams({ page, search, role, persona });
      const response = await fetch(`/api/admin/users?${params}`);
      return readListBody(
        response,
        userListPageSchema,
        "Failed to fetch users",
      );
    },
    // Keep the current page on screen while the next one loads.
    placeholderData: keepPreviousData,
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Users"
        description={countLabel(
          { loading: isPending && !data, failed: !!error && !data },
          data?.total ?? 0,
          (total) =>
            `${total} people on the platform. Open one for their bookings, payments, tickets and reports.`,
          "The people on the platform couldn't be loaded. Retry below.",
        )}
      />
      <ResponsiveTable<UserListItem>
        columns={columns}
        rows={data?.users ?? []}
        getRowId={(u) => u.id}
        getRowHref={(u) => `${basePath}/users/${u.id}`}
        isLoading={isPending && !data}
        error={error && !data ? error : undefined}
        onRetry={() => void refetch()}
        toolbar={
          <FilterBar
            search={{
              label: "Search users",
              placeholder: "Name or email",
              value: search,
              onChange: (v) => {
                setSearch(v);
                setPage(1);
              },
            }}
            chips={{
              label: "Role",
              options: ROLE_OPTIONS,
              value: role,
              onChange: (v) => {
                setRole(v);
                setPage(1);
              },
              clearable: true,
            }}
            selects={[
              {
                key: "persona",
                label: "Persona",
                value: persona ?? ANY_PERSONA,
                options: PERSONA_OPTIONS,
                onChange: (v) => {
                  const parsed = userPersonaFilterSchema.safeParse(v);
                  setPersona(parsed.success ? parsed.data : null);
                  setPage(1);
                },
              },
            ]}
          />
        }
        empty={
          <p className="py-10 text-center text-sm text-muted-foreground">
            No users match these filters.
          </p>
        }
      />
      {/* A failed read has no total to page through. */}
      {!(error && !data) && (
        <TablePagination
          page={page}
          pageSize={PAGE_SIZE}
          total={data?.total ?? 0}
          onPageChange={setPage}
        />
      )}
    </div>
  );
}

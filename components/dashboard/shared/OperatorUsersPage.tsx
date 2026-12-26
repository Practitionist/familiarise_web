"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { StaffSupportComposeDialog } from "@/components/dashboard/backoffice/support/StaffSupportComposeDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useToast } from "@/hooks/use-toast";
import { listViewKey, useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import { useListParams } from "@/hooks/useListParams";
import {
  ACCOUNT_STATES,
  accountRoleWords,
  accountStateLabel,
  accountStatusBadge,
} from "@/lib/backoffice/account-status";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  userListPageSchema,
  userListSearchParams,
  userRoleFilterSchema,
  userVerifiedFilterSchema,
  type UserListItem,
  type UserRoleFilter,
} from "@/lib/backoffice/people-list-schemas";
import { expertVerificationStatus } from "@/lib/labels/backoffice-labels";
import { PERSONA_LABEL, userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OperatorTime } from "@/lib/time/operator-time";

const PAGE_SIZE = 20; // the route's fixed page size
const ANY = "any";
const FILTER_KEYS = ["role", "status", "verified"] as const;

const roleParam = userRoleFilterSchema.nullable().catch(null);
const statusParam = z.enum(ACCOUNT_STATES).nullable().catch(null);
const verifiedParam = userVerifiedFilterSchema.nullable().catch(null);

// A persona reads as the Roles column words it; a stored role reads as its one label.
const ROLE_LABEL: Record<UserRoleFilter, string> = {
  LEARNER: PERSONA_LABEL.LEARNER,
  EXPERT: PERSONA_LABEL.EXPERT,
  ORG_OPERATOR: userRoleLabel("ORG_OPERATOR"),
  STAFF: userRoleLabel("STAFF"),
  ADMIN: userRoleLabel("ADMIN"),
};
const ROLE_OPTIONS = [
  { value: ANY, label: "Any role" },
  ...userRoleFilterSchema.options.map((value) => ({
    value,
    label: ROLE_LABEL[value],
  })),
];
const STATUS_OPTIONS = [
  { value: ANY, label: "Any status" },
  ...ACCOUNT_STATES.map((value) => ({
    value,
    label: accountStateLabel(value),
  })),
];
const VERIFIED_OPTIONS = [
  { value: ANY, label: "Verified or not" },
  { value: "yes", label: "Verified experts" },
  { value: "no", label: "Experts not verified" },
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next person" },
  { keys: "k", does: "Previous person" },
  { keys: "Enter", does: "Open the person" },
  { keys: "?", does: "Show this list" },
];

const DASH = <span className="text-muted-foreground">—</span>;

const initials = (u: UserListItem) =>
  (u.name || u.email || "?")
    .split(" ")
    .map((n) => n[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);

// The Person cell is the row's link, so the copyable email has its own column.
const COLUMNS: ResponsiveColumn<UserListItem>[] = [
  {
    key: "person",
    header: "Person",
    primary: true,
    cell: (user) => (
      <PersonCell
        person={{ name: user.name?.trim() || user.email }}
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
    key: "email",
    header: "Email",
    cell: (user) =>
      user.email ? <CopyId value={user.email} label="email" /> : DASH,
  },
  {
    key: "roles",
    header: "Roles",
    cell: (user) => accountRoleWords(user).join(", "),
  },
  {
    key: "status",
    header: "Status",
    cell: (user) => (
      <StatusBadge {...accountStatusBadge(user.status)} variant="dot" />
    ),
  },
  {
    key: "verified",
    header: "Verified",
    cell: (user) =>
      user.verification ? (
        <StatusBadge
          {...expertVerificationStatus(user.verification)}
          variant="dot"
        />
      ) : (
        DASH
      ),
  },
  {
    key: "lastActive",
    header: "Last active",
    className: "text-sm text-muted-foreground",
    cell: (user) => <OperatorTime value={user.lastActiveAt} />,
  },
  {
    key: "joined",
    header: "Joined",
    className: "text-sm text-muted-foreground",
    cell: (user) => <OperatorTime value={user.createdAt} kind="date" />,
  },
];

function UserRowMenu({
  user,
  onOpenCase,
  onCopyId,
}: Readonly<{
  user: UserListItem;
  /** Absent for a viewer who may not open a case. */
  onOpenCase?: (user: UserListItem) => void;
  onCopyId: (user: UserListItem) => void;
}>) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Actions for ${user.name?.trim() || user.email || user.id}`}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onOpenCase && (
          <DropdownMenuItem onSelect={() => onOpenCase(user)}>
            Open case
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => onCopyId(user)}>
          Copy id
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The table's renderer for a row's menu; `onOpenCase` is absent for a viewer who may not open a case. */
function userRowMenu(
  onOpenCase: ((user: UserListItem) => void) | undefined,
  onCopyId: (user: UserListItem) => void,
) {
  return (user: UserListItem) => (
    <UserRowMenu user={user} onOpenCase={onOpenCase} onCopyId={onCopyId} />
  );
}

/** Everyone on the platform. Search, filters and page live in the URL; a row opens the person. */
export function OperatorUsersPage() {
  const { basePath, can } = useBackofficeCapability();
  const router = useRouter();
  const { toast } = useToast();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const role = roleParam.parse(list.filters.role);
  const status = statusParam.parse(list.filters.status);
  const verified = verifiedParam.parse(list.filters.verified);
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);
  const [caseFor, setCaseFor] = useState<UserListItem | null>(null);

  const request = userListSearchParams({
    page: list.page,
    search: list.q,
    role,
    status,
    verified,
  }).toString();
  const { data, isPending, isError, isPlaceholderData, refetch } = useQuery({
    queryKey: ["operator-users", request],
    queryFn: async () =>
      readListBody(
        await fetch(`/api/admin/users?${request}`),
        userListPageSchema,
        "Failed to fetch users",
      ),
    // Keep the current page on screen while the next one loads.
    placeholderData: keepPreviousData,
  });
  const rows = data?.users ?? [];
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.total,
    PAGE_SIZE,
  );

  const hrefOf = (user: UserListItem) =>
    `${basePath}/users/${encodeURIComponent(user.id)}`;
  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => router.push(hrefOf(rows[at])),
    keys: { "?": () => setHelpOpen(true) },
    resetKey: listViewKey(list),
  });
  const cursorRow = index >= 0 ? rows[index] : undefined;

  const filtered = Boolean(list.q) || Boolean(role ?? status ?? verified);
  const clear = () => {
    setCursor(-1);
    list.clear();
  };
  const pick = (key: (typeof FILTER_KEYS)[number]) => (value: string) =>
    list.setFilter(key, value === ANY ? null : value);
  const copyId = (user: UserListItem) => {
    navigator.clipboard?.writeText(user.id).then(
      () => toast({ title: "User id copied" }),
      () => toast({ title: "The id could not be copied" }),
    );
  };
  const canOpenCase = can("tickets.manage");

  return (
    <div className="space-y-6">
      <PageHeader
        title="People"
        description="Everyone with an account."
      />
      <ResponsiveTable<UserListItem>
        columns={COLUMNS}
        rows={rows}
        getRowId={(u) => u.id}
        getRowHref={hrefOf}
        currentRowId={cursorRow?.id ?? null}
        rowActions={userRowMenu(canOpenCase ? setCaseFor : undefined, copyId)}
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        toolbar={
          <FilterBar
            search={{
              label: "Search users",
              placeholder: "Name, email, phone or user id",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "role",
                label: "Role",
                value: role ?? ANY,
                options: ROLE_OPTIONS,
                onChange: pick("role"),
              },
              {
                key: "status",
                label: "Status",
                value: status ?? ANY,
                options: STATUS_OPTIONS,
                onChange: pick("status"),
              },
              {
                key: "verified",
                label: "Verified",
                value: verified ?? ANY,
                options: VERIFIED_OPTIONS,
                onChange: pick("verified"),
              },
            ]}
            canClear={filtered}
            onClear={clear}
          />
        }
        empty={
          filtered ? (
            <NoResults onClear={clear} />
          ) : (
            <EmptyState title="Nobody has signed up yet" />
          )
        }
      />
      {/* A failed read has no total to page through. */}
      {data && data.total > 0 && (
        <TablePagination
          page={data.page}
          pageSize={PAGE_SIZE}
          total={data.total}
          onPageChange={list.setPage}
        />
      )}
      <ShortcutsSheet
        open={helpOpen}
        onOpenChange={setHelpOpen}
        shortcuts={SHORTCUTS}
      />
      {caseFor && (
        <StaffSupportComposeDialog
          // A fresh dialog per person: who it is for is read once.
          key={caseFor.id}
          open
          onOpenChange={(open) => !open && setCaseFor(null)}
          initial={{
            user: {
              id: caseFor.id,
              name: caseFor.name,
              email: caseFor.email,
              role: caseFor.role ?? "",
            },
            title: "",
          }}
        />
      )}
    </div>
  );
}

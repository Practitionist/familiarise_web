"use client";

/**
 * The Members tab for members without the full roster grant (#1527 decision
 * 3): who is in the organization — name, avatar and role — and nothing else.
 * Emails, status and usage stay on the operators' table (`members.read`).
 * Search, role and page live in the URL like the operators' list.
 */

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { OrgRole, Persona } from "@prisma/client";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { useListParams } from "@/hooks/useListParams";
import { MEMBER_ROLE_LABEL, MemberRoleSchema } from "@/lib/labels/org-labels";
import { getInitials } from "@/utils/formatting";

import { roleWords } from "./people-words";

const PER_PAGE = 50;
const ALL_ROLES = "ALL";
const FILTER_KEYS = ["role"] as const;
const ROLE_OPTIONS = [
  { value: ALL_ROLES, label: "Every role" },
  ...Object.values(MemberRoleSchema.enum).map((value) => ({
    value,
    label: MEMBER_ROLE_LABEL[value],
  })),
];

interface DirectoryEntry {
  id: string;
  role: OrgRole;
  persona: Persona | null;
  name: string | null;
  image: string | null;
}

interface DirectoryPage {
  data: DirectoryEntry[];
  total: number;
}

async function fetchDirectory(
  orgId: string,
  q: string,
  role: OrgRole | undefined,
  page: number,
): Promise<DirectoryPage> {
  const params = new URLSearchParams({
    page: String(page),
    perPage: String(PER_PAGE),
  });
  if (q) params.set("q", q);
  if (role) params.set("role", role);
  const res = await fetch(
    `/api/organizations/${orgId}/members/directory?${params.toString()}`,
  );
  if (!res.ok) throw new Error("We couldn’t load the list of people.");
  return (await res.json()) as DirectoryPage;
}

export function MemberDirectoryPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { q, page, filters, setQ, setPage, setFilter, clear } = useListParams({
    filterKeys: FILTER_KEYS,
  });
  // A stale or hand-edited ?role= reads as "all roles", not a 400.
  const parsedRole = MemberRoleSchema.safeParse(filters.role);
  const role = parsedRole.success ? parsedRole.data : undefined;

  const directory = useQuery({
    queryKey: ["org-member-directory", orgId, q, role, page],
    queryFn: () => fetchDirectory(orgId, q, role, page),
    placeholderData: keepPreviousData,
  });

  const body = () => {
    if (directory.isPending) return <PanelSkeleton />;
    if (directory.isError) {
      return (
        <ErrorState
          title="We couldn’t load members"
          description="Check your connection and try again."
          onRetry={() => void directory.refetch()}
        />
      );
    }
    if (directory.data.data.length === 0) {
      return (
        <EmptyState
          className="px-5"
          title={q || role ? "Nobody matches these filters" : "No members yet"}
        />
      );
    }
    return (
      <PanelRows>
        {directory.data.data.map((m) => {
          const name = m.name ?? "Unnamed member";
          return (
            <li
              key={m.id}
              className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 sm:px-5"
            >
              <Avatar className="h-9 w-9">
                {m.image && <AvatarImage src={m.image} alt="" />}
                <AvatarFallback className="text-xs">
                  {getInitials(name)}
                </AvatarFallback>
              </Avatar>
              <span className="min-w-0 flex-1 break-words text-sm font-medium">
                {name}
              </span>
              <span className="text-[13px] text-muted-foreground">
                {roleWords(m.role, m.persona)}
              </span>
            </li>
          );
        })}
      </PanelRows>
    );
  };

  return (
    <Panel>
      <div className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10 [&_input]:min-h-10">
        <FilterBar
          search={{
            label: "Search by name",
            value: q,
            // FilterBar debounces; useListParams resets to page 1.
            onChange: setQ,
          }}
          selects={[
            {
              key: "role",
              label: "Role",
              value: role ?? ALL_ROLES,
              options: ROLE_OPTIONS,
              onChange: (value) =>
                setFilter("role", value === ALL_ROLES ? null : value),
            },
          ]}
          onClear={clear}
          canClear={Boolean(q || role)}
        />
      </div>
      {body()}
      {directory.data && directory.data.total > 0 && (
        <TablePagination
          className="border-t border-border px-4 py-3 sm:px-5"
          page={page}
          pageSize={PER_PAGE}
          total={directory.data.total}
          onPageChange={setPage}
        />
      )}
    </Panel>
  );
}

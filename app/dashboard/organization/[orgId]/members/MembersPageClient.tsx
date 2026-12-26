"use client";

/**
 * The full roster, for `members.read`. Search, filters, sort, page and the
 * open person all live in the address.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useMemo } from "react";

import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useListParams } from "@/hooks/useListParams";
import {
  MEMBER_ROLE_LABEL,
  MEMBER_STATUS_LABEL,
  MEMBER_STATUS_TONE,
  MemberRoleSchema,
} from "@/lib/labels/org-labels";
import { pushUrl, replaceUrl } from "@/lib/navigation/history";
import { reviewerCountLabel } from "@/lib/reviews-display";
import {
  MEMBER_LIST_STATUSES,
  membersListKey,
  membersListQueryFromUrl,
  type MemberRow,
} from "@/schemas/organizations";
import { getInitials } from "@/utils/formatting";

import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { MemberDrawer } from "./MemberDrawer";
import { fetchMembers } from "./members-api";
import { TAKES_PART, roleWords } from "./people-words";

const ALL = "ALL";
const FILTER_KEYS = ["role", "persona", "status", "departmentLabel"] as const;
const DEFAULT_SORT = { key: "name", dir: "asc" } as const;
const SORTS = [
  { value: "name", label: "By name", sort: { key: "name", dir: "asc" } },
  { value: "role", label: "By role", sort: { key: "role", dir: "asc" } },
  {
    value: "joined",
    label: "Newest first",
    sort: { key: "joined", dir: "desc" },
  },
] as const;

function detailLine(m: MemberRow): string {
  const profile = m.expertProfile;
  const score = profile?.publishedRating ?? null;
  return [
    m.user.email,
    m.departmentLabel,
    score === null
      ? null
      : `${score.toFixed(1)} from ${reviewerCountLabel(profile?.ratedReviewerCount ?? 0)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Row({
  member,
  onOpen,
}: Readonly<{ member: MemberRow; onOpen: () => void }>) {
  const name = member.user.name ?? member.user.email;
  return (
    <li className="relative flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-muted/50 sm:flex-nowrap sm:px-5">
      <Avatar className="h-9 w-9">
        {member.user.image && <AvatarImage src={member.user.image} alt="" />}
        <AvatarFallback className="text-xs">{getInitials(name)}</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={onOpen}
          className="block max-w-full break-words rounded-sm text-left text-sm font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {name}
        </button>
        <p className="text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {detailLine(member)}
        </p>
      </div>
      <div className="order-last flex w-full items-center gap-2 pl-[52px] sm:order-none sm:w-auto sm:pl-0">
        {member.status !== "ACTIVE" && (
          <StatusBadge
            label={MEMBER_STATUS_LABEL[member.status]}
            tone={MEMBER_STATUS_TONE[member.status]}
            size="sm"
          />
        )}
        <span className="text-[13px] text-muted-foreground">
          {roleWords(member.role, member.persona)}
        </span>
      </div>
      <ChevronRight
        className="h-4 w-4 shrink-0 text-muted-foreground"
        aria-hidden
      />
    </li>
  );
}

export function MembersPageClient({ orgId }: Readonly<{ orgId: string }>) {
  const { can, canSponsor, canHost } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "members.read",
  });
  const list = useListParams({
    filterKeys: FILTER_KEYS,
    defaultSort: DEFAULT_SORT,
  });
  const searchParams = useSearchParams();
  const query = useMemo(
    () => membersListQueryFromUrl((key) => searchParams.get(key)),
    [searchParams],
  );
  const roster = useQuery({
    queryKey: membersListKey(orgId, query),
    queryFn: () => fetchMembers(orgId, query),
    placeholderData: keepPreviousData,
    enabled: allowed,
  });

  const openId = searchParams.get("member");
  const hrefFor = (memberId: string | null) => {
    const next = new URLSearchParams(searchParams.toString());
    if (memberId) next.set("member", memberId);
    else next.delete("member");
    const search = next.toString();
    return `${window.location.pathname}${search ? `?${search}` : ""}`;
  };

  const data = roster.data;
  const pickedRole = query.role?.length === 1 ? query.role[0] : undefined;
  const isFiltered = Boolean(
    query.q ||
    query.role ||
    query.persona ||
    query.departmentLabel ||
    list.filters.status !== null,
  );
  const clear = () =>
    list.setParams({
      q: "",
      filters: {
        role: null,
        persona: null,
        status: null,
        departmentLabel: null,
      },
    });
  const set = (key: (typeof FILTER_KEYS)[number], value: string) =>
    list.setFilter(key, value === ALL ? null : value);
  const personas = [
    ...(canSponsor ? (["LEARNER"] as const) : []),
    ...(canHost ? (["EXPERT"] as const) : []),
  ];

  const selects = [
    {
      key: "role",
      label: "Role",
      value: pickedRole ?? ALL,
      options: [
        { value: ALL, label: "Every role" },
        ...MemberRoleSchema.options
          .filter((r) => (data?.counts[r] ?? 0) > 0 || r === pickedRole)
          .map((r) => ({
            value: r,
            label: `${MEMBER_ROLE_LABEL[r]} (${data?.counts[r] ?? 0})`,
          })),
      ],
      onChange: (v: string) => set("role", v),
    },
    {
      key: "persona",
      label: "Takes part as",
      value: query.persona?.[0] ?? ALL,
      options: [
        { value: ALL, label: "Learns or teaches" },
        ...personas.map((p) => ({
          value: p,
          label: `${TAKES_PART[p]} (${data?.personaCounts[p] ?? 0})`,
        })),
      ],
      onChange: (v: string) => set("persona", v),
    },
    ...(data?.departments.length || query.departmentLabel
      ? [
          {
            key: "departmentLabel",
            label: "Department",
            value: query.departmentLabel ?? ALL,
            options: [
              { value: ALL, label: "All departments" },
              ...(data?.departments ?? []).map((d) => ({ value: d, label: d })),
            ],
            onChange: (v: string) => set("departmentLabel", v),
          },
        ]
      : []),
    {
      key: "status",
      label: "Status",
      value: query.status?.[0] ?? "ACTIVE",
      options: MEMBER_LIST_STATUSES.map((value) => ({
        value,
        label: MEMBER_STATUS_LABEL[value],
      })),
      // Active is the default, so it stays out of the URL.
      onChange: (v: string) =>
        list.setFilter("status", v === "ACTIVE" ? null : v),
    },
    {
      key: "sort",
      label: "Order",
      value: query.sort,
      options: SORTS.map(({ value, label }) => ({ value, label })),
      onChange: (v: string) =>
        list.setSort(SORTS.find((s) => s.value === v)?.sort ?? DEFAULT_SORT),
    },
  ];

  const rows = () => {
    if (roster.isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load members"
          description="Check your connection and try again."
          onRetry={() => void roster.refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    if (data.members.length === 0) {
      return isFiltered ? (
        <NoResults title="Nobody matches these filters" onClear={clear} />
      ) : (
        <EmptyState
          className="px-5"
          title="It’s only you so far"
          description="People you invite show here once they accept."
        />
      );
    }
    return (
      <PanelRows>
        {data.members.map((m) => (
          <Row key={m.id} member={m} onOpen={() => pushUrl(hrefFor(m.id))} />
        ))}
      </PanelRows>
    );
  };

  return (
    <>
      <Panel>
        <div className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10 [&_input]:min-h-10">
          <FilterBar
            search={{
              label: "Search by name or email",
              value: query.q ?? "",
              onChange: list.setQ,
            }}
            selects={selects}
            onClear={clear}
            canClear={isFiltered}
          />
        </div>
        {rows()}
        {data && data.total > 0 && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={query.page}
            pageSize={query.perPage}
            total={data.total}
            onPageChange={list.setPage}
          />
        )}
      </Panel>
      {openId && can("members.read") && (
        <MemberDrawer
          key={openId}
          orgId={orgId}
          memberId={openId}
          onClose={() => replaceUrl(hrefFor(null))}
        />
      )}
    </>
  );
}

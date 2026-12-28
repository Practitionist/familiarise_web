"use client";

/**
 * Billing › To pay back: what the organisation owes members who paid with their
 * own card. Familiarise keeps the list; the organisation pays it through payroll.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { z } from "zod";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Facts, Refreshing } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  istMonthKeys,
  istMonthStart,
  nextMonthStart,
} from "@/lib/compliance/ist-period";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";
import { counted } from "../billing/billing-words";
import { ZonedDay } from "../billing/ZonedDay";

const spendSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      description: z.string().nullable(),
      createdAt: z.string(),
      refundedPaise: z.number(),
      netReimbursablePaise: z.number(),
    }),
  ),
  total: z.number(),
  page: z.number(),
  perPage: z.number(),
  totalRefundedPaise: z.number(),
  totalNetPaise: z.number(),
  byMember: z.array(
    z.object({
      userId: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
      netReimbursablePaise: z.number(),
      paymentCount: z.number(),
    }),
  ),
});
type MemberSpend = z.output<typeof spendSchema>["byMember"][number];

const nameOf = (m: MemberSpend) => m.name ?? m.email ?? "A former member";

const MONTHS_BACK = 12;
const monthName = new Intl.DateTimeFormat("en-IN", {
  month: "long",
  year: "numeric",
  timeZone: "Asia/Kolkata",
});

/** This month and the eleven before it, newest first, as India months. */
export const recentMonths = (now = new Date()) =>
  istMonthKeys(now, MONTHS_BACK)
    .reverse()
    .map((value) => ({
      value,
      label: monthName.format(istMonthStart(value)),
    }));

/** The first and last instant of an India month, as the routes take them. */
function monthQuery(month: string): Record<string, string> {
  if (month === "all") return {};
  const from = istMonthStart(month);
  return {
    from: from.toISOString(),
    to: new Date(nextMonthStart(from).getTime() - 1).toISOString(),
  };
}

const spendUrl = (orgId: string, query: Record<string, string>) =>
  orgApi(orgId, `reimbursements?${new URLSearchParams(query)}`);

function MemberPayments({
  orgId,
  member,
  month,
  onClose,
}: Readonly<{
  orgId: string;
  member: MemberSpend;
  month: string;
  onClose: () => void;
}>) {
  const [page, setPage] = useState(1);
  const payments = useQuery({
    queryKey: ["org-reimbursements", orgId, month, member.userId, page],
    queryFn: () =>
      getJson(
        spendUrl(orgId, {
          ...monthQuery(month),
          userId: member.userId,
          page: String(page),
        }),
        spendSchema,
      ),
    placeholderData: keepPreviousData,
  });
  const data = payments.data;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="text-left">
          <SheetTitle>{nameOf(member)}</SheetTitle>
          <SheetDescription>
            {rupees(member.netReimbursablePaise)} to pay back for{" "}
            {counted(member.paymentCount, "session")}.
          </SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-6 sm:px-6">
          {payments.isError && !data ? (
            <ErrorState
              title="We couldn’t load these payments"
              onRetry={() => void payments.refetch()}
            />
          ) : !data ? (
            <PanelRowsSkeleton titled={false} />
          ) : (
            <Panel>
              <Refreshing when={payments.isPlaceholderData}>
                <PanelRows>
                  {data.items.map((p) => (
                    <PanelRow
                      key={p.id}
                      title={p.description ?? "Session"}
                      detail={
                        <>
                          <ZonedDay at={p.createdAt} />
                          {p.refundedPaise > 0 &&
                            ` · ${rupees(p.refundedPaise)} already refunded`}
                        </>
                      }
                      status={
                        <span className="text-sm font-semibold tabular-nums">
                          {rupees(p.netReimbursablePaise)}
                        </span>
                      }
                    />
                  ))}
                </PanelRows>
              </Refreshing>
              {data.total > data.perPage && (
                <TablePagination
                  className="border-t border-border px-4 py-3"
                  page={data.page}
                  pageSize={data.perPage}
                  total={data.total}
                  onPageChange={setPage}
                />
              )}
            </Panel>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function MemberSpendPanel({ orgId }: Readonly<{ orgId: string }>) {
  const [month, setMonth] = useState("all");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<MemberSpend | null>(null);
  const spend = useQuery({
    queryKey: ["org-reimbursements", orgId, month],
    queryFn: () => getJson(spendUrl(orgId, monthQuery(month)), spendSchema),
    placeholderData: keepPreviousData,
  });
  if (spend.isError && !spend.data) {
    return (
      <ErrorState
        title="We couldn’t load what you owe members"
        description="This isn’t a zero. Check your connection and try again."
        onRetry={() => void spend.refetch()}
      />
    );
  }
  if (!spend.data) return <PanelRowsSkeleton />;

  const { byMember, total, totalNetPaise, totalRefundedPaise } = spend.data;
  const search = q.trim().toLowerCase();
  const rows = byMember.filter((m) => nameOf(m).toLowerCase().includes(search));
  const csv = new URLSearchParams(monthQuery(month)).toString();
  const empty = month === "all" && total === 0;

  return (
    <>
      <Facts
        items={[
          {
            label: "To pay back",
            value: rupees(totalNetPaise),
            hint:
              totalRefundedPaise > 0
                ? `After ${rupees(totalRefundedPaise)} of refunds`
                : undefined,
          },
          {
            label: "Members waiting",
            value: byMember.filter((m) => m.netReimbursablePaise > 0).length,
          },
          { label: "Sessions", value: total },
        ]}
      />
      <Panel
        title="Who you owe"
        action={
          !empty && (
            <Button asChild variant="ghost" className="min-h-10">
              <a
                href={orgApi(
                  orgId,
                  `reimbursements/export${csv ? `?${csv}` : ""}`,
                )}
                aria-label="Download CSV of who you owe"
              >
                Download CSV
              </a>
            </Button>
          )
        }
      >
        {empty ? (
          <EmptyState
            className="px-5"
            title="Nobody to pay back"
            description="When a member pays for a session with their own card, it shows here."
          />
        ) : (
          <>
            <FilterBar
              className="border-b border-border px-4 py-3 sm:px-5"
              search={{ label: "Search by name", value: q, onChange: setQ }}
              selects={[
                {
                  key: "month",
                  label: "Month",
                  value: month,
                  onChange: setMonth,
                  options: [
                    { value: "all", label: "All months" },
                    ...recentMonths(),
                  ],
                },
              ]}
            />
            <Refreshing when={spend.isPlaceholderData}>
              {rows.length === 0 ? (
                <NoResults />
              ) : (
                <PanelRows>
                  {rows.map((m) => (
                    <PanelRow
                      key={m.userId}
                      className="relative pr-12 hover:bg-muted/50 sm:pr-12"
                      title={
                        <button
                          type="button"
                          onClick={() => setOpen(m)}
                          className="rounded-sm text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
                        >
                          {nameOf(m)}
                        </button>
                      }
                      detail={counted(m.paymentCount, "session")}
                      status={
                        <>
                          <span className="text-sm font-semibold tabular-nums">
                            {rupees(m.netReimbursablePaise)}
                          </span>
                          <ChevronRight
                            className="absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                            aria-hidden
                          />
                        </>
                      }
                    />
                  ))}
                </PanelRows>
              )}
            </Refreshing>
          </>
        )}
      </Panel>
      <p className="text-sm text-muted-foreground">
        Pay them through your payroll. Familiarise doesn’t move this money, and
        the list doesn’t know what you’ve already paid.
      </p>
      {open && (
        <MemberPayments
          orgId={orgId}
          member={open}
          month={month}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

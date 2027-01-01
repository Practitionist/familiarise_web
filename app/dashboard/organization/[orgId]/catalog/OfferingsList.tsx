"use client";

/** Offerings › What you offer: everything the organisation sells, in one list. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { More, Note, type MoreItem } from "@/components/dashboard/form/parts";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { orgDigitalProductsQueryKey } from "@/components/offerings/list/DigitalProductList";
import { publicOfferingHref } from "@/components/offerings/list/offering-rows";
import { Button } from "@/components/ui/button";
import { useListParams } from "@/hooks/useListParams";
import { toast } from "@/hooks/use-toast";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { refusalText } from "@/lib/dashboard/org-commerce/request";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { FigureRow } from "../FigureRow";
import { useOrgRole } from "../useOrgRole";
import {
  howFull,
  inOrder,
  KIND_WORDS,
  offSaleMeans,
  STATE_WORDS,
  whenItRuns,
} from "./offering-words";
import {
  fetchPlans,
  fetchProducts,
  offeringsKey,
  setOnSale,
  type Offering,
  type OfferingKind,
  type OfferingState,
} from "./offerings-api";
import { OfferingsHeader } from "./OfferingsHeader";

const PAGE_SIZE = 20;

/** The address keeps the word old links use for what is off sale. */
const STATUSES = [
  { value: "any", label: "Any status" },
  { value: "on-sale", label: "On sale" },
  { value: "untimed", label: "Needs times" },
  { value: "draft", label: "Drafts" },
  { value: "closed", label: "Sales closed" },
  { value: "over", label: "Finished" },
  { value: "archived", label: "Off sale" },
];

/** Still running, so people can look at it even when they can't join. */
const HAS_PAGE = new Set<OfferingState>(["on-sale", "untimed", "closed"]);

function matches(
  o: Offering,
  asked: { q: string; type: string | null; status: string | null },
): boolean {
  const words = `${o.title} ${o.expert ?? ""}`.toLowerCase();
  const off = o.state === "off-sale" || o.state === "taken-down";
  return (
    words.includes(asked.q.trim().toLowerCase()) &&
    (!asked.type || o.kind === asked.type) &&
    (!asked.status ||
      (asked.status === "archived" ? off : o.state === asked.status))
  );
}

/** "Who joined" for each run; its start tells two groups of one class apart. */
function whoJoined(
  o: Offering,
  orgId: string,
  format: ReturnType<typeof useZonedFormat>,
): MoreItem[] {
  const segment = o.kind === "webinar" ? "webinars" : "classes";
  const when = ({ startsAt, cancelled }: Offering["runs"][number]) => {
    if (cancelled) return "cancelled";
    return startsAt ? `from ${format(startsAt, "d MMMM")}` : "no time yet";
  };
  const labelOf = (run: Offering["runs"][number], i: number) => {
    if (o.runs.length > 1) return `Who joined, group ${i + 1}, ${when(run)}`;
    return run.cancelled ? "Who joined, cancelled" : "Who joined";
  };
  return o.runs.map((run, i) => ({
    label: labelOf(run, i),
    href: `/dashboard/organization/${orgId}/appointments/participants/${segment}/${run.id}`,
  }));
}

function moreFor(
  o: Offering,
  orgId: string,
  base: string,
  canChange: boolean,
  format: ReturnType<typeof useZonedFormat>,
  onChange: (o: Offering) => void,
): MoreItem[] {
  const items: MoreItem[] = [];
  if (o.kind === "product") {
    items.push({ label: "Edit", href: `${base}/products/${o.id}` });
  } else {
    if (HAS_PAGE.has(o.state) && !o.membersOnly) {
      items.push({
        label: "See its page",
        href: publicOfferingHref(o.kind, o.id),
      });
    }
    items.push(...whoJoined(o, orgId, format));
    for (const [i, id] of o.unsoldClassIds.entries()) {
      items.push({
        label:
          o.unsoldClassIds.length > 1
            ? `Set times, group ${i + 1}`
            : "Set times",
        href: `${base}/class/${id}/timings`,
      });
    }
    items.push({ label: "Files", href: `${base}/files?planId=${o.id}` });
    if (o.kind === "webinar" || o.kind === "class") {
      items.push({ label: "Co-hosts", href: `${base}/cohosts?plan=${o.id}` });
    }
  }
  if (!canChange || o.state === "taken-down") return items;
  items.push(
    o.state === "off-sale"
      ? { label: "Put back on sale", onSelect: () => onChange(o) }
      : {
          label: "Take off sale",
          destructive: true,
          onSelect: () => onChange(o),
        },
  );
  return items;
}

function OfferingRow({
  offering: o,
  orgId,
  base,
  canChange,
  onChange,
}: Readonly<{
  offering: Offering;
  orgId: string;
  base: string;
  canChange: boolean;
  onChange: (o: Offering) => void;
}>) {
  const format = useZonedFormat();
  const detail = [
    KIND_WORDS[o.kind].one,
    o.expert,
    o.product &&
      `${o.product.files} ${o.product.files === 1 ? "file" : "files"}`,
    whenItRuns(o, format),
    o.membersOnly && "members only",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <FigureRow
      title={o.title}
      href={o.kind === "product" ? `${base}/products/${o.id}` : undefined}
      detail={detail}
      figure={o.pricePaise === 0 ? "Free" : rupees(o.pricePaise)}
      figureHint={howFull(o)}
      badge={<StatusBadge {...STATE_WORDS[o.state]} size="sm" />}
      action={
        <More
          label={`More for ${o.title}`}
          items={moreFor(o, orgId, base, canChange, format, onChange)}
        />
      }
    />
  );
}

/** Taking something off sale, or putting it back. */
function ChangeSale({
  orgId,
  offering,
  onClose,
}: Readonly<{
  orgId: string;
  offering: Offering | null;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const back = offering?.state === "off-sale";
  return (
    <ConfirmDialog
      open={offering !== null}
      onOpenChange={(open) => !open && onClose()}
      title={
        back
          ? `Put ${offering?.title} back on sale?`
          : `Take ${offering?.title} off sale?`
      }
      description={
        back
          ? "People can find it and book it again, as it was."
          : offering && offSaleMeans(offering)
      }
      confirmLabel={back ? "Put back on sale" : "Take off sale"}
      tone={back ? "default" : "destructive"}
      onConfirm={async () => {
        if (!offering) return;
        try {
          await setOnSale(orgId, offering, back);
        } catch (error) {
          throw new Error(refusalText(error));
        }
        toast({
          title: back ? "It’s back" : "It’s off sale",
          description: back ? undefined : "You can put it back at any time.",
        });
        await queryClient.invalidateQueries({
          queryKey:
            offering.kind === "product"
              ? orgDigitalProductsQueryKey(orgId)
              : offeringsKey(orgId),
        });
      }}
    />
  );
}

export function OfferingsList({
  orgId,
  hasExperts,
  sellsProducts,
}: Readonly<{ orgId: string; hasExperts: boolean; sellsProducts: boolean }>) {
  const { can, orgActive } = useOrgRole(orgId);
  const list = useListParams({ filterKeys: ["type", "status"] });
  const [changing, setChanging] = useState<Offering | null>(null);
  const plans = useQuery({
    queryKey: offeringsKey(orgId),
    queryFn: () => fetchPlans(orgId),
    // The form that adds one leaves for this page and tells no list.
    refetchOnMount: "always",
  });
  const products = useQuery({
    queryKey: orgDigitalProductsQueryKey(orgId),
    queryFn: () => fetchProducts(orgId),
    enabled: sellsProducts,
  });

  const base = `/dashboard/organization/${orgId}/catalog`;
  const all = inOrder([...(plans.data ?? []), ...(products.data ?? [])]);
  const { type, status } = list.filters;
  const found = all.filter((o) => matches(o, { q: list.q, type, status }));
  const narrowed = list.q !== "" || type !== null || status !== null;
  const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
  const page = Math.min(list.page, pages);
  const kinds = (Object.keys(KIND_WORDS) as OfferingKind[]).filter(
    (kind) =>
      kind === "webinar" ||
      kind === "class" ||
      (kind === "product" ? sellsProducts : all.some((o) => o.kind === kind)),
  );

  const panel = () => {
    if (plans.isError && !plans.data) {
      return (
        <ErrorState
          title="We couldn’t load your offerings"
          description="They’re still on sale. Check your connection and try again."
          onRetry={() => void plans.refetch()}
        />
      );
    }
    if (!plans.data || (sellsProducts && products.isPending)) {
      return <PanelRowsSkeleton rows={5} titled={false} />;
    }
    if (all.length === 0) {
      return (
        <Panel>
          {hasExperts ? (
            <EmptyState
              className="px-5"
              title="Nothing on sale yet"
              description="Add a webinar, a class or a product, and it shows here."
              action={
                orgActive && (
                  <Button asChild className="min-h-10">
                    <Link href={`${base}/new`}>Add an offering</Link>
                  </Button>
                )
              }
            />
          ) : (
            <EmptyState
              className="px-5"
              title="Invite an expert first"
              description="Webinars and classes are given by an expert at your organisation. Invite one, and come back once we’ve checked them."
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {can("invitations.manage") && (
                    <Button asChild className="min-h-10">
                      <Link href={`/dashboard/organization/${orgId}/members`}>
                        Go to Members
                      </Link>
                    </Button>
                  )}
                  {sellsProducts && orgActive && (
                    <Button asChild variant="outline" className="min-h-10">
                      <Link href={`${base}/products/new`}>Add a product</Link>
                    </Button>
                  )}
                </div>
              }
            />
          )}
        </Panel>
      );
    }
    return (
      <Panel>
        <FilterBar
          className="border-b border-border px-4 py-3 sm:px-5"
          search={{
            label: "Search offerings",
            value: list.q,
            onChange: list.setQ,
          }}
          selects={[
            {
              key: "type",
              label: "Type",
              value: type ?? "any",
              onChange: (v) => list.setFilter("type", v === "any" ? null : v),
              options: [
                { value: "any", label: "Every type" },
                ...kinds.map((kind) => ({
                  value: kind,
                  label: KIND_WORDS[kind].many,
                })),
              ],
            },
            {
              key: "status",
              label: "Status",
              value: status ?? "any",
              onChange: (v) => list.setFilter("status", v === "any" ? null : v),
              options: STATUSES,
            },
          ]}
        />
        {found.length === 0 ? (
          <NoResults onClear={narrowed ? list.clear : undefined} />
        ) : (
          <PanelRows>
            {found.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((o) => (
              <OfferingRow
                key={`${o.kind}:${o.id}`}
                offering={o}
                orgId={orgId}
                base={base}
                canChange={orgActive}
                onChange={setChanging}
              />
            ))}
          </PanelRows>
        )}
        {found.length > PAGE_SIZE && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={page}
            pageSize={PAGE_SIZE}
            total={found.length}
            onPageChange={list.setPage}
          />
        )}
      </Panel>
    );
  };

  return (
    <>
      <OfferingsHeader
        orgId={orgId}
        current="offers"
        canAdd={(hasExperts || sellsProducts) && all.length > 0}
        sellsProducts={sellsProducts}
      />
      <DashboardContent>
        {products.isError && plans.data && (
          <Note
            tone="error"
            action={
              <Button
                variant="outline"
                className="min-h-10 bg-background"
                onClick={() => void products.refetch()}
              >
                Try again
              </Button>
            }
          >
            We couldn’t load your products, so they’re missing below.
          </Note>
        )}
        {panel()}
      </DashboardContent>
      <ChangeSale
        orgId={orgId}
        offering={changing}
        onClose={() => setChanging(null)}
      />
    </>
  );
}

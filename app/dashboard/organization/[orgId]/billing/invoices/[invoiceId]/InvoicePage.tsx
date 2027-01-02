"use client";

/** One invoice: what it's for, what it comes to, and paying or questioning it. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { AskUsDialog } from "@/components/dashboard/shared/support/AskUsDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  fetchOrgDetails,
  orgDetailsQueryKey,
} from "@/lib/api/organizations/org-details";
import { formatCurrencyAmount } from "@/utils/formatting";
import { longDay, termLabel } from "@/lib/dashboard/org-commerce/days";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import {
  invoiceNumberText,
  isDraftNumber,
} from "@/lib/payments/billing/draft-number";
import { useOrgRole, useRequireOrgAccess } from "../../../useOrgRole";
import {
  billingKey,
  fetchBilling,
  fetchInvoiceDetail,
  invoiceDetailUrl,
  invoiceKey,
  invoicesKey,
  type OrgInvoiceDetail,
} from "../../billing-api";
import {
  counted,
  invoiceCovers,
  invoiceStatusBadge,
  isPayable,
} from "../../billing-words";
import { payBlockedReason } from "../../InvoicesPanel";
import { usePayInvoice } from "../../usePayInvoice";
import { ZonedDay } from "../../ZonedDay";

/** A statement of money keeps its paise. */
const rupees = (paise: number) => formatCurrencyAmount(paise, "INR");

const link = "min-h-6 font-medium text-foreground underline underline-offset-4";

/** Credit that moved between this invoice and others, one line for each. */
function CreditUses({
  orgId,
  uses,
  sign,
  preposition,
}: Readonly<{
  orgId: string;
  uses: OrgInvoiceDetail["creditTaken"];
  sign: "−" | "+";
  preposition: "from" | "on";
}>) {
  return uses.map((use) => (
    <span key={use.invoiceId} className="block">
      {sign}
      {rupees(use.amountPaise)} {preposition}{" "}
      <Link
        className={link}
        href={`/dashboard/organization/${orgId}/billing/invoices/${use.invoiceId}`}
      >
        invoice {use.invoiceNumber}
      </Link>
    </span>
  ));
}

function Lines({
  orgId,
  invoice,
}: Readonly<{ orgId: string; invoice: OrgInvoiceDetail }>) {
  const tax = invoice.igstPaise + invoice.cgstPaise + invoice.sgstPaise;
  return (
    <Panel title="What it’s for">
      <PanelRows>
        {invoice.lineGroups.map((g) => (
          <PanelRow
            key={g.key}
            title={g.title ?? "Sessions members booked"}
            href={
              g.programId
                ? `/dashboard/organization/${orgId}/programs/${g.programId}`
                : undefined
            }
            detail={
              g.sessions === null ? undefined : counted(g.sessions, "booking")
            }
            status={
              <span className="text-sm font-semibold tabular-nums">
                {rupees(g.amountPaise)}
              </span>
            }
          />
        ))}
      </PanelRows>
      <div className="border-t border-border p-4 sm:p-5">
        <KeyValueList
          items={[
            { label: "Before tax", value: rupees(invoice.subtotalPaise) },
            { label: "GST", value: rupees(tax) },
            { label: "Total", value: rupees(invoice.totalPaise) },
            ...(invoice.creditTaken.length > 0
              ? [
                  {
                    label: "Credit from earlier invoices",
                    value: (
                      <CreditUses
                        orgId={orgId}
                        uses={invoice.creditTaken}
                        sign="−"
                        preposition="from"
                      />
                    ),
                  },
                ]
              : []),
            ...invoice.creditNotes.map((note) => ({
              label: `Credit note ${note.creditNoteNumber}`,
              value: (
                <>
                  −{rupees(note.totalPaise)}
                  {note.issuedAt && ` on ${longDay(note.issuedAt)}`}.{" "}
                  <a
                    className={link}
                    href={orgApi(
                      orgId,
                      `billing-account/credit-notes/${note.id}/pdf`,
                    )}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`PDF of credit note ${note.creditNoteNumber}`}
                  >
                    PDF
                  </a>
                </>
              ),
            })),
            ...(typeof invoice.receivedPaise === "number"
              ? [{ label: "Received", value: rupees(invoice.receivedPaise) }]
              : []),
            ...(invoice.creditSent.length > 0
              ? [
                  {
                    label: "Credit sent back by bank transfer",
                    value: invoice.creditSent.map((sent) => (
                      <span key={sent.reference} className="block">
                        {rupees(sent.amountPaise)} on {longDay(sent.sentOn)},
                        reference {sent.reference}
                      </span>
                    )),
                  },
                ]
              : []),
            // It is owed with the rest once the invoice is due again.
            ...(isPayable(invoice.status) && invoice.creditGiven.length > 0
              ? [
                  {
                    label: "Credit already used",
                    value: (
                      <CreditUses
                        orgId={orgId}
                        uses={invoice.creditGiven}
                        sign="+"
                        preposition="on"
                      />
                    ),
                  },
                ]
              : []),
            ...(isPayable(invoice.status)
              ? [
                  {
                    label: "To pay",
                    value: (
                      <strong className="font-semibold">
                        {rupees(invoice.outstandingPaise)}
                      </strong>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </div>
    </Panel>
  );
}

function Details({ invoice }: Readonly<{ invoice: OrgInvoiceDetail }>) {
  const address = [
    invoice.buyerLegalName,
    invoice.buyerAddressLine1,
    invoice.buyerAddressLine2,
    invoice.buyerCity,
    [invoice.buyerRegion, invoice.buyerPostalCode].filter(Boolean).join(" "),
  ].filter(Boolean);
  const covers = invoiceCovers(invoice);
  return (
    <Panel title="Details" padded>
      <KeyValueList
        items={[
          {
            label: "Billed to",
            value: address.length > 1 ? address.join(", ") : "No address yet",
          },
          { label: "GSTIN", value: invoice.buyerGstin ?? "None" },
          ...(covers && invoice.billingCycleStart && invoice.billingCycleEnd
            ? [
                {
                  label: "Covers",
                  value: `${longDay(invoice.billingCycleStart)} to ${longDay(invoice.billingCycleEnd)}`,
                },
              ]
            : []),
          ...(invoice.purchaseOrder
            ? [
                {
                  label: "Purchase order",
                  value: invoice.purchaseOrder.poNumber,
                },
              ]
            : []),
          ...(invoice.contractTerm
            ? [{ label: "Contract", value: termLabel(invoice.contractTerm) }]
            : []),
        ]}
      />
    </Panel>
  );
}

export function InvoicePage({
  orgId,
  invoiceId,
}: Readonly<{ orgId: string; invoiceId: string }>) {
  const { can, orgName } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "billing.read",
    canSponsor: true,
  });
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<"ask" | "cancel" | null>(null);
  const pay = usePayInvoice(orgId);
  const page = useQuery({
    queryKey: invoiceKey(orgId, invoiceId),
    queryFn: () => fetchInvoiceDetail(orgId, invoiceId),
    enabled: allowed,
  });
  const summary = useQuery({
    queryKey: billingKey(orgId),
    queryFn: () => fetchBilling(orgId),
    enabled: allowed && page.data?.status === "DRAFT",
  });
  const org = useQuery({
    queryKey: orgDetailsQueryKey(orgId),
    queryFn: () => fetchOrgDetails(orgId),
    staleTime: 60_000,
  }).data?.organization;
  const invoice = page.data;
  const number = invoice ? invoiceNumberText(invoice.invoiceNumber) : null;
  useSetBreadcrumbLabel(number);

  if (!allowed) return null;

  const base = `/dashboard/organization/${orgId}`;
  const back = { href: `${base}/billing?tab=invoices`, label: "Billing" };
  if (!invoice) {
    return (
      <>
        <DashboardHeader title="Invoice" back={back} />
        <DashboardContent>
          {page.isError ? (
            <ErrorState
              title="We couldn’t load this invoice"
              description={refusalText(page.error)}
              onRetry={() => void page.refetch()}
            />
          ) : (
            <TableSkeleton />
          )}
        </DashboardContent>
      </>
    );
  }

  const pays = can("billing.manage");
  const blocked = payBlockedReason(org?.status);
  const payable = isPayable(invoice.status) && invoice.outstandingPaise > 0;
  const held = summary.data?.invoiceAddressProblem ?? null;

  return (
    <>
      <DashboardHeader
        title={
          invoice.status === "DRAFT" ? "Draft invoice" : `Invoice ${number}`
        }
        back={back}
        meta={
          <>
            <StatusBadge {...invoiceStatusBadge(invoice)} size="sm" />
            {invoice.issuedAt && <span>Sent {longDay(invoice.issuedAt)}</span>}
            {isPayable(invoice.status) && (
              <span>Due {longDay(invoice.dueDate)}</span>
            )}
            {invoice.paidAt && (
              <span>
                {invoice.settledByCreditNote ? "Settled" : "Paid"}{" "}
                <ZonedDay at={invoice.paidAt} />
              </span>
            )}
          </>
        }
        actions={
          <>
            {invoice.status !== "DRAFT" && (
              <Button asChild variant="outline" className="min-h-10">
                <a
                  href={`${invoiceDetailUrl(orgId, invoice.id)}/pdf`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Download PDF
                </a>
              </Button>
            )}
            {invoice.status === "DRAFT" && pays && (
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() => setOpen("cancel")}
              >
                Cancel draft
              </Button>
            )}
            {payable && pays && (
              <Button
                className="min-h-10"
                disabled={pay.isPending || blocked !== null}
                onClick={() => pay.mutate(invoice.id)}
              >
                {pay.isPending
                  ? "Opening…"
                  : `Pay ${rupees(invoice.outstandingPaise)}`}
              </Button>
            )}
          </>
        }
      />
      <DashboardContent>
        {invoice.status === "DRAFT" && (
          <Note
            action={
              held &&
              pays && (
                <Button
                  asChild
                  variant="outline"
                  className="min-h-10 bg-background"
                >
                  <Link href={`${base}/settings/tax`}>Add the address</Link>
                </Button>
              )
            }
          >
            <strong className="font-semibold">Not sent yet.</strong>{" "}
            {held ?? "You can pay it once we’ve checked it and sent it."}
          </Note>
        )}
        {payable && blocked && <Note>{blocked}</Note>}
        <Lines orgId={orgId} invoice={invoice} />
        <Details invoice={invoice} />
        <p className="text-sm text-muted-foreground">
          Something wrong?{" "}
          <button type="button" className={link} onClick={() => setOpen("ask")}>
            Ask us about this invoice
          </button>
        </p>
      </DashboardContent>
      {open === "ask" && (
        <AskUsDialog
          title="Ask about this invoice"
          description="We’ll reply in Help & support."
          subject={
            isDraftNumber(invoice.invoiceNumber)
              ? `Question about the draft invoice of ${rupees(invoice.totalPaise)} from ${orgName}`
              : `Question about invoice ${number} from ${orgName}`
          }
          // A draft takes its number later, so the id is what still finds it then.
          reference={`Invoice id: ${invoice.id}`}
          about={
            can("supportCases.billing.manage")
              ? { organizationId: orgId }
              : null
          }
          fields={[{ key: "question", label: "What looks wrong?" }]}
          onClose={() => setOpen(null)}
        />
      )}
      <ConfirmDialog
        open={open === "cancel"}
        onOpenChange={(next) => setOpen(next ? "cancel" : null)}
        title="Cancel this draft?"
        description={
          invoice.contractId
            ? "The licence period it covers is billed again on the next one."
            : "Its bookings go onto the next invoice instead."
        }
        confirmLabel="Cancel draft"
        cancelLabel="Keep it"
        tone="destructive"
        onConfirm={async () => {
          try {
            await sendJson(invoiceDetailUrl(orgId, invoice.id), "PATCH", {
              status: "CANCELLED",
            });
          } catch (error) {
            throw new Error(refusalText(error));
          }
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: invoicesKey(orgId) }),
            queryClient.invalidateQueries({ queryKey: billingKey(orgId) }),
          ]);
        }}
      />
    </>
  );
}

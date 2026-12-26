"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Blocked, More } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  dayAndMonth,
  daysUntil,
  longDay,
  rupees,
  termLabel,
} from "@/lib/dashboard/org-commerce/days";
import {
  orgApi,
  RefusalError,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import {
  contractAutoRenewLabel,
  contractIsEditable,
} from "@/lib/labels/org-labels";
import { useOrgRole, useRequireOrgAccess } from "../../useOrgRole";
import { AskAboutLicence } from "../AskAboutLicence";
import {
  contractKey,
  contractsKey,
  earlierContracts,
  fetchContract,
  fetchContracts,
  type Contract,
} from "../contract-api";
import {
  howYouPay,
  licenceBillText,
  replacedBy,
  STATE,
} from "../contract-words";
import { ContractInvoices } from "./ContractInvoices";
import { ContractPrograms } from "./ContractPrograms";
import { DraftTerms } from "./DraftTerms";

type Dialog = "start" | "end" | "delete" | null;

function factLine(c: Contract) {
  if (c.status === "DRAFT") return "Nobody can use it until you start it";
  if (c.status !== "ACTIVE") return null;
  if (Date.parse(c.effectiveFrom) > Date.now()) {
    return `Starts on ${longDay(c.effectiveFrom)}`;
  }
  if (!c.effectiveTo) return "No end date";
  const days = daysUntil(c.effectiveTo);
  if (days <= 0) return "Ends today";
  return days === 1 ? "Ends tomorrow" : `Ends in ${days} days`;
}

function TermsList({ contract }: Readonly<{ contract: Contract }>) {
  const po = contract.purchaseOrder;
  const left =
    po?.remainingAmountPaise === undefined
      ? ""
      : `, ${rupees(po.remainingAmountPaise)} left`;
  return (
    <Panel title="Terms" padded>
      <KeyValueList
        items={[
          { label: "Runs from", value: termLabel(contract) },
          { label: "How you pay", value: howYouPay(contract) },
          {
            label: "Purchase order",
            value: po ? `${po.poNumber}${left}` : "None",
          },
          {
            label: "Renews by itself",
            value: contractAutoRenewLabel(contract),
          },
          {
            label: "Signed",
            value: contract.signedAt ? longDay(contract.signedAt) : "Not yet",
          },
        ]}
      />
    </Panel>
  );
}

export default function OrgContractPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; contractId: string }> }>) {
  const { orgId, contractId } = use(params);
  const { can, orgActive, requiresPO } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "contracts.read",
    canSponsor: true,
  });
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [unsaved, setUnsaved] = useState(false);
  const page = useQuery({
    queryKey: contractKey(orgId, contractId),
    queryFn: () => fetchContract(orgId, contractId),
    enabled: allowed,
  });
  const all = useQuery({
    queryKey: contractsKey(orgId),
    queryFn: () => fetchContracts(orgId),
    enabled: allowed,
  });
  const c = page.data?.contract;
  useSetBreadcrumbLabel(c ? termLabel(c) : null);

  if (!allowed) return null;

  const base = `/dashboard/organization/${orgId}`;
  const list = `${base}/contracts`;
  const back = { href: list, label: "Contracts" };

  if (!page.data || !c) {
    return (
      <>
        <DashboardHeader title="Contract" back={back} />
        <DashboardContent>
          {page.isError ? (
            <ErrorState
              title="We couldn’t load this contract"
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

  const manages = can("contracts.manage") && orgActive;
  const url = orgApi(orgId, `contracts/${c.id}`);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: contractsKey(orgId) });
  const change = async (
    method: "PATCH" | "DELETE",
    body?: Record<string, unknown>,
  ) => {
    try {
      await sendJson(url, method, body);
    } catch (error) {
      if (
        error instanceof RefusalError &&
        error.code === "LICENCE_BILL_CHANGED"
      ) {
        await refresh();
      }
      throw new Error(refusalText(error));
    }
  };

  const earlier = earlierContracts(all.data ?? [], c.id);
  const successor = all.data?.find((o) => o.id === c.supersededByContractId);
  const inForce = all.data?.find((o) => o.status === "ACTIVE" && o.id !== c.id);
  const [state, tone] = STATE[c.status];
  // A draft that carries a licence fee is never started by the organisation.
  const licenceDraft =
    c.status === "DRAFT" &&
    (c.billingAccount?.fundingSource === "LICENSE" || c.subscription !== null);
  const fact = licenceDraft ? "Nobody can use it" : factLine(c);
  const { blockers, licenceBill } = page.data;
  const stuck = blockers.livePlaces > 0 || blockers.unpaidInvoices > 0;

  let actions: React.ReactNode = null;
  if (manages && c.status === "ACTIVE") {
    actions = (
      <div className="flex gap-2">
        <Button asChild className="min-h-10 flex-1">
          <Link href={`${list}/${c.id}/renew`}>Renew or change</Link>
        </Button>
        <More
          items={[
            {
              label: "End this contract",
              destructive: true,
              onSelect: () => setDialog("end"),
            },
          ]}
        />
      </div>
    );
  } else if (manages && c.status === "DRAFT") {
    actions = (
      <div className="flex gap-2">
        {!licenceDraft && (
          <Button
            className="min-h-10 flex-1"
            onClick={() => setDialog("start")}
          >
            Start this contract
          </Button>
        )}
        <More
          items={
            c.programs.length === 0
              ? [
                  {
                    label: "Delete this draft",
                    destructive: true,
                    onSelect: () => setDialog("delete"),
                  },
                ]
              : []
          }
        />
      </div>
    );
  }

  return (
    <>
      <DashboardHeader
        title={termLabel(c)}
        back={back}
        meta={
          <>
            <StatusBadge label={state} tone={tone} size="sm" />
            {fact && <span>{fact}</span>}
          </>
        }
        actions={actions}
      />
      <DashboardContent>
        {licenceDraft && manages && (
          <Panel padded>
            <AskAboutLicence
              orgId={orgId}
              text="Only Familiarise sets up a licence, so this draft can’t be started. Delete it and ask us."
            />
          </Panel>
        )}
        {c.status === "DRAFT" && manages && !c.locked && !licenceDraft ? (
          <DraftTerms
            key={c.id}
            orgId={orgId}
            contract={c}
            requiresPO={requiresPO}
            onDirty={setUnsaved}
            onSaved={refresh}
          />
        ) : (
          <TermsList contract={c} />
        )}
        {c.status === "ACTIVE" && manages && c.effectiveTo && (
          <Panel padded>
            <div className="flex items-center gap-4">
              <div className="min-w-0 flex-1">
                <label htmlFor="auto-renew" className="text-sm font-medium">
                  Renew by itself on {dayAndMonth(c.effectiveTo)}
                </label>
                <p className="text-[13px] text-muted-foreground">
                  A new contract starts with the same terms and length.
                </p>
              </div>
              <Switch
                id="auto-renew"
                checked={c.autoRenew}
                onCheckedChange={async (autoRenew) => {
                  try {
                    await change("PATCH", { autoRenew });
                    await refresh();
                    toast({ title: "Saved." });
                  } catch (error) {
                    toast({
                      title: "Not saved",
                      description: (error as Error).message,
                    });
                  }
                }}
              />
            </div>
          </Panel>
        )}
        {contractIsEditable(c.status) && !can("contracts.manage") && (
          <p className="text-sm text-muted-foreground">
            Only an owner can change a contract.
          </p>
        )}
        {/* A draft or ended contract shows these only when it holds any. */}
        {(c.status === "ACTIVE" || c.programs.length > 0) && (
          <ContractPrograms orgId={orgId} contractId={c.id} />
        )}
        {page.data.invoices &&
          (c.status === "ACTIVE" || page.data.invoices.length > 0) && (
            <ContractInvoices
              orgId={orgId}
              invoices={page.data.invoices}
              count={page.data.invoiceCount ?? page.data.invoices.length}
            />
          )}
        {successor && (
          <Panel title="What replaced it">
            <PanelRows>
              <LinkRow
                href={`${list}/${successor.id}`}
                title={termLabel(successor)}
                detail={`Replaced by ${replacedBy(c)}`}
              />
            </PanelRows>
          </Panel>
        )}
        {earlier.length > 0 && (
          <Panel title="Earlier contracts">
            <PanelRows>
              {earlier.map((old) => (
                <LinkRow
                  key={old.id}
                  href={`${list}/${old.id}`}
                  title={termLabel(old)}
                  detail={`Replaced by ${replacedBy(old)}`}
                />
              ))}
            </PanelRows>
          </Panel>
        )}
      </DashboardContent>

      {dialog === "start" && (inForce || unsaved) && (
        <Blocked
          title="You can’t start this contract yet"
          description={
            inForce
              ? "Only one contract can be in force. Renew or change that one, or end it first."
              : "Save your changes first, then start it."
          }
          blockers={
            inForce
              ? [
                  {
                    title: termLabel(inForce),
                    detail: "In force",
                    href: `${list}/${inForce.id}`,
                    link: "Open",
                  },
                ]
              : []
          }
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "start" && !inForce && !unsaved && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title="Start this contract?"
          description="It counts as signed today, and its terms can’t be edited after that. You can create programs on it straight away."
          confirmLabel="Start contract"
          onConfirm={async () => {
            await change("PATCH", {
              status: "ACTIVE",
              signedAt: new Date().toISOString(),
            });
            await refresh();
          }}
        />
      )}
      {dialog === "end" && stuck && (
        <Blocked
          title="You can’t end this contract yet"
          description="Finish these first. Then you can end it, and that can’t be undone."
          blockers={[
            ...(blockers.livePlaces > 0
              ? [
                  {
                    title:
                      blockers.livePlaces === 1
                        ? "1 place is still in use"
                        : `${blockers.livePlaces} places are still in use`,
                    detail:
                      "End the programs, or wait until their periods finish.",
                    href: `${base}/programs`,
                    link: "Programs",
                  },
                ]
              : []),
            ...(blockers.unpaidInvoices > 0
              ? [
                  {
                    title:
                      blockers.unpaidInvoices === 1
                        ? "1 invoice isn’t paid"
                        : `${blockers.unpaidInvoices} invoices aren’t paid`,
                    detail: "Pay what is owed under this contract.",
                    href: `${base}/billing?tab=invoices`,
                    link: "Billing",
                  },
                ]
              : []),
          ]}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "end" && !stuck && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title="End this contract?"
          description="Its programs stop being usable today. Sessions already booked still happen. This can’t be undone."
          confirmLabel="End contract"
          tone="destructive"
          onConfirm={async () => {
            await change("PATCH", {
              status: "TERMINATED",
              ...(licenceBill && { licenceBillPaise: licenceBill.totalPaise }),
            });
            await refresh();
          }}
        >
          {licenceBill && (
            <p className="text-sm font-medium">
              {licenceBillText(licenceBill, "ending")}
            </p>
          )}
        </ConfirmDialog>
      )}
      {dialog === "delete" && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          title="Delete this draft?"
          description="It has no programs or invoices, so nothing else is affected."
          confirmLabel="Delete draft"
          tone="destructive"
          onConfirm={async () => {
            await change("DELETE");
            router.push(list);
            await queryClient.invalidateQueries({
              queryKey: contractsKey(orgId),
              refetchType: "none",
            });
          }}
        />
      )}
    </>
  );
}

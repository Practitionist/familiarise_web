"use client";

import { useRouter } from "next/navigation";
import { use, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { Choice, Tick } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { useToast } from "@/hooks/use-toast";
import {
  dayStart,
  longDay,
  termLabel,
  todayKey,
} from "@/lib/dashboard/org-commerce/days";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { useOrgRole, useRequireOrgAccess } from "../../../useOrgRole";
import {
  contractKey,
  contractsKey,
  fetchContract,
  type Contract,
} from "../../contract-api";
import {
  readTerms,
  renewalTerms,
  termsOf,
  type Terms,
} from "../../contract-form";
import { programCount } from "../../contract-words";
import { LicenceFields, TermsFields } from "../../TermsFields";

type Reason = "RENEWAL" | "AMENDMENT";

const answered = z.object({ contract: z.object({ id: z.string() }) });

const startTerms = (c: Contract, reason: Reason): Terms =>
  reason === "RENEWAL" ? renewalTerms(c) : { ...termsOf(c), from: todayKey() };

/** This contract beside the one that takes over. */
function WhatHappens({
  contract,
  terms,
  reason,
}: Readonly<{ contract: Contract; terms: Terms; reason: Reason }>) {
  const from = dayStart(terms.from);
  const to = terms.to ? dayStart(terms.to) : null;
  const oldEnd = contract.effectiveTo
    ? longDay(contract.effectiveTo)
    : "No end date";
  const rows = [
    ["Ends", "Today", to ? longDay(to.toISOString()) : "No end date"],
    ["Programs", "None from today", programCount(contract.programs.length)],
    ["Invoices already sent", "Stay here", "New ones are under it"],
  ];
  const waits = from !== null && from.getTime() > Date.now();
  return (
    <>
      <Panel title="What happens">
        <table className="w-full text-left text-[13px] sm:text-sm">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              <th className="px-4 py-2 font-medium sm:px-5">
                <span className="sr-only">What</span>
              </th>
              <th className="py-2 pr-4 font-medium">This contract</th>
              <th className="py-2 pr-4 font-medium">New contract</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map(([label, now, next]) => (
              <tr key={label}>
                <th className="px-4 py-2.5 font-normal text-muted-foreground sm:px-5">
                  {label}
                </th>
                <td className="py-2.5 pr-4">{now}</td>
                <td className="py-2.5 pr-4 font-medium">{next}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      {waits && (
        <Note>
          <strong className="font-semibold">
            Nobody can book on your programs from today until{" "}
            {longDay(from.toISOString())}.
          </strong>{" "}
          This contract stops as soon as you save.
          {reason === "RENEWAL" &&
            ` To carry on without a break until ${oldEnd}, go back and turn on “Renew by itself” instead.`}
        </Note>
      )}
    </>
  );
}

function RenewForm({
  orgId,
  contract,
  requiresPO,
}: Readonly<{ orgId: string; contract: Contract; requiresPO: boolean }>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // A contract with no end has nothing to renew from, only terms to change.
  const renewable = contract.effectiveTo !== null;
  const [reason, setReason] = useState<Reason>(
    renewable ? "RENEWAL" : "AMENDMENT",
  );
  const [terms, setTerms] = useState(() => startTerms(contract, reason));
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const funding = contract.billingAccount?.fundingSource ?? null;
  const page = `/dashboard/organization/${orgId}/contracts/${contract.id}`;

  const onChange = (change: Partial<Terms>) => {
    setTerms((t) => ({ ...t, ...change }));
    setTouched(true);
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const was = termsOf(contract);
    const amount = terms.model === "FLAT_FEE" ? terms.fee : terms.rate;
    if (
      funding === "LICENSE" &&
      (terms.model !== was.model || terms.cycle !== was.cycle) &&
      !amount.trim()
    ) {
      return setError(
        "Enter the fee when you change how the licence is charged.",
      );
    }
    const read = readTerms(terms, funding);
    if ("error" in read) return setError(read.error);
    setSaving(true);
    setError(null);
    const { effectiveTo, ...fields } = read.fields;
    // A change that keeps the old end sends none, so the stored time is kept.
    const keepsEnd = reason === "AMENDMENT" && terms.to === was.to;
    try {
      const answer = await sendJson(
        orgApi(orgId, `contracts/${contract.id}/supersede`),
        "POST",
        {
          reason,
          ...fields,
          ...(!keepsEnd && { effectiveTo }),
          ...(terms.po !== was.po && { purchaseOrderId: terms.po || null }),
        },
      );
      setTouched(false);
      toast({
        title: reason === "RENEWAL" ? "Renewed." : "The new terms are saved.",
      });
      const saved = answered.safeParse(answer);
      router.push(
        saved.success
          ? `/dashboard/organization/${orgId}/contracts/${saved.data.contract.id}`
          : page,
      );
      await queryClient.invalidateQueries({ queryKey: contractsKey(orgId) });
    } catch (error_) {
      setError(refusalText(error_));
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-6" noValidate>
      <p className="text-sm text-muted-foreground">
        A signed contract isn’t edited. A new one takes over, and this one is
        kept for your records. Your programs and everyone on them move across.
      </p>
      <Panel title="What do you want to do?" padded>
        <Choice
          legend="What do you want to do?"
          hideLegend
          value={reason}
          onChange={(next) => {
            setReason(next);
            setTerms(startTerms(contract, next));
            setTouched(true);
            setError(null);
          }}
          options={[
            {
              value: "RENEWAL",
              title: "Renew it for another term",
              detail: contract.effectiveTo
                ? `The new contract starts when this one ends, on ${longDay(contract.effectiveTo)}.`
                : "This contract has no end, so there is nothing to renew.",
              disabled: !renewable,
            },
            {
              value: "AMENDMENT",
              title: "Change the terms now",
              detail: "The new contract starts today and this one stops.",
            },
          ]}
        />
      </Panel>
      <Panel title="New terms" padded>
        <div className="space-y-4">
          <TermsFields
            orgId={orgId}
            terms={terms}
            onChange={onChange}
            funding={funding}
            requiresPO={requiresPO}
          />
          {funding === "LICENSE" && (
            <LicenceFields terms={terms} onChange={onChange} />
          )}
          <Tick
            label="Renew by itself when it ends"
            checked={terms.autoRenew}
            onChange={(autoRenew) => onChange({ autoRenew })}
          />
        </div>
      </Panel>
      <WhatHappens contract={contract} terms={terms} reason={reason} />
      {error && <Note tone="error">{error}</Note>}
      <SettingsSaveBar
        pinned
        guardLeave
        unsaved={touched}
        isSaving={saving}
        saveLabel={reason === "RENEWAL" ? "Renew contract" : "Change terms now"}
        resetLabel="Cancel"
        onReset={() => router.push(page)}
      />
    </form>
  );
}

export default function RenewContractPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; contractId: string }> }>) {
  const { orgId, contractId } = use(params);
  const { orgActive, requiresPO } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "contracts.manage",
    canSponsor: true,
  });
  const found = useQuery({
    queryKey: contractKey(orgId, contractId),
    queryFn: () => fetchContract(orgId, contractId),
    enabled: allowed,
  });
  const contract = found.data?.contract;
  useSetBreadcrumbLabel(contract ? termLabel(contract) : null);

  if (!allowed) return null;

  const body = () => {
    if (found.isError) {
      return (
        <ErrorState
          title="We couldn’t load this contract"
          onRetry={() => void found.refetch()}
        />
      );
    }
    if (!contract) return <PanelSkeleton />;
    if (contract.status !== "ACTIVE" || !orgActive) {
      return (
        <Note>
          {orgActive
            ? "Only a contract in force can be renewed or changed."
            : "Contracts can be changed once the organisation is active."}
        </Note>
      );
    }
    return (
      <RenewForm orgId={orgId} contract={contract} requiresPO={requiresPO} />
    );
  };

  return (
    <>
      <DashboardHeader
        title="Renew or change"
        description={contract ? termLabel(contract) : undefined}
        back={{
          href: `/dashboard/organization/${orgId}/contracts/${contractId}`,
          label: "The contract",
        }}
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}

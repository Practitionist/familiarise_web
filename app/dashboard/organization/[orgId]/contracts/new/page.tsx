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
import { useToast } from "@/hooks/use-toast";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { useOrgRole, useRequireOrgAccess } from "../../useOrgRole";
import {
  contractsKey,
  fetchBillingAccount,
  fetchContracts,
} from "../contract-api";
import { AskAboutLicence } from "../AskAboutLicence";
import { emptyTerms, readTerms, type Terms } from "../contract-form";
import { TermsFields } from "../TermsFields";

const created = z.object({ contract: z.object({ id: z.string() }) });

export default function NewContractPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = use(params);
  const { orgActive, requiresPO } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "contracts.manage",
    canSponsor: true,
  });
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [terms, setTerms] = useState<Terms>(emptyTerms);
  const [start, setStart] = useState<"ACTIVE" | "DRAFT" | null>(null);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const account = useQuery({
    queryKey: ["org-contracts", orgId, "billing-account"],
    queryFn: () => fetchBillingAccount(orgId),
    enabled: allowed,
  });
  const contracts = useQuery({
    queryKey: contractsKey(orgId),
    queryFn: () => fetchContracts(orgId),
    enabled: allowed,
  });

  if (!allowed) return null;

  const list = `/dashboard/organization/${orgId}/contracts`;
  const funding = account.data?.fundingSource ?? null;
  // Only one contract can be in force, so a second one is kept as a draft.
  const hasActive = contracts.data?.some((c) => c.status === "ACTIVE") ?? false;
  const status = start ?? (hasActive ? "DRAFT" : "ACTIVE");

  const onChange = (change: Partial<Terms>) => {
    setTerms((t) => ({ ...t, ...change }));
    setTouched(true);
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!account.data) return;
    const read = readTerms(terms, funding);
    if (!read.ok) return setError(read.error);
    setSaving(true);
    setError(null);
    try {
      const answer = await sendJson(orgApi(orgId, "contracts"), "POST", {
        billingAccountId: account.data.id,
        status,
        ...(terms.po && { purchaseOrderId: terms.po }),
        ...read.fields,
      });
      setTouched(false);
      toast({ title: "Contract saved." });
      const saved = created.safeParse(answer);
      router.push(saved.success ? `${list}/${saved.data.contract.id}` : list);
      await queryClient.invalidateQueries({ queryKey: contractsKey(orgId) });
    } catch (error_) {
      setError(refusalText(error_));
      setSaving(false);
    }
  };

  const body = () => {
    if (account.isError || contracts.isError) {
      return (
        <ErrorState
          title="We couldn’t load what a contract needs"
          description="Nothing was saved. Try again."
          onRetry={() => {
            void account.refetch();
            void contracts.refetch();
          }}
        />
      );
    }
    if (!account.data || !contracts.data) return <PanelSkeleton />;
    if (!orgActive) {
      return (
        <Note>Contracts can be created once the organisation is active.</Note>
      );
    }
    if (funding === "LICENSE") {
      return (
        <Panel title="Your licence" padded>
          <AskAboutLicence
            orgId={orgId}
            text="Only Familiarise sets up a licence and its fee. Ask us, and we’ll add the contract."
          />
        </Panel>
      );
    }
    return (
      <form onSubmit={(e) => void submit(e)} className="space-y-6" noValidate>
        <Panel title="Terms" padded>
          <TermsFields
            orgId={orgId}
            terms={terms}
            onChange={onChange}
            funding={funding}
            requiresPO={requiresPO}
          />
        </Panel>
        <Panel padded>
          <Tick
            label="Renew by itself when it ends"
            detail="A new contract starts with the same terms and length."
            checked={terms.autoRenew}
            onChange={(autoRenew) => onChange({ autoRenew })}
          />
        </Panel>
        <Panel title="When does it start?" padded>
          <Choice
            legend="When does it start?"
            hideLegend
            value={status}
            onChange={(v) => {
              setStart(v);
              setTouched(true);
            }}
            options={[
              {
                value: "ACTIVE",
                title: "Start it now",
                detail: hasActive
                  ? "You already have a contract in force. Renew or change that one instead."
                  : "You can create programs straight away. The terms can’t be edited afterwards, only replaced.",
                disabled: hasActive,
              },
              {
                value: "DRAFT",
                title: "Save it as a draft",
                detail: "Check it first. Nobody can use it yet.",
              },
            ]}
          />
        </Panel>
        {error && <Note tone="error">{error}</Note>}
        <SettingsSaveBar
          pinned
          guardLeave
          unsaved={touched}
          isSaving={saving}
          saveLabel="Save contract"
          resetLabel="Cancel"
          onReset={() => router.push(list)}
        />
      </form>
    );
  };

  return (
    <>
      <DashboardHeader
        title="New contract"
        description="Programs need a contract before anyone can use them."
        back={{ href: list, label: "Contracts" }}
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}

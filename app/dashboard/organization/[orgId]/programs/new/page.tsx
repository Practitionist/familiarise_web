"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { SelectField, TextField } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { Button } from "@/components/ui/button";
import { termLabel } from "@/lib/dashboard/org-commerce/days";
import {
  getJson,
  orgApi,
  RefusalError,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { useOrgRole, useRequireOrgAccess } from "../../useOrgRole";
import { fetchPrograms, programsKey } from "../program-api";
import {
  createBody,
  emptyForm,
  isUnlimited,
  overOf,
  readRules,
  type RuleForm,
} from "../program-form";
import {
  coversWords,
  givesShort,
  PLAN_WORDS,
  listOf,
} from "../program-words";
import { RuleFields } from "../RuleFields";

const contracts = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      effectiveFrom: z.string(),
      effectiveTo: z.string().nullable(),
    }),
  ),
});

const THEN = {
  BLOCK: "booking stops",
  CHARGE_ORG: "the organisation pays for more",
  CHARGE_MEMBER: "the member pays for more",
};

function Reading({ form }: Readonly<{ form: RuleForm }>) {
  return (
    <Panel title="How it will read" padded>
      <p className="text-sm">
        Each person gets{" "}
        <strong className="font-semibold">
          {isUnlimited(form)
            ? "as many sessions as they need"
            : givesShort(form)}
        </strong>
        : {coversWords(form.covers)}.
        {!isUnlimited(form) && (
          <>
            {" "}
            After that,{" "}
            <strong className="font-semibold">
              {THEN[overOf(form, null)]}
            </strong>{" "}
            until it starts again.
          </>
        )}
      </p>
    </Panel>
  );
}

export default function NewProgramPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = use(params);
  const { fundingSource, orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "programs.manage",
    canSponsor: true,
  });
  const router = useRouter();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<RuleForm>(emptyForm);
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState("");
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overlapRefused, setOverlapRefused] = useState(false);

  const active = useQuery({
    queryKey: ["org-contracts-active", orgId],
    queryFn: () => getJson(orgApi(orgId, "contracts?status=ACTIVE"), contracts),
    enabled: allowed,
  });
  const programs = useQuery({
    queryKey: programsKey(orgId),
    queryFn: () => fetchPrograms(orgId),
    enabled: allowed,
  });

  if (!allowed) return null;

  const list = `/dashboard/organization/${orgId}/programs`;
  const header = (
    <DashboardHeader
      title="New program"
      description="Decide what people get. You add the people afterwards."
      back={{ href: list, label: "Programs" }}
    />
  );
  const options = active.data?.data ?? [];
  const contractId = chosen || (options.length === 1 ? options[0].id : "");

  if (!active.data || options.length === 0 || !orgActive) {
    let body = <PanelSkeleton />;
    if (active.isError) {
      body = (
        <ErrorState
          title="We couldn’t load your contracts"
          description="A program needs a contract, so it can’t be created right now."
          onRetry={() => void active.refetch()}
        />
      );
    } else if (active.data) {
      body = (
        <Panel>
          <EmptyState
            className="px-5"
            title={
              orgActive
                ? "You need a contract in force first"
                : "Programs can be created once the organisation is active"
            }
            action={
              <Button asChild variant="outline" className="min-h-10">
                <Link href={`/dashboard/organization/${orgId}/contracts`}>
                  See contracts
                </Link>
              </Button>
            }
          />
        </Panel>
      );
    }
    return (
      <>
        {header}
        <DashboardContent>{body}</DashboardContent>
      </>
    );
  }

  const siblings = (programs.data ?? []).filter(
    (p) =>
      p.contractId === contractId &&
      p.status === "ACTIVE" &&
      !p.archivedAt &&
      (p.coveredPlanTypes.length === 0 ||
        p.coveredPlanTypes.some((t) => form.covers.includes(t))),
  );
  const shared = form.covers.filter((t) =>
    siblings.some(
      (p) => !p.coveredPlanTypes.length || p.coveredPlanTypes.includes(t),
    ),
  );
  const overlaps = siblings.length > 0 || overlapRefused;

  const edit = (change: Partial<RuleForm>) => {
    setForm((f) => ({ ...f, ...change }));
    setTouched(true);
    setOverlapRefused(false);
    setError(null);
  };

  const create = async (forceOverlap: boolean) => {
    if (name.trim().length < 2) {
      return setError("Give the program a name of at least 2 letters.");
    }
    if (!contractId) return setError("Choose the contract it belongs to.");
    const read = readRules(form, fundingSource);
    if (!read.ok) return setError(read.error);
    setSaving(true);
    setError(null);
    try {
      await sendJson(
        orgApi(orgId, "programs"),
        "POST",
        createBody(form, read, {
          name: name.trim(),
          contractId,
          forceOverlap,
        }),
      );
      setTouched(false);
      await queryClient.invalidateQueries({ queryKey: programsKey(orgId) });
      router.push(list);
    } catch (error_) {
      setSaving(false);
      if (
        error_ instanceof RefusalError &&
        error_.code === "PROGRAM_COVERAGE_OVERLAP"
      ) {
        setOverlapRefused(true);
        return;
      }
      setError(refusalText(error_));
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void create(false);
  };

  return (
    <>
      {header}
      <DashboardContent>
        <form
          onSubmit={submit}
          className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]"
          noValidate
        >
          <div className="min-w-0 space-y-6">
            <Panel title="1. Name and contract" padded>
              <div className="space-y-4">
                <TextField
                  label="Name"
                  placeholder="For example, Mentorship for new managers"
                  hint="Members see this name."
                  value={name}
                  onChange={(v) => {
                    setName(v);
                    setTouched(true);
                    setError(null);
                  }}
                />
                <SelectField
                  label="Contract"
                  hint="It decides how you pay."
                  value={contractId}
                  onChange={(v) => {
                    setChosen(v);
                    setOverlapRefused(false);
                  }}
                  options={options.map((c) => ({
                    value: c.id,
                    label: termLabel(c),
                  }))}
                />
              </div>
            </Panel>
            <Panel title="2. What people get" padded>
              <RuleFields form={form} onChange={edit} funding={fundingSource} />
            </Panel>
            {overlaps && (
              <Note
                action={
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-10"
                    disabled={saving}
                    onClick={() => void create(true)}
                  >
                    Create it anyway
                  </Button>
                }
              >
                <strong className="font-semibold">
                  {siblings.length
                    ? `${listOf(siblings.map((p) => p.name))} already ${siblings.length === 1 ? "covers" : "cover"} ${listOf(shared.map((t) => PLAN_WORDS[t])) || "some of this"}`
                    : "Another program already covers some of this"}
                </strong>{" "}
                on this contract. If someone is on both, we can’t promise which
                one a booking uses.
              </Note>
            )}
            {error && <Note tone="error">{error}</Note>}
            <SettingsSaveBar
              pinned
              guardLeave
              unsaved={touched}
              isSaving={saving}
              saveLabel="Create program"
              resetLabel="Cancel"
              onReset={() => router.push(list)}
            />
          </div>
          <div className="min-w-0">
            <Reading form={form} />
          </div>
        </form>
      </DashboardContent>
    </>
  );
}

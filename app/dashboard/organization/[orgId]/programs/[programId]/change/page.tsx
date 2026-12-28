"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FundingSource } from "@prisma/client";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField, Tick } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { useOrgRole, useRequireOrgAccess } from "../../../useOrgRole";
import {
  fetchProgram,
  fetchRoster,
  isEnded,
  isOnIt,
  programKey,
  programsKey,
  rosterKey,
  type ProgramDetail,
} from "../../program-api";
import {
  editBody,
  formOf,
  readRules,
  replaceBody,
  type RuleForm,
} from "../../program-form";
import { peopleCount, ruleRows } from "../../program-words";
import { RuleFields } from "../../RuleFields";

/** The rules that differ, before and after. */
function Differences({
  before,
  after,
}: Readonly<{ before: RuleForm; after: RuleForm }>) {
  const was = new Map(ruleRows(before).map((r) => [r.label, r.value]));
  const will = new Map(ruleRows(after).map((r) => [r.label, r.value]));
  const changed = [...new Set([...was.keys(), ...will.keys()])].filter(
    (label) => was.get(label) !== will.get(label),
  );
  return (
    <Panel title="What changes">
      {changed.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
          Nothing is different yet.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {changed.map((label) => (
            <li key={label} className="px-4 py-3 text-sm sm:px-5">
              <p className="text-muted-foreground">{label}</p>
              <p>
                <span className="sr-only">Now: </span>
                <s className="text-muted-foreground">
                  {was.get(label) ?? "Not set"}
                </s>
              </p>
              <p className="font-medium">
                <span className="sr-only">From today: </span>
                {will.get(label) ?? "Not set"}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ChangeForm({
  orgId,
  program,
  onIt,
  funding,
}: Readonly<{
  orgId: string;
  program: ProgramDetail;
  onIt: number;
  funding: FundingSource | null;
}>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [saved] = useState(() => formOf(program));
  const [form, setForm] = useState(saved);
  const [name, setName] = useState(program.name);
  const [move, setMove] = useState(true);
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const page = `/dashboard/organization/${orgId}/programs/${program.id}`;
  // A program in use is never rewritten: it ends and a new one starts.
  const replaces = program.locked;
  const touched =
    !done &&
    (name !== program.name || JSON.stringify(form) !== JSON.stringify(saved));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (name.trim().length < 2) {
      return setError("Give the program a name of at least 2 letters.");
    }
    const read = readRules(form, funding);
    if (!read.ok) return setError(read.error);
    setSaving(true);
    setError(null);
    const url = orgApi(orgId, `programs/${program.id}`);
    try {
      if (replaces) {
        await sendJson(
          `${url}/supersede`,
          "POST",
          replaceBody(form, read, name.trim(), move),
        );
        toast({
          title: move
            ? `The new rules are in use. ${peopleCount(onIt)} moved.`
            : "The new rules are in use.",
        });
      } else {
        await sendJson(
          url,
          "PATCH",
          editBody(form, read, program, name.trim()),
        );
        toast({ title: "Saved." });
      }
      setDone(true);
      // The old program has ended, so a replacement is found on the list.
      router.push(
        replaces ? `/dashboard/organization/${orgId}/programs` : page,
      );
      await queryClient.invalidateQueries({ queryKey: programsKey(orgId) });
    } catch (error_) {
      setError(refusalText(error_));
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]"
      noValidate
    >
      <div className="min-w-0 space-y-6">
        <p className="text-sm text-muted-foreground">
          {replaces
            ? "People have already been added to this program, so its rules can’t be edited in place. We end it and start a new one with your changes, today. Past bookings and invoices stay as they were."
            : "Nobody has been added yet, so you can edit it as it is."}
          {replaces &&
            program.status === "PAUSED" &&
            " The new program starts in use, not paused."}
        </p>
        <Panel title={replaces ? "New rules" : "Rules"} padded>
          <div className="space-y-6">
            <TextField label="Name" value={name} onChange={setName} />
            <RuleFields
              form={form}
              onChange={(change) => {
                setForm((f) => ({ ...f, ...change }));
                setError(null);
              }}
              funding={funding}
              typeFixed
              cycleFixed={!replaces}
            />
          </div>
        </Panel>
        {replaces && onIt > 0 && (
          <Panel title="People" padded>
            <Tick
              checked={move}
              onChange={setMove}
              label={
                onIt === 1
                  ? "Move 1 person to the new rules"
                  : `Move all ${onIt} people to the new rules`
              }
              detail="If you leave this off, they lose their place when the old program ends."
            />
          </Panel>
        )}
        {error && <Note tone="error">{error}</Note>}
        <SettingsSaveBar
          pinned
          guardLeave
          unsaved={touched}
          isSaving={saving}
          saveLabel={replaces ? "Start the new rules" : "Save changes"}
          resetLabel="Cancel"
          onReset={() => router.push(page)}
        />
      </div>
      <div className="min-w-0">
        <Differences before={saved} after={form} />
      </div>
    </form>
  );
}

export default function ChangeProgramPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; programId: string }> }>) {
  const { orgId, programId } = use(params);
  const { fundingSource, orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "programs.manage",
    canSponsor: true,
  });
  const program = useQuery({
    queryKey: programKey(orgId, programId),
    queryFn: () => fetchProgram(orgId, programId),
    enabled: allowed,
  });
  const roster = useQuery({
    queryKey: rosterKey(orgId, programId),
    queryFn: () => fetchRoster(orgId, programId),
    enabled: allowed,
  });
  useSetBreadcrumbLabel(program.data?.name);

  if (!allowed) return null;

  const page = `/dashboard/organization/${orgId}/programs/${programId}`;
  const p = program.data;

  const body = () => {
    if (program.isError || roster.isError) {
      return (
        <ErrorState
          title="We couldn’t load this program"
          onRetry={() => {
            void program.refetch();
            void roster.refetch();
          }}
        />
      );
    }
    if (!p || !roster.data) return <PanelSkeleton />;
    if (isEnded(p) || !orgActive) {
      return (
        <Note
          action={
            <Button asChild variant="outline" className="min-h-10">
              <Link href={page}>Back to the program</Link>
            </Button>
          }
        >
          {isEnded(p)
            ? "This program has ended, so it can’t be changed."
            : "Programs can be changed once the organisation is active."}
        </Note>
      );
    }
    return (
      <ChangeForm
        orgId={orgId}
        program={p}
        onIt={roster.data.filter((a) => isOnIt(a)).length}
        funding={fundingSource}
      />
    );
  };

  return (
    <>
      <DashboardHeader
        title="Change what it gives"
        description={p?.name}
        back={{ href: page, label: p?.name ?? "The program" }}
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}

"use client";

/**
 * Data permissions: what members agreed to about their data. Only the member
 * gives or takes back consent; an operator notes that they asked to stop.
 */
import { use, useId, useState } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Refreshing } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { PURPOSE_CODE_META } from "@/lib/compliance/purpose-codes";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import { getInitials } from "@/utils/formatting";

import { ActivityLogTabs } from "../../PageTabs";
import { useOrgRole, useRequireOrgAccess } from "../../useOrgRole";

const PAGE_SIZE = 20;

const Register = z.object({
  total: z.number(),
  data: z.array(
    z.object({
      id: z.string(),
      userId: z.string(),
      purposeCodes: z.array(z.string()),
      grantedAt: z.string(),
      withdrawnAt: z.string().nullable(),
      member: z
        .object({ name: z.string().nullable(), email: z.string() })
        .nullable(),
      askedAt: z.string().nullable(),
    }),
  ),
});
type Consent = z.infer<typeof Register>["data"][number];

/** A stored code from before the taxonomy still shows as itself. */
const purposeLabel = (code: string) =>
  Object.entries(PURPOSE_CODE_META).find(([key]) => key === code)?.[1].label ??
  code;

function NoteRequest({
  orgId,
  consent,
  name,
}: Readonly<{ orgId: string; consent: Consent; name: string }>) {
  const [purpose, setPurpose] = useState(consent.purposeCodes[0] ?? "");
  const [reason, setReason] = useState("");
  const id = useId();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // A failure is thrown to the dialog, which shows it.
  const note = useMutation({
    mutationFn: async () => {
      const res = await fetch(
        `/api/organizations/${orgId}/consent/withdrawal-requests`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userId: consent.userId,
            purposeCode: purpose,
            reason: reason.trim() || undefined,
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? "Couldn’t note that");
    },
    onSuccess: () => {
      toast({ title: `Noted. ${name} will see it.` });
      void queryClient.invalidateQueries({ queryKey: ["org-consents", orgId] });
    },
  });

  return (
    <ConfirmDialog
      title={`Note that ${name} asked to stop?`}
      description="Nothing is taken back yet. They see the request in their own settings and decide."
      confirmLabel="Note it"
      onOpenChange={(open) => {
        if (open) return;
        setPurpose(consent.purposeCodes[0] ?? "");
        setReason("");
      }}
      onConfirm={async () => {
        await note.mutateAsync();
      }}
      trigger={
        <Button
          variant="outline"
          className="min-h-10"
          aria-label={`Note a request from ${name}`}
        >
          Note a request
        </Button>
      }
    >
      {consent.purposeCodes.length > 1 && (
        <div className="space-y-1.5">
          <Label id={`${id}-purpose`}>What should stop?</Label>
          <RadioGroup
            value={purpose}
            onValueChange={setPurpose}
            aria-labelledby={`${id}-purpose`}
          >
            {consent.purposeCodes.map((code) => (
              <div key={code} className="flex min-h-10 items-center gap-2">
                <RadioGroupItem id={`${id}-${code}`} value={code} />
                <Label htmlFor={`${id}-${code}`} className="font-normal">
                  {purposeLabel(code)}
                </Label>
              </div>
            ))}
          </RadioGroup>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-reason`}>
          What did they ask for? (optional)
        </Label>
        <Textarea
          id={`${id}-reason`}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          rows={3}
        />
        <p className="text-xs text-muted-foreground">
          This is kept in the activity log.
        </p>
      </div>
    </ConfirmDialog>
  );
}

function ConsentRow({
  orgId,
  consent,
  canNote,
}: Readonly<{ orgId: string; consent: Consent; canNote: boolean }>) {
  const name =
    consent.member?.name ?? consent.member?.email ?? "A former member";
  const taken = consent.withdrawnAt;
  let status = null;
  if (taken) {
    status = <StatusBadge label="Taken back" tone="neutral" size="sm" />;
  } else if (consent.askedAt) {
    status = (
      <StatusBadge
        label={`Asked to stop, ${longDay(consent.askedAt)}`}
        tone="caution"
        size="sm"
      />
    );
  }
  return (
    <PanelRow
      leading={
        <Avatar className="h-9 w-9" aria-hidden>
          <AvatarFallback className="text-xs">
            {getInitials(name)}
          </AvatarFallback>
        </Avatar>
      }
      title={name}
      detail={[
        consent.purposeCodes.map(purposeLabel).join(", "),
        `Agreed ${longDay(consent.grantedAt)}`,
        taken && `taken back ${longDay(taken)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      status={status}
      actions={
        canNote &&
        !taken &&
        !consent.askedAt &&
        consent.member && (
          <NoteRequest orgId={orgId} consent={consent} name={name} />
        )
      }
    />
  );
}

export default function ConsentPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = use(params);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "consent.read",
  });
  const { can } = useOrgRole(orgId);
  const [search, setSearch] = useState("");
  const [show, setShow] = useState<"true" | "false">("true");
  const [page, setPage] = useState(1);

  const query = new URLSearchParams({
    page: String(page),
    limit: String(PAGE_SIZE),
    active: show,
    ...(search.trim() && { q: search.trim() }),
  }).toString();
  const consents = useQuery({
    queryKey: ["org-consents", orgId, query],
    queryFn: async () => {
      const res = await fetch(`/api/organizations/${orgId}/consent?${query}`);
      if (!res.ok) throw new Error("Failed to load consent");
      return Register.parse(await res.json());
    },
    enabled: allowed,
    placeholderData: keepPreviousData,
  });

  if (!allowed) return null;

  const data = consents.data;
  const list = () => {
    if (consents.isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load data permissions"
          description="This doesn’t mean nobody has agreed. Check your connection and try again."
          onRetry={() => void consents.refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    if (data.data.length === 0) {
      if (search.trim()) return <NoResults title="Nobody by that name" />;
      return (
        <EmptyState
          className="px-5"
          title={show === "true" ? "Nobody yet" : "Nothing taken back"}
          description={
            show === "true"
              ? "What members agree to shows here once they join."
              : "Consent that a member takes back is listed here."
          }
        />
      );
    }
    return (
      <Refreshing when={consents.isPlaceholderData}>
        <PanelRows>
          {data.data.map((consent) => (
            <ConsentRow
              key={consent.id}
              orgId={orgId}
              consent={consent}
              canNote={can("consent.requestWithdrawal")}
            />
          ))}
        </PanelRows>
      </Refreshing>
    );
  };

  return (
    <>
      <DashboardHeader
        title="Activity log"
        description="What members agreed to about their data."
      />
      <ActivityLogTabs orgId={orgId} current="consent" />
      <DashboardContent>
        <p className="text-sm text-muted-foreground">
          Only the member can agree or take it back, in their own settings. If
          someone asks you to stop, note it here and they’ll see it beside their
          choice.
        </p>
        <Panel
          title={show === "true" ? "Agreed" : "Taken back"}
          count={data?.total}
        >
          <FilterBar
            className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10 [&_input]:min-h-10"
            search={{
              label: "Search by name or email",
              value: search,
              onChange: (v) => {
                setSearch(v);
                setPage(1);
              },
            }}
            selects={[
              {
                key: "show",
                label: "Show",
                value: show,
                options: [
                  { value: "true", label: "Agreed" },
                  { value: "false", label: "Taken back" },
                ],
                onChange: (v) => {
                  setShow(v === "false" ? "false" : "true");
                  setPage(1);
                },
              },
            ]}
          />
          {list()}
          {data && data.total > PAGE_SIZE && (
            <TablePagination
              className="border-t border-border px-4 py-3 sm:px-5"
              page={page}
              pageSize={PAGE_SIZE}
              total={data.total}
              onPageChange={setPage}
            />
          )}
        </Panel>
        <p className="text-sm text-muted-foreground">
          We keep these records for 7 years.
        </p>
      </DashboardContent>
    </>
  );
}

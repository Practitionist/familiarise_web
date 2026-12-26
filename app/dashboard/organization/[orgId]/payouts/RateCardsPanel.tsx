"use client";

/**
 * Payouts › Shares: how each booking is shared, and what it was before. A share
 * for one kind of session is offered only while the server uses them.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { SelectField, TextField } from "@/components/dashboard/form/fields";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import { useRerenderAfter } from "@/hooks/useRerenderAfter";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import {
  getJson,
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { FormDialog } from "../settings/parts";
import { payoutsKey, refreshPayouts } from "./payout-api";

const split = z.object({
  platformBps: z.number(),
  orgBps: z.number(),
  expertBps: z.number(),
});
type Split = z.output<typeof split>;

const card = split.extend({
  id: z.string(),
  planType: z
    .enum(["CONSULTATION", "MENTORSHIP", "WEBINAR", "CLASS"])
    .nullable(),
  planId: z.string().nullable(),
  effectiveFrom: z.string(),
  effectiveTo: z.string().nullable(),
});
type Card = z.output<typeof card>;

const sharesSchema = z.object({
  data: z.array(card),
  standard: split,
  scopedInUse: z.boolean(),
});

const EVERY = "ALL";
const KINDS: Record<NonNullable<Card["planType"]>, string> = {
  CONSULTATION: "One-to-one calls",
  MENTORSHIP: "Mentorships",
  WEBINAR: "Webinars",
  CLASS: "Classes",
};

const percent = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;
const inWords = (s: Split, orgName: string) =>
  `Familiarise ${percent(s.platformBps)}, ${orgName} ${percent(s.orgBps)}, the expert ${percent(s.expertBps)}`;

/** The three shares as one bar; the words under it say the same. */
export function SplitBar({
  shares,
  orgName,
}: Readonly<{ shares: Split; orgName: string }>) {
  const words = inWords(shares, orgName);
  const parts = [
    { bps: shares.platformBps, className: "bg-foreground/15" },
    { bps: shares.orgBps, className: "bg-foreground/35" },
    { bps: shares.expertBps, className: "bg-foreground text-background" },
  ];
  return (
    <div>
      <div
        role="img"
        aria-label={words}
        className="flex h-9 overflow-hidden rounded-lg text-xs font-semibold tabular-nums"
      >
        {parts
          .filter((p) => p.bps > 0)
          .map((p) => (
            <span
              key={p.className}
              className={`grid min-w-0 place-items-center overflow-hidden ${p.className}`}
              style={{ width: `${p.bps / 100}%` }}
            >
              {/* A sliver has no room for its number. */}
              {p.bps >= 700 && percent(p.bps)}
            </span>
          ))}
      </div>
      <p className="mt-2 text-sm text-muted-foreground">{words}.</p>
    </div>
  );
}

const toBps = (value: string) =>
  value.trim() === "" ? Number.NaN : Math.round(Number(value) * 100);

function ChangeShares({
  orgId,
  orgName,
  current,
  leastPlatformBps,
  offersKinds,
  onClose,
}: Readonly<{
  orgId: string;
  orgName: string;
  current: Split;
  leastPlatformBps: number;
  offersKinds: boolean;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    platform: String(current.platformBps / 100),
    org: String(current.orgBps / 100),
    expert: String(current.expertBps / 100),
    kind: EVERY,
    why: "",
  });
  const [problem, setProblem] = useState<string | null>(null);
  const set = (key: keyof typeof form) => (value: string) =>
    setForm((f) => ({ ...f, [key]: value }));
  const next: Split = {
    platformBps: toBps(form.platform),
    orgBps: toBps(form.org),
    expertBps: toBps(form.expert),
  };
  const shares = Object.values(next);
  const total = shares.reduce((sum, bps) => sum + bps, 0);
  const complete = shares.every((bps) => bps >= 0) && total === 10_000;

  const wrong = (): string | null => {
    if (shares.some((bps) => !(bps >= 0))) return "Fill in all three shares.";
    if (total !== 10_000) {
      return `The three shares have to make 100%. They make ${percent(total)} now.`;
    }
    return next.platformBps < leastPlatformBps
      ? `Familiarise’s share is at least ${percent(leastPlatformBps)}.`
      : null;
  };

  const save = useMutation({
    mutationFn: () =>
      sendJson(orgApi(orgId, "rate-cards"), "POST", {
        ...next,
        planType: form.kind === EVERY ? null : form.kind,
        reason: form.why.trim() || undefined,
      }),
    onSuccess: async () => {
      await refreshPayouts(queryClient, orgId);
      toast({ title: "The new shares are in use" });
      onClose();
    },
    onError: (error) => setProblem(refusalText(error)),
  });

  return (
    <FormDialog
      title="Change the shares"
      description="This applies to bookings from now on. Earlier ones keep the shares they had."
      submitLabel="Use these shares"
      pendingLabel="Saving…"
      isPending={save.isPending}
      problem={problem}
      onClose={onClose}
      onSubmit={() => {
        const found = wrong();
        setProblem(found);
        if (!found) save.mutate();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <TextField
          label="Familiarise %"
          type="number"
          hint={`At least ${leastPlatformBps / 100}`}
          value={form.platform}
          onChange={set("platform")}
        />
        <TextField
          label="You %"
          type="number"
          value={form.org}
          onChange={set("org")}
        />
        <TextField
          label="Expert %"
          type="number"
          value={form.expert}
          onChange={set("expert")}
        />
      </div>
      {complete && <SplitBar shares={next} orgName={orgName} />}
      {offersKinds && (
        <SelectField
          label="For"
          value={form.kind}
          onChange={set("kind")}
          options={[
            { value: EVERY, label: "Every booking" },
            ...Object.entries(KINDS).map(([value, label]) => ({
              value,
              label: `${label} only`,
            })),
          ]}
        />
      )}
      <TextField
        label="Why"
        optional
        hint="Kept in the activity log."
        value={form.why}
        maxLength={500}
        onChange={set("why")}
      />
    </FormDialog>
  );
}

export function RateCardsPanel({
  orgId,
  orgName,
  canManage,
}: Readonly<{ orgId: string; orgName: string; canManage: boolean }>) {
  const queryClient = useQueryClient();
  const [changing, setChanging] = useState(false);
  const [ending, setEnding] = useState<Card | null>(null);
  const read = useQuery({
    queryKey: [...payoutsKey(orgId), "shares"],
    queryFn: () => getJson(orgApi(orgId, "rate-cards?scope=all"), sharesSchema),
  });

  // The next moment a share starts or ends, so each moves to its place on time.
  const [nextChange] = (read.data?.data ?? [])
    .flatMap((c) => [c.effectiveFrom, c.effectiveTo ?? c.effectiveFrom])
    .filter((at) => Date.parse(at) > Date.now())
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  useRerenderAfter(nextChange ?? null);

  if (read.isError && !read.data) {
    return (
      <ErrorState
        title="We couldn’t load the shares"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void read.refetch()}
      />
    );
  }
  if (!read.data) return <PanelRowsSkeleton rows={2} />;

  const { data: cards, standard, scopedInUse } = read.data;
  const now = Date.now();
  const inUse = (c: Card) =>
    Date.parse(c.effectiveFrom) <= now &&
    (c.effectiveTo === null || Date.parse(c.effectiveTo) > now);
  const general = cards.filter((c) => c.planType === null && c.planId === null);
  const current = general.find(inUse);
  const upcoming = general.filter((c) => Date.parse(c.effectiveFrom) > now);
  const earlier = general.filter(
    (c) => c.effectiveTo !== null && Date.parse(c.effectiveTo) <= now,
  );
  const byKind = scopedInUse
    ? cards.filter((c) => c.planType !== null && c.planId === null && inUse(c))
    : [];

  return (
    <>
      <Panel
        title="How each booking is shared"
        padded
        action={
          canManage && (
            <Button
              variant="ghost"
              className="min-h-10"
              onClick={() => setChanging(true)}
            >
              Change it
            </Button>
          )
        }
      >
        <SplitBar shares={current ?? standard} orgName={orgName} />
        <p className="mt-1 text-sm text-muted-foreground">
          {current
            ? `In use since ${longDay(current.effectiveFrom)}. Earlier bookings keep the shares they had.`
            : "These are the standard shares."}
        </p>
        {upcoming.map((c) => (
          <p key={c.id} className="mt-3 text-sm">
            From {longDay(c.effectiveFrom)}: {inWords(c, orgName)}.
          </p>
        ))}
      </Panel>
      {byKind.length > 0 && (
        <Panel title="Different shares for one kind of session">
          <PanelRows>
            {byKind.map((c) => (
              <PanelRow
                key={c.id}
                title={c.planType ? KINDS[c.planType] : ""}
                detail={`${inWords(c, orgName)} · since ${longDay(c.effectiveFrom)}`}
                actions={
                  canManage && (
                    <Button
                      variant="outline"
                      className="min-h-10"
                      onClick={() => setEnding(c)}
                    >
                      End
                    </Button>
                  )
                }
              />
            ))}
          </PanelRows>
        </Panel>
      )}
      {earlier.length > 0 && (
        <Panel title="Earlier shares">
          <PanelRows>
            {earlier.map((c) => (
              <PanelRow
                key={c.id}
                title={inWords(c, orgName)}
                detail={`${longDay(c.effectiveFrom)} to ${longDay(c.effectiveTo ?? c.effectiveFrom)}`}
              />
            ))}
          </PanelRows>
        </Panel>
      )}
      {changing && (
        <ChangeShares
          orgId={orgId}
          orgName={orgName}
          current={current ?? standard}
          leastPlatformBps={standard.platformBps}
          offersKinds={scopedInUse}
          onClose={() => setChanging(false)}
        />
      )}
      <ConfirmDialog
        open={ending !== null}
        onOpenChange={(open) => !open && setEnding(null)}
        title={`Stop these shares for ${ending?.planType ? KINDS[ending.planType].toLowerCase() : "them"}?`}
        description="From a minute from now, bookings use the shares above. Earlier ones keep theirs."
        confirmLabel="Stop using them"
        cancelLabel="Keep them"
        onConfirm={async () => {
          if (!ending) return;
          try {
            // A minute ahead: the server refuses an end that has already passed.
            await sendJson(orgApi(orgId, `rate-cards/${ending.id}`), "PATCH", {
              effectiveTo: new Date(Date.now() + 60_000).toISOString(),
            });
          } catch (error) {
            throw new Error(refusalText(error));
          }
          await refreshPayouts(queryClient, orgId);
        }}
      />
    </>
  );
}

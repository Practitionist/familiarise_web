"use client";

/** Settings › Booking rules: refunds when the organisation cancels, and how long recordings stay. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { z } from "zod";

import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  getJson,
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { MAX_POLICY_TIERS } from "@/lib/payments/operations/cancellation-policy";
import { RECORDING_RETENTION_SCHEDULE } from "@/lib/stream/recording-retention-schedule";
import { useOrgRole } from "../useOrgRole";
import { FormProblem, WithSettings } from "./parts";
import { settingsKey, useSaveSettings, type OrgSettings } from "./settings-api";

const terms = z.object({
  version: z.number(),
  tiers: z.array(z.object({ hoursBefore: z.number(), refundPct: z.number() })),
});
const policySchema = z.object({
  policy: terms.nullable(),
  platformDefault: terms,
});
type Policy = z.output<typeof policySchema>;
interface Step {
  hours: string;
  percent: string;
}

const policyKey = (orgId: string) => ["org-cancellation-policy", orgId];
const stepsOf = ({ policy, platformDefault }: Policy): Step[] =>
  (policy ?? platformDefault).tiers.map((t) => ({
    hours: String(t.hoursBefore),
    percent: String(t.refundPct),
  }));

/** A cleared box would otherwise publish as 0, and a published version can't be edited. */
export function stepsProblem(steps: Step[]): string | null {
  const numbers = steps.flatMap((s) => [s.hours.trim(), s.percent.trim()]);
  if (numbers.some((n) => n === "" || !Number.isFinite(Number(n)))) {
    return "Fill in the hours and the refund on every line.";
  }
  if (steps.some((s) => Number(s.percent) < 0 || Number(s.percent) > 100)) {
    return "A refund is between 0% and 100%.";
  }
  if (!steps.some((s) => Number(s.hours) === 0)) {
    return "Add a line for 0 hours, so every cancellation has an answer.";
  }
  return null;
}

function Refunds({
  orgId,
  policy,
}: Readonly<{ orgId: string; policy: Policy }>) {
  const { orgName } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [steps, setSteps] = useState(() => stepsOf(policy));
  const [problem, setProblem] = useState<string | null>(null);
  const change = (index: number, field: keyof Step) => (value: string) =>
    setSteps((all) =>
      all.map((s, i) => (i === index ? { ...s, [field]: value } : s)),
    );
  const publish = useMutation({
    mutationFn: () =>
      sendJson(orgApi(orgId, "cancellation-policy"), "PUT", {
        tiers: steps.map((s) => ({
          hoursBefore: Number(s.hours),
          refundPct: Number(s.percent),
        })),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: policyKey(orgId) });
      void queryClient.invalidateQueries({ queryKey: settingsKey(orgId) });
      toast({ title: "Published", description: "It applies to new bookings." });
    },
    onError: (error) => setProblem(refusalText(error)),
  });
  return (
    <Panel title="Refunds when you cancel" padded>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const wrong = stepsProblem(steps);
          setProblem(wrong);
          if (!wrong) publish.mutate();
        }}
      >
        <p className="text-sm text-muted-foreground">
          For sessions {orgName} pays for. If the expert or Familiarise cancels,
          it’s always a full refund. Bookings already made keep the rules they
          were made under.
          {!policy.policy &&
            " You use our usual rules until you publish yours."}
        </p>
        <div className="mt-4 space-y-3">
          {steps.map((s, i) => (
            <div
              key={i}
              className="grid grid-cols-[1fr_1fr_auto] items-end gap-3 sm:max-w-md"
            >
              <TextField
                label="Hours before, or more"
                type="number"
                value={s.hours}
                onChange={change(i, "hours")}
              />
              <TextField
                label="Refund %"
                type="number"
                value={s.percent}
                onChange={change(i, "percent")}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-10 w-10"
                aria-label={`Remove line ${i + 1}`}
                disabled={steps.length <= 1 || publish.isPending}
                onClick={() =>
                  setSteps((all) => all.filter((_, at) => at !== i))
                }
              >
                <Trash2 className="h-4 w-4" aria-hidden />
              </Button>
            </div>
          ))}
        </div>
        <div className="mt-3">
          <FormProblem text={problem} />
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-10"
            disabled={steps.length >= MAX_POLICY_TIERS || publish.isPending}
            onClick={() =>
              setSteps((all) => [...all, { hours: "", percent: "" }])
            }
          >
            Add a step
          </Button>
          <Button
            type="submit"
            className="min-h-10"
            disabled={publish.isPending}
          >
            {publish.isPending ? "Publishing…" : "Publish"}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

const MIN_DAYS = 7;
const MAX_DAYS = 3650;

function Recordings({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { toast } = useToast();
  const { version, streamRecordingRetentionDays, status } = data.profile;
  const save = useSaveSettings(orgId, version);
  const [days, setDays] = useState(
    streamRecordingRetentionDays === null
      ? ""
      : String(streamRecordingRetentionDays),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const active = status === "ACTIVE";
  const { oneToOneDays, mentorshipDays, groupDays } =
    RECORDING_RETENTION_SCHEDULE;
  return (
    <Panel title="How long recordings are kept" padded>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const typed = days.trim() === "" ? null : Number(days);
          if (
            typed !== null &&
            !(Number.isInteger(typed) && typed >= MIN_DAYS && typed <= MAX_DAYS)
          ) {
            setProblem(
              `Enter a whole number of days from ${MIN_DAYS} to ${MAX_DAYS}, or leave it empty.`,
            );
            return;
          }
          setProblem(null);
          save.mutate(
            { streamRecordingRetentionDays: typed },
            {
              onSuccess: () => toast({ title: "Saved" }),
              onError: (error) => setProblem(refusalText(error)),
            },
          );
        }}
      >
        <TextField
          className="sm:max-w-sm"
          label="Delete after this many days"
          optional
          type="number"
          value={days}
          onChange={setDays}
          placeholder="Our usual time"
          disabled={!active}
          hint={`We keep one-to-one calls for ${oneToOneDays} days, mentorships for ${mentorshipDays} days after they end, and webinars and classes for ${groupDays} days, unless you say sooner. A shorter time deletes older recordings the next day. It covers every session on your plans, also one a learner paid for privately, and every session you sponsor.`}
        />
        <div className="mt-3">
          <FormProblem text={problem} />
        </div>
        <Button
          type="submit"
          variant="outline"
          className="mt-4 min-h-10"
          disabled={!active || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        {!active && (
          <p className="mt-2 text-sm text-muted-foreground">
            Opens once we’ve checked your organisation.
          </p>
        )}
      </form>
    </Panel>
  );
}

export function RulesPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { can } = useOrgRole(orgId);
  const publishes = can("settings.cancellationPolicy.publish");
  const policy = useQuery({
    queryKey: policyKey(orgId),
    queryFn: () => getJson(orgApi(orgId, "cancellation-policy"), policySchema),
    enabled: publishes,
  });
  return (
    <div className="space-y-6">
      {publishes &&
        (policy.data ? (
          <Refunds
            key={policy.data.policy?.version ?? 0}
            orgId={orgId}
            policy={policy.data}
          />
        ) : policy.isError ? (
          <ErrorState
            title="We couldn’t load your refund rules"
            description="They still apply. Check your connection and try again."
            onRetry={() => void policy.refetch()}
          />
        ) : (
          <SettingsBodySkeleton wide />
        ))}
      {can("settings.ownerFields") && (
        <WithSettings orgId={orgId}>
          {(data) => <Recordings orgId={orgId} data={data} />}
        </WithSettings>
      )}
    </div>
  );
}

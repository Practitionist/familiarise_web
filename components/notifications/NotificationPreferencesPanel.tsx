"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useSession } from "@/lib/auth-client";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import {
  DATA_CONSENT_ANCHOR,
  accountSettingsHref,
} from "@/lib/dashboard/account-href";
import type { EmailCategoryColumn } from "@/lib/email/preferences";
import {
  alwaysSentNotices,
  receivableSwitches,
  showsQuietHours,
} from "@/lib/notifications/receivable";
import { SERVICE_EMAILS_PHRASE } from "@/lib/notifications/required-notices";
import {
  CATEGORY_SWITCH,
  ONE_SWITCH,
  capitalise,
} from "@/lib/notifications/switch-labels";
import {
  NotificationPreferenceSchema,
  QUIET_HOURS_DEFAULT_END,
  QUIET_HOURS_DEFAULT_START,
  WallClockTimeSchema,
  type NotificationPreference,
} from "@/schemas/user";

type Preferences = NotificationPreference;
type PreferenceUpdate = Partial<Preferences>;

/** Keys that hold a boolean, i.e. the ones a Switch edits. */
type BooleanPreferenceKey = {
  [K in keyof Preferences]: Preferences[K] extends boolean ? K : never;
}[keyof Preferences];

interface ToggleField<K extends BooleanPreferenceKey = BooleanPreferenceKey> {
  key: K;
  label: string;
  description: string;
}

const SAVE_KEY = ["notification-preferences", "save"] as const;

const CHANNEL_FIELDS: ToggleField[] = [
  {
    key: "inAppEnabled",
    label: "In-app notifications",
    description:
      "Turns off optional notifications in the bell. Required notices still appear.",
  },
  {
    key: "emailEnabled",
    label: "Email notifications",
    description: `Turns off optional emails. ${capitalise(SERVICE_EMAILS_PHRASE)} for your own bookings still arrive, as do the notices listed below.`,
  },
];

const switchFields = (
  keys: readonly EmailCategoryColumn[],
): ToggleField<EmailCategoryColumn>[] =>
  keys.map((key) => ({
    key,
    label: CATEGORY_SWITCH[key].label,
    description: `${CATEGORY_SWITCH[key].description}. ${ONE_SWITCH.before("this")}`,
  }));

const CATEGORY_FIELDS = switchFields([
  "appointmentReminders",
  "paymentNotifications",
  "supportUpdates",
  "feedbackAlerts",
  "trialNotifications",
  "mentorshipAlerts",
]);

const ORG_CATEGORY_FIELDS = switchFields([
  "orgBillingAlerts",
  "orgMembershipAlerts",
  "orgProgramAlerts",
]);

/** Keep in sync with staff settings. */
const QUIET_HOURS_TIMEZONES = [
  "Asia/Kolkata",
  "Asia/Dubai",
  "Asia/Singapore",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Australia/Sydney",
] as const;

async function fetchPreferences(): Promise<Preferences> {
  const res = await fetch("/api/novu/preferences");
  if (!res.ok) throw new Error("Failed to load preferences");
  return NotificationPreferenceSchema.parse(await res.json());
}

async function savePreferences(update: PreferenceUpdate): Promise<Preferences> {
  const res = await fetch("/api/novu/preferences", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(update),
  });
  if (!res.ok) throw new Error("Failed to update preferences");
  return NotificationPreferenceSchema.parse(await res.json());
}

/** The values `previous` held for the keys `update` changes. */
function previousValues(
  previous: Preferences,
  update: PreferenceUpdate,
): PreferenceUpdate {
  const restored: PreferenceUpdate = {};
  const keys = Object.keys(update).filter(
    (key): key is keyof Preferences => key in previous,
  );
  for (const key of keys) Object.assign(restored, { [key]: previous[key] });
  return restored;
}

function SwitchRow({
  id,
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: Readonly<{
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}>) {
  return (
    <PanelRow
      className="flex-nowrap py-3"
      title={<Label htmlFor={id}>{label}</Label>}
      detail={<span id={`${id}-description`}>{description}</span>}
      status={
        <Switch
          id={id}
          checked={checked}
          disabled={disabled}
          aria-describedby={`${id}-description`}
          onCheckedChange={onCheckedChange}
        />
      }
    />
  );
}

type QuietDraft = Partial<
  Record<"quietHoursStart" | "quietHoursEnd" | "quietHoursTimezone", string>
>;

/** Why the typed times cannot be saved yet, or null. */
function quietHoursRefusal(start: string, end: string): string | null {
  if (
    !WallClockTimeSchema.safeParse(start).success ||
    !WallClockTimeSchema.safeParse(end).success
  ) {
    return "Enter a complete time.";
  }
  return start === end
    ? "Quiet hours must start and end at different times."
    : null;
}

/**
 * The quiet-hours times and zone. They are held until Save changes, which
 * sends only what differs; a refused save keeps what was typed.
 */
function QuietHoursForm({
  start,
  end,
  zone,
  disabled,
  isSaving,
  onSave,
}: Readonly<{
  start: string;
  end: string;
  zone: string;
  disabled: boolean;
  isSaving: boolean;
  onSave: (change: QuietDraft, onSaved: () => void) => void;
}>) {
  const [draft, setDraft] = useState<QuietDraft>({});
  const saved = {
    quietHoursStart: start,
    quietHoursEnd: end,
    quietHoursTimezone: zone,
  };
  const shown = { ...saved, ...draft };
  const change: QuietDraft = Object.fromEntries(
    Object.entries(draft).filter(
      ([key, value]) => value !== saved[key as keyof QuietDraft],
    ),
  );
  const isDirty = Object.keys(change).length > 0;
  const refusal = quietHoursRefusal(shown.quietHoursStart, shown.quietHoursEnd);
  const set = (key: keyof QuietDraft) => (value: string) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  return (
    <form
      className="space-y-4 border-t border-border p-4 sm:p-5"
      aria-label="Quiet hours"
      onSubmit={(event) => {
        event.preventDefault();
        if (!refusal && isDirty) onSave(change, () => setDraft({}));
      }}
    >
      <div className="grid gap-4 lg:grid-cols-3">
        {(
          [
            ["quietHoursStart", "quiet-hours-start", "Start time"],
            ["quietHoursEnd", "quiet-hours-end", "End time"],
          ] as const
        ).map(([key, id, label]) => (
          <div key={key} className="space-y-1.5">
            <Label htmlFor={id}>{label}</Label>
            <Input
              id={id}
              type="time"
              value={shown[key]}
              disabled={disabled}
              aria-invalid={refusal !== null}
              aria-describedby={refusal ? "quiet-hours-error" : undefined}
              onChange={(e) => set(key)(e.target.value)}
            />
          </div>
        ))}
        <div className="space-y-1.5">
          <Label htmlFor="quiet-hours-timezone">Timezone</Label>
          <select
            id="quiet-hours-timezone"
            value={shown.quietHoursTimezone}
            disabled={disabled}
            onChange={(e) => set("quietHoursTimezone")(e.target.value)}
            className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm disabled:opacity-50"
          >
            {!QUIET_HOURS_TIMEZONES.some(
              (option) => option === shown.quietHoursTimezone,
            ) && (
              <option value={shown.quietHoursTimezone}>
                {shown.quietHoursTimezone} (current)
              </option>
            )}
            {QUIET_HOURS_TIMEZONES.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </div>
      </div>
      {refusal && (
        <p id="quiet-hours-error" className="text-sm text-destructive">
          {refusal}
        </p>
      )}
      <SettingsSaveBar
        isSaving={isSaving}
        isDirty={isDirty}
        onReset={() => setDraft({})}
        saveBlockedReason={refusal}
        guardLeave
      />
    </form>
  );
}

export function NotificationPreferencesPanel() {
  const { data: session } = useSession();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const user = session?.user;
  const queryKey = ["notification-preferences", user?.id] as const;

  const memberships = user?.organizationMemberships ?? [];
  const orgNames = memberships
    .map((m) => m.organizationName)
    .filter((name): name is string => !!name);
  const viewer = {
    role: user?.role,
    expertProfileId: user?.expertProfileId,
    learnerProfileId: user?.learnerProfileId,
    email: user?.email,
    hasOrgMembership: memberships.length > 0,
  };
  const switches = receivableSwitches(viewer);
  const accountHref = user ? accountSettingsHref(user, "account") : null;
  const consentHref = accountHref
    ? `${accountHref}#${DATA_CONSENT_ANCHOR}`
    : null;

  const {
    data: prefs,
    isPending,
    error,
    refetch,
  } = useQuery({
    queryKey,
    queryFn: fetchPreferences,
    enabled: !!user?.id,
    staleTime: 5 * 60 * 1000,
  });

  // One scope runs saves one at a time, so a late response never lands after a newer save.
  const mutation = useMutation({
    mutationKey: SAVE_KEY,
    scope: { id: "notification-preferences" },
    mutationFn: savePreferences,
    onMutate: async (update: PreferenceUpdate) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Preferences>(queryKey);
      queryClient.setQueryData<Preferences>(queryKey, (old) =>
        old ? { ...old, ...update } : old,
      );
      return { previous };
    },
    onSuccess: () => {
      toast({ title: "Saved" });
    },
    onError: (_error, update, context) => {
      // Restore only this save's keys: a queued save of another switch keeps its value.
      const previous = context?.previous;
      if (previous) {
        const restored = previousValues(previous, update);
        queryClient.setQueryData<Preferences>(queryKey, (old) =>
          old ? { ...old, ...restored } : previous,
        );
      }
      toast({
        title: "Not saved",
        description: "Your change could not be saved. Please try again.",
        variant: "destructive",
      });
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey: SAVE_KEY }) === 1) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  const pendingKeys = new Set(
    useMutationState({
      filters: { mutationKey: SAVE_KEY, status: "pending" },
      select: (m) => m.state.variables,
    }).flatMap((vars) =>
      vars && typeof vars === "object" ? Object.keys(vars) : [],
    ),
  );

  if (isPending) {
    return (
      <Panel padded>
        <output aria-busy="true" className="block space-y-4">
          <span className="sr-only">Loading…</span>
          {[1, 2, 3, 4, 5].map((i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </output>
      </Panel>
    );
  }

  if (error) {
    return (
      <ErrorState
        title="Failed to load notification preferences. Please try again."
        onRetry={() => void refetch()}
      />
    );
  }

  const save = (update: PreferenceUpdate) => mutation.mutate(update);
  const optionalOff = !prefs.allNotifications;
  const childDisabled = (key: keyof Preferences) =>
    optionalOff || pendingKeys.has(key);

  const renderToggle = (field: ToggleField) => (
    <SwitchRow
      id={`notification-${field.key}`}
      label={field.label}
      description={field.description}
      checked={prefs[field.key]}
      disabled={childDisabled(field.key)}
      onCheckedChange={(checked) => save({ [field.key]: checked })}
    />
  );

  const categoryFields = CATEGORY_FIELDS.filter((f) => switches.has(f.key));
  const orgFields = ORG_CATEGORY_FIELDS.filter((f) => switches.has(f.key));

  // Saved zone, else the browser's: the select, the "(current)" option and the enable save all use it.
  const browserTimezone =
    Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Asia/Kolkata";
  const effectiveTimezone = prefs.quietHoursTimezone ?? browserTimezone;
  const quietDisabled = optionalOff || !prefs.quietHoursEnabled;

  return (
    <div className="space-y-6">
      <Panel title="How we reach you">
        <PanelRows>
          <SwitchRow
            id="notification-allNotifications"
            label="Optional notifications"
            description="Turn off to pause optional emails and in-app notifications. The notices listed below still arrive."
            checked={prefs.allNotifications}
            disabled={pendingKeys.has("allNotifications")}
            onCheckedChange={(checked) => save({ allNotifications: checked })}
          />
          {CHANNEL_FIELDS.map((field) => (
            <Fragment key={field.key}>{renderToggle(field)}</Fragment>
          ))}
        </PanelRows>
        <div
          className="border-t border-border px-4 py-3 text-sm text-muted-foreground sm:px-5"
          data-testid="notification-always-sent"
        >
          <p>Always sent, whatever you choose here:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {alwaysSentNotices(viewer).map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          {optionalOff && (
            <p className="mt-3">
              The choices below are kept and apply again when you turn optional
              notifications back on.
            </p>
          )}
        </div>
      </Panel>

      <Panel title="What we tell you about">
        <PanelRows>
          {categoryFields.map((field) => (
            <Fragment key={field.key}>{renderToggle(field)}</Fragment>
          ))}
        </PanelRows>
        <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-5">
          Marketing emails and the newsletter follow your marketing consent
          {consentHref ? (
            <>
              {" "}
              in{" "}
              <Link href={consentHref} className="underline">
                Data consent &amp; privacy rights
              </Link>
            </>
          ) : null}
          .
        </p>
      </Panel>

      {orgFields.length > 0 && (
        <Panel title="Organization">
          {orgNames.length > 0 && (
            <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground sm:px-5">
              For every organization you belong to: {orgNames.join(", ")}.
            </p>
          )}
          <PanelRows>
            {orgFields.map((field) => (
              <Fragment key={field.key}>{renderToggle(field)}</Fragment>
            ))}
          </PanelRows>
        </Panel>
      )}

      {showsQuietHours(viewer) && (
        <Panel title="Email quiet hours">
          <PanelRows>
            <SwitchRow
              id="notification-quietHoursEnabled"
              label="Hold some notices"
              description="Planning reminders, the daily count of seats sold, the notice that a mentorship ends and the request for a review wait until these hours end. Reminders before a session and everything else still come."
              checked={prefs.quietHoursEnabled}
              disabled={childDisabled("quietHoursEnabled")}
              onCheckedChange={(checked) =>
                save(
                  checked && !prefs.quietHoursTimezone
                    ? {
                        quietHoursEnabled: true,
                        quietHoursTimezone: browserTimezone,
                      }
                    : { quietHoursEnabled: checked },
                )
              }
            />
          </PanelRows>
          {prefs.quietHoursEnabled && (
            <QuietHoursForm
              start={prefs.quietHoursStart ?? QUIET_HOURS_DEFAULT_START}
              end={prefs.quietHoursEnd ?? QUIET_HOURS_DEFAULT_END}
              zone={effectiveTimezone}
              disabled={quietDisabled}
              isSaving={mutation.isPending}
              onSave={(change, onSaved) =>
                mutation.mutate(change, { onSuccess: onSaved })
              }
            />
          )}
        </Panel>
      )}
    </div>
  );
}

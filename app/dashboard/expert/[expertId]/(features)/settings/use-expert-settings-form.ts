"use client";

import { z } from "zod";
import { ScheduleType } from "@prisma/client";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "components/ui/use-toast";
import { ToastAction } from "components/ui/toast";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { TExpertProfile } from "types/expert";
import { useTimezone } from "@/hooks/useTimezone";
import {
  availabilitySaveBlocker,
  validateAllSlotsDetailed,
} from "@/utils/scheduling-engine/interval-validation";
import { formatSlotsForApi } from "@/utils/schedule/formatting";
import {
  customWindowsToSlots,
  weeklyRowsToSlots,
} from "@/utils/schedule/editor-slots";
import { useAvailabilityEditor } from "@/hooks/scheduling/use-availability-editor";
import { reportSentryError } from "@/lib/observability/report";
import {
  isExpectedRefusal,
  userMessageFrom,
} from "@/lib/errors/client-refusal";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import type { SlotsType } from "@/utils/schedule/types";
import {
  expertSettingsQueryKey,
  customWindowRefusalMessage,
  weeklyWindowRefusalMessage,
  getInitialFormData,
  settingsSavePayload,
  scheduleTimeZone,
  type HoursOnTheWire,
  type SettingsSaveBody,
  type Domain,
  type FormData,
  type SubDomain,
  type Tag,
} from "./settings";
import type { Option } from "./sections/ProfileSection";
import { SCHEDULE_LOCK_FALLBACK, scheduleLockReason } from "./schedule-lock";
import { fetchExpertData } from "../../utils/fetchHelpers";
import {
  availabilitySavePreviewSchema,
  type AvailabilitySavePreview,
} from "@/schemas/availability-preview";
import { AVAILABILITY_CHANGED } from "@/schemas/expert-settings";

/** The toast and dialog copy when an hours save meets newer hours. */
export const HOURS_CHANGED_TITLE = "Your hours changed in another tab";
export const HOURS_CHANGED_MESSAGE =
  "We've loaded the latest hours. Check them, then make your changes again.";
/** Saving stays blocked until the latest hours load: the form's digest is stale. */
export const HOURS_RELOAD_FAILED_MESSAGE =
  "We couldn't load the latest hours, so nothing can be saved yet. Load them again to continue.";
export const HOURS_RELOAD_ACTION = "Load latest hours";

/** A schedule type switched by another tab mid-save makes this form's hours stale too. */
const isHoursChanged = (error: unknown) =>
  error instanceof ApiResponseError &&
  (error.code === AVAILABILITY_CHANGED.code ||
    error.code === "SCHEDULE_SWITCH_CONFLICT");

/** The first slot problems as the toast lists them, or null when every slot is valid. */
function slotsRefusal(slots: SlotsType): string | null {
  const validation = validateAllSlotsDetailed(slots);
  if (validation.isValid) return null;
  if (validation.errors.length === 0) {
    return "Please ensure all time slots are valid before saving.";
  }
  const more = validation.errors.length > 3 ? "\n...and more" : "";
  return `Please fix the following issues:\n${validation.errors.slice(0, 3).join("\n")}${more}`;
}

/**
 * Which extra reads a section needs on top of the profile it was given.
 * `content` is the domain/sub-domain/tag lists the Profile section renders;
 * `scheduleSwitch` is the WEEKLY↔CUSTOM lock the Availability page shows;
 * `hours` makes the save send the schedule (the Availability page only).
 */
export interface SettingsFormOptions {
  content?: boolean;
  scheduleSwitch?: boolean;
  hours?: boolean;
}

/**
 * The one form behind Profile, Availability and Booking mode.
 *
 * Each page holds the full form state seeded from the profile and shows only
 * its own fields. `PUT /api/user/experts/[id]` wants the profile fields on
 * every call; only a page with `hours` adds the schedule, with the digest of
 * the hours it loaded, so a save from an older copy is refused, not applied.
 */
export function useExpertSettingsForm(
  expert: TExpertProfile,
  {
    content = false,
    scheduleSwitch = false,
    hours = false,
  }: SettingsFormOptions = {},
) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { timezone, isLoading: timezoneLoading } = useTimezone();
  const profileTimezone = expert.user?.timezone || null;
  /** The one zone a profile's hours are shown and typed in (UTC until the device's is known). */
  const zoneOf = useCallback(
    (profile: TExpertProfile) =>
      scheduleTimeZone(profile, profile.user?.timezone || timezone || "UTC"),
    [timezone],
  );
  // Installed with the rows, so the zone they were read in is the zone they are saved in.
  const [scheduleTimezone, setScheduleTimezone] = useState(() =>
    zoneOf(expert),
  );
  const [isSaving, setIsSaving] = useState(false);
  const [pendingSave, setPendingSave] = useState<{
    payload: SettingsSaveBody;
    preview: AvailabilitySavePreview;
    /** Saved: the dialog now lists the bookings with their links. */
    saved: boolean;
  } | null>(null);
  const [isContentLoading, setIsContentLoading] = useState(content);
  const [contentError, setContentError] = useState(false);
  const editor = useAvailabilityEditor(expert.scheduleType, scheduleTimezone);
  const { scheduleType, weeklySlots, customSlots, activeSlots } = editor;
  const { install, hasEdits, changeScheduleType } = editor;
  const [formData, setFormData] = useState<FormData>(
    getInitialFormData(expert),
  );
  const [domains, setDomains] = useState<Domain[]>([]);
  const [subDomains, setSubDomains] = useState<SubDomain[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [canSwitchSchedule, setCanSwitchSchedule] = useState(true);
  const [scheduleSwitchBlockedReason, setScheduleSwitchBlockedReason] =
    useState<string | null>(null);
  const [availabilityDigest, setAvailabilityDigest] = useState(
    expert.availabilityDigest,
  );
  const [hoursReloadFailed, setHoursReloadFailed] = useState(false);
  // Closes the lasting reload-failed toast; replaced, cleared or unmounted, the effect below dismisses it.
  const [dismissReloadFailed, setDismissReloadFailed] = useState<
    (() => void) | null
  >(null);
  useEffect(() => () => dismissReloadFailed?.(), [dismissReloadFailed]);

  /** Puts one profile's rows, their zone, schedule type and digest in the form together. */
  const installHours = useCallback(
    (profile: TExpertProfile) => {
      const zone = zoneOf(profile);
      setScheduleTimezone(zone);
      install({
        scheduleType: profile.scheduleType,
        weeklySlots: weeklyRowsToSlots(profile?.availabilityWindowsWeekly),
        customSlots: customWindowsToSlots(
          profile?.availabilityWindowsCustom,
          zone,
        ),
      });
      setFormData((prev) =>
        prev.scheduleType === profile.scheduleType
          ? prev
          : { ...prev, scheduleType: profile.scheduleType },
      );
      setAvailabilityDigest(profile.availabilityDigest);
    },
    [install, zoneOf],
  );

  // An untouched form takes a refetched profile's hours whole; an edited one
  // keeps its draft and the digest it was made from until it is reloaded or reset.
  useEffect(() => {
    if (timezoneLoading || !timezone || hasEdits()) return;
    installHours(expert);
  }, [expert, timezone, timezoneLoading, installHours, hasEdits]);

  useEffect(() => {
    if (!scheduleSwitch) return;
    async function checkScheduleSwitchEligibility() {
      try {
        const res = await fetch(
          `/api/user/experts/${expert.id}/can-switch-schedule`,
        );
        const data = await res.json();
        setCanSwitchSchedule(data.canSwitch);
        setScheduleSwitchBlockedReason(scheduleLockReason(data));
      } catch (error) {
        console.error("Error checking schedule switch eligibility:", error);
        // On error, allow switching (the route validates anyway).
        setCanSwitchSchedule(true);
      }
    }
    void checkScheduleSwitchEligibility();
  }, [expert.id, scheduleSwitch]);

  const subDomainOptions = useMemo<Option[]>(() => {
    if (!Array.isArray(subDomains) || !formData.domainId) return [];
    return subDomains
      .filter((sd) => sd && sd.domainId === formData.domainId)
      .map((sd) => ({ value: sd.id, label: sd.name }));
  }, [subDomains, formData.domainId]);

  const tagOptions = useMemo<Option[]>(() => {
    if (!Array.isArray(tags) || !formData.domainId) return [];
    return tags
      .filter((tag) => tag && tag.domainId === formData.domainId)
      .map((tag) => ({ value: tag.id, label: tag.name }));
  }, [tags, formData.domainId]);

  const fetchContentData = useCallback(async () => {
    try {
      setIsContentLoading(true);
      setContentError(false);
      const [domainsRes, subDomainsRes, tagsRes] = await Promise.all([
        fetch("/api/user/content/domains"),
        fetch("/api/user/content/subdomains"),
        fetch("/api/user/content/tags"),
      ]);
      if (domainsRes.ok && subDomainsRes.ok && tagsRes.ok) {
        const [domainsData, subDomainsData, tagsData] = await Promise.all([
          domainsRes.json(),
          subDomainsRes.json(),
          tagsRes.json(),
        ]);
        setDomains(domainsData || []);
        setSubDomains(subDomainsData || []);
        setTags(tagsData || []);
      } else {
        setContentError(true);
      }
    } catch (error) {
      console.error("Error fetching data:", error);
      setContentError(true);
    } finally {
      setIsContentLoading(false);
    }
  }, []);

  useEffect(() => {
    if (content) void fetchContentData();
  }, [content, fetchContentData]);

  // Sub-domains and tags narrow to the chosen domain.
  useEffect(() => {
    if (!content || !formData.domainId) return;
    const fetchDomainContent = async () => {
      try {
        setIsContentLoading(true);
        const [subDomainsRes, tagsRes] = await Promise.all([
          fetch(`/api/user/content/subdomains?domainId=${formData.domainId}`),
          fetch(`/api/user/content/tags?domainId=${formData.domainId}`),
        ]);
        if (subDomainsRes.ok && tagsRes.ok) {
          const [subDomainsData, tagsData] = await Promise.all([
            subDomainsRes.json(),
            tagsRes.json(),
          ]);
          setSubDomains(subDomainsData || []);
          setTags(tagsData || []);
        }
      } catch (error) {
        console.error("Error fetching domain content:", error);
        toast({
          title: "Couldn't load your subject areas",
          description: "Failed to load domain content. Please try again.",
          variant: "destructive",
        });
      } finally {
        setIsContentLoading(false);
      }
    };
    void fetchDomainContent();
  }, [content, formData.domainId, toast]);

  const handleInputChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handleDomainChange = useCallback((value: string, e?: Event) => {
    e?.preventDefault();
    requestAnimationFrame(() => {
      setFormData((prev) => ({
        ...prev,
        domainId: value || "",
        subDomainIds: [],
        tagIds: [],
      }));
    });
  }, []);

  const handleSubDomainChange = useCallback((values: string[]) => {
    setFormData((prev) => ({ ...prev, subDomainIds: values || [] }));
  }, []);

  const handleTagChange = useCallback((values: string[]) => {
    setFormData((prev) => ({ ...prev, tagIds: values || [] }));
  }, []);

  const handleScheduleTypeChange = useCallback(
    (value: string) => {
      const scheduleTypeValue = value as ScheduleType;
      if (!canSwitchSchedule && scheduleTypeValue !== scheduleType) {
        toast({
          title: "Cannot Switch Schedule Type",
          description: scheduleSwitchBlockedReason ?? SCHEDULE_LOCK_FALLBACK,
          variant: "destructive",
        });
        return;
      }
      changeScheduleType(scheduleTypeValue);
      React.startTransition(() => {
        setFormData((prev) => ({ ...prev, scheduleType: scheduleTypeValue }));
      });
    },
    [
      canSwitchSchedule,
      scheduleType,
      scheduleSwitchBlockedReason,
      toast,
      changeScheduleType,
    ],
  );

  const reset = useCallback(() => {
    React.startTransition(() => {
      setFormData(getInitialFormData(expert));
      installHours(expert);
    });
  }, [expert, installHours]);

  /** Why the form cannot be sent as it stands, or null. */
  const submitRefusal = (): string | null => {
    if (hours && hoursReloadFailed) return HOURS_RELOAD_FAILED_MESSAGE;
    if (hours) {
      const refusal = slotsRefusal(activeSlots);
      if (refusal) return refusal;
    }
    return formData.domainId ? null : "Please select a domain before saving.";
  };

  /** The selected schedule type's hours, with the digest of the schedule they were loaded from. */
  const hoursOnTheWire = (): HoursOnTheWire => ({
    digest: availabilityDigest ?? "",
    scheduleType,
    ...(scheduleType === ScheduleType.WEEKLY
      ? {
          weeklyTimezone: scheduleTimezone,
          availabilityWindowsWeekly: formatSlotsForApi(
            weeklySlots,
            true,
            scheduleTimezone,
          ),
        }
      : {
          availabilityWindowsCustom: formatSlotsForApi(
            customSlots,
            false,
            scheduleTimezone,
          ),
        }),
  });

  /**
   * Asks first when the new hours leave bookings outside them or a weekly save
   * would remove custom dates; the save then waits for the confirm.
   */
  const previewThenSave = async (updatedData: SettingsSaveBody) => {
    const previewResponse = await fetch(
      `/api/user/experts/${expert.id}?preview=availability`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updatedData),
      },
    );
    const { preview } = z
      .object({ preview: availabilitySavePreviewSchema })
      .parse(
        await requireJsonResponse(previewResponse, "Failed to update settings"),
      );
    if (preview.sessions.length > 0 || preview.customDatesRemoved > 0) {
      setPendingSave({ payload: updatedData, preview, saved: false });
      return;
    }
    await save(updatedData);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!expert?.id) return;

    const refusal = submitRefusal();
    if (refusal) {
      toast({
        title: "Validation Error",
        description: refusal,
        variant: "destructive",
      });
      return;
    }

    setIsSaving(true);
    let sent: SettingsSaveBody | undefined;
    try {
      if (hours) {
        sent = settingsSavePayload(formData, hoursOnTheWire());
        await previewThenSave(sent);
      } else {
        await save(settingsSavePayload(formData));
      }
    } catch (error) {
      if (isHoursChanged(error)) await reloadLatestHours();
      else reportSaveFailure(error, sent);
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * The save the confirm dialog was holding. On success the preview stays, so
   * the dialog can offer the bookings outside the saved hours; a failure keeps
   * the dialog asking, with the reason. While the latest hours failed to load,
   * the held payload is never sent and the confirm retries the load instead.
   */
  const confirmPendingSave = async () => {
    if (!pendingSave) return;
    if (hoursReloadFailed) return retryLatestHours();
    const { payload, preview } = pendingSave;
    setIsSaving(true);
    try {
      await save(payload);
      setPendingSave(
        preview.sessions.length > 0 ? { payload, preview, saved: true } : null,
      );
    } catch (error) {
      if (isHoursChanged(error)) return await retryLatestHours();
      throw new Error(reportSaveFailure(error, payload));
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Puts the saved profile and hours back in the form, digest included; false
   * when they could not be read. One read decides both the form and the shared
   * query (the loader, the Requests page), and a failed read touches neither.
   */
  const loadLatest = async (): Promise<boolean> => {
    let updatedExpert: TExpertProfile;
    try {
      updatedExpert = await fetchExpertData(expert.id);
    } catch {
      return false;
    }
    installHours(updatedExpert);
    setFormData(getInitialFormData(updatedExpert));
    queryClient.setQueryData(expertSettingsQueryKey(expert.id), updatedExpert);
    return true;
  };

  /**
   * Newer hours won a save: load them and say which way it went, never merge.
   * Until they load, saving stays blocked and the held save is dropped only once they have.
   */
  const reloadLatestHours = async (): Promise<boolean> => {
    const loaded = await loadLatest();
    setHoursReloadFailed(!loaded);
    if (loaded) {
      setPendingSave(null);
      setDismissReloadFailed(null);
      toast({
        title: HOURS_CHANGED_TITLE,
        description: HOURS_CHANGED_MESSAGE,
        variant: "destructive",
      });
      return true;
    }
    const retry: React.ReactElement = React.createElement(
      ToastAction,
      {
        altText: HOURS_RELOAD_ACTION,
        onClick: () => void reloadLatestHours(),
      },
      HOURS_RELOAD_ACTION,
    );
    const failed = toast({
      title: HOURS_CHANGED_TITLE,
      description: HOURS_RELOAD_FAILED_MESSAGE,
      variant: "destructive",
      // Stays until used or dismissed: it is the way back to saving.
      duration: Infinity,
      action: retry,
    });
    setDismissReloadFailed(() => failed.dismiss);
    return false;
  };

  /** The reload as the confirm dialog runs it: a failure keeps the dialog asking. */
  const retryLatestHours = async () => {
    if (!(await reloadLatestHours())) {
      throw new Error(HOURS_RELOAD_FAILED_MESSAGE);
    }
  };

  const save = async (updatedData: SettingsSaveBody) => {
    if (!expert?.id) return;
    const response = await fetch(`/api/user/experts/${expert.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updatedData),
    });

    // The route answers validation refusals as 400s with a sentence; dropping
    // the body turned each into a captured fault and a blank toast.
    const saved = (await requireJsonResponse(
      response,
      "Failed to update settings",
    )) as {
      uncoveredUpcoming?: {
        count: number;
        appointmentIds: string[];
        awaitingConfirmation?: number;
      };
    };

    // Saved, but unread: the form's digest is now stale, so saving waits for the hours to load.
    if (!(await loadLatest()) && hours) setHoursReloadFailed(true);

    // A booking keeps its time when the hours shrink; say how many sit
    // outside the new hours instead of refusing (docs/onboarding/03-availability-contract.md).
    const uncovered = saved.uncoveredUpcoming?.count ?? 0;
    const awaiting = saved.uncoveredUpcoming?.awaitingConfirmation ?? 0;
    const awaitingNote =
      awaiting > 0
        ? ` ${awaiting} of them ${awaiting === 1 ? "is" : "are"} still awaiting payment or approval.`
        : "";
    toast({
      title: "Settings updated",
      description:
        uncovered > 0
          ? `Saved. ${uncovered} upcoming ${uncovered === 1 ? "session now falls" : "sessions now fall"} outside your published hours — they keep their time; reschedule or cancel from Appointments if needed.${awaitingNote}`
          : "Your profile settings have been successfully updated.",
    });
  };

  /** `sent` is the body the refused save carried, so a refused window can be named. */
  const reportSaveFailure = (error: unknown, sent?: SettingsSaveBody) => {
    // formatSlotsForApi throws rather than degrading, so a slot-formatting
    // regression lands here instead of shipping a short payload.
    if (!isExpectedRefusal(error)) {
      reportSentryError(error, {
        subsystem: "experts",
        op: "ExpertSettingsForm.save",
        extra: { expertId: expert?.id, scheduleType },
      });
    }
    console.error("Error updating settings:", error);
    const description = isExpectedRefusal(error)
      ? (customWindowRefusalMessage(
          error,
          sent?.availability?.availabilityWindowsCustom,
          scheduleTimezone,
        ) ??
        weeklyWindowRefusalMessage(
          error,
          sent?.availability?.availabilityWindowsWeekly,
          sent?.availability?.weeklyTimezone ?? scheduleTimezone,
        ) ??
        userMessageFrom(error))
      : "Failed to update settings. Please try again.";
    toast({
      title: "Couldn't save your settings",
      description,
      variant: "destructive",
    });
    return description;
  };

  const saveBlockedReason = hoursReloadFailed
    ? HOURS_RELOAD_FAILED_MESSAGE
    : availabilitySaveBlocker(activeSlots);

  return {
    /** Every edit re-renders this form, so the flag read here is current. */
    hasUnsavedHours: hasEdits(),
    saveBlockedReason,
    hoursReloadFailed,
    pendingSave,
    confirmPendingSave,
    cancelPendingSave: () => setPendingSave(null),
    timezoneLoading,
    browserTimezone: timezone,
    profileTimezone,
    scheduleTimezone,
    isSaving,
    isContentLoading,
    contentError,
    fetchContentData,
    formData,
    setFormData,
    domains,
    subDomainOptions,
    tagOptions,
    scheduleType,
    canSwitchSchedule,
    scheduleSwitchBlockedReason,
    weeklySlots,
    customSlots,
    customTodayKey: editor.customTodayKey,
    calendarMonth: editor.calendarMonth,
    handleInputChange,
    handleDomainChange,
    handleSubDomainChange,
    handleTagChange,
    handleScheduleTypeChange,
    handleAddSlot: editor.handleAddSlot,
    handleUpdateSlot: editor.handleUpdateSlot,
    handleDeleteSlot: editor.handleDeleteSlot,
    handleCopyDay: editor.handleCopyDay,
    handleSetDayOpen: editor.handleSetDayOpen,
    handleAddRange: editor.handleAddRange,
    handlePrevMonth: editor.handlePrevMonth,
    handleNextMonth: editor.handleNextMonth,
    handleToggleCustomDate: editor.handleToggleCustomDate,
    handleSubmit,
    // While the latest hours failed to load, the form's own reset is the retry.
    reset: hoursReloadFailed ? () => void reloadLatestHours() : reset,
    resetLabel: hoursReloadFailed ? HOURS_RELOAD_ACTION : undefined,
  };
}

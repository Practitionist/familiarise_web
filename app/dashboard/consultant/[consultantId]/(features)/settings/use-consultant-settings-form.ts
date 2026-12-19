"use client";

import { z } from "zod";
import { ScheduleType } from "@prisma/client";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "components/ui/use-toast";
import { ToastAction } from "components/ui/toast";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { TConsultantProfile } from "types/consultant";
import { useTimezone } from "@/hooks/useTimezone";
import {
  availabilitySaveBlocker,
  validateTimeSlot,
  validateAllSlotsDetailed,
} from "@/utils/scheduling-engine/interval-validation";
import {
  formatSlotsForApi,
  gridSnapNotice,
  normaliseSlotToSchedulingGrid,
} from "@/utils/schedule/formatting";
import { reportSentryError } from "@/lib/observability/report";
import {
  isExpectedRefusal,
  userMessageFrom,
} from "@/lib/errors/client-refusal";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import type { SlotsType } from "@/utils/schedule/types";
import {
  consultantSettingsQueryKey,
  customDateKey,
  customWindowRefusalMessage,
  getInitialCustomSlots,
  getInitialFormData,
  getInitialWeeklySlots,
  settingsSavePayload,
  weeklyScheduleZone,
  type HoursOnTheWire,
  type SettingsSaveBody,
  type Domain,
  type FormData,
  type SubDomain,
  type Tag,
} from "./settings";
import type { Option } from "./sections/ProfileSection";
import { SCHEDULE_LOCK_FALLBACK, scheduleLockReason } from "./schedule-lock";
import { fetchConsultantData } from "../../utils/fetchHelpers";
import {
  availabilitySavePreviewSchema,
  type AvailabilitySavePreview,
} from "@/schemas/availability-preview";
import { AVAILABILITY_CHANGED } from "@/schemas/consultant-settings";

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
 * its own fields. `PUT /api/user/consultants/[id]` wants the profile fields on
 * every call; only a page with `hours` adds the schedule, with the digest of
 * the hours it loaded, so a save from an older copy is refused, not applied.
 */
export function useConsultantSettingsForm(
  consultant: TConsultantProfile,
  {
    content = false,
    scheduleSwitch = false,
    hours = false,
  }: SettingsFormOptions = {},
) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  // Custom rows are instants shown and edited in the browser zone (UTC until it
  // is known); weekly rows are wall-clock hours edited in the zone they are kept in.
  const { timezone, isLoading: timezoneLoading } = useTimezone();
  const customTimezone = timezone || "UTC";
  const profileTimezone = consultant.user?.timezone || null;
  const weeklyTimezone = weeklyScheduleZone(
    consultant,
    profileTimezone ?? timezone ?? "UTC",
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
  const [weeklySlots, setWeeklySlots] = useState<SlotsType>({});
  const [customSlots, setCustomSlots] = useState<SlotsType>({});
  const [currentDate, setCurrentDate] = useState(new Date());
  const [scheduleType, setScheduleType] = useState<ScheduleType>(
    consultant.scheduleType,
  );
  const [formData, setFormData] = useState<FormData>(
    getInitialFormData(consultant),
  );
  const [domains, setDomains] = useState<Domain[]>([]);
  const [subDomains, setSubDomains] = useState<SubDomain[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [canSwitchSchedule, setCanSwitchSchedule] = useState(true);
  const [scheduleSwitchBlockedReason, setScheduleSwitchBlockedReason] =
    useState<string | null>(null);
  const [availabilityDigest, setAvailabilityDigest] = useState(
    consultant.availabilityDigest,
  );
  const [hoursReloadFailed, setHoursReloadFailed] = useState(false);
  // Closes the lasting reload-failed toast; replaced, cleared or unmounted, the effect below dismisses it.
  const [dismissReloadFailed, setDismissReloadFailed] = useState<
    (() => void) | null
  >(null);
  useEffect(() => () => dismissReloadFailed?.(), [dismissReloadFailed]);

  // Set by every hours edit, cleared when a whole profile's hours are installed.
  const hoursEdited = useRef(false);

  /** Puts one profile's rows, schedule type and digest in the form together. */
  const installHours = useCallback(
    (profile: TConsultantProfile, zone: string) => {
      hoursEdited.current = false;
      setWeeklySlots(getInitialWeeklySlots(profile));
      setCustomSlots(getInitialCustomSlots(profile, zone));
      setScheduleType(profile.scheduleType);
      setFormData((prev) =>
        prev.scheduleType === profile.scheduleType
          ? prev
          : { ...prev, scheduleType: profile.scheduleType },
      );
      setAvailabilityDigest(profile.availabilityDigest);
    },
    [],
  );

  // An untouched form takes a refetched profile's hours whole; an edited one
  // keeps its draft and the digest it was made from until it is reloaded or reset.
  useEffect(() => {
    if (timezoneLoading || !timezone || hoursEdited.current) return;
    installHours(consultant, timezone);
  }, [consultant, timezone, timezoneLoading, installHours]);

  useEffect(() => {
    if (!scheduleSwitch) return;
    async function checkScheduleSwitchEligibility() {
      try {
        const res = await fetch(
          `/api/user/consultants/${consultant.id}/can-switch-schedule`,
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
  }, [consultant.id, scheduleSwitch]);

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
      hoursEdited.current = true;
      React.startTransition(() => {
        setScheduleType(scheduleTypeValue);
        setFormData((prev) => ({ ...prev, scheduleType: scheduleTypeValue }));
        // Clear the inactive type's slots so they can't leak into the payload.
        if (scheduleTypeValue === ScheduleType.WEEKLY) {
          setCustomSlots({});
        } else {
          setWeeklySlots({});
        }
      });
    },
    [canSwitchSchedule, scheduleType, scheduleSwitchBlockedReason, toast],
  );

  const handleAddSlot = useCallback(
    (day: string) => {
      hoursEdited.current = true;
      React.startTransition(() => {
        const updateSlots = (prev: SlotsType) => ({
          ...prev,
          [day]: [
            ...(prev[day] || []),
            { startTime: "", endTime: "", isValid: false },
          ],
        });
        if (scheduleType === ScheduleType.WEEKLY) {
          setWeeklySlots(updateSlots);
        } else {
          setCustomSlots(updateSlots);
        }
      });
    },
    [scheduleType],
  );

  const handleUpdateSlot = useCallback(
    (
      day: string,
      index: number,
      field: "startTime" | "endTime",
      value: string,
    ) => {
      hoursEdited.current = true;
      React.startTransition(() => {
        const currentSlots =
          scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots;
        const setSlots =
          scheduleType === ScheduleType.WEEKLY
            ? setWeeklySlots
            : setCustomSlots;
        // Snap BEFORE validating, so the row that gets validated is the row that
        // will be published. The picker steps by 15 minutes but publication is
        // on the 30-minute grid, and whether a 15-minute value is already on it
        // depends on the consultant's offset — 09:00 is 03:30Z in IST and
        // 03:15Z in Kathmandu. Normalising here rather than only at the save
        // means the input itself shows the published time the moment it is
        // picked, instead of the consultant watching it change under a refetch.
        // Both boundaries move by the same delta, so the duration they typed is
        // preserved exactly.
        const typedSlot = {
          ...currentSlots[day][index],
          [field]: value,
          isOvernightUTC: undefined,
        };
        const snappedSlot = normaliseSlotToSchedulingGrid(
          typedSlot,
          scheduleType === ScheduleType.WEEKLY
            ? weeklyTimezone
            : customTimezone,
        );
        const editedSlot = {
          ...snappedSlot,
          snapNotice: gridSnapNotice(typedSlot, snappedSlot),
        };
        const validationResult = validateTimeSlot(
          editedSlot,
          currentSlots[day]?.filter((_, i) => i !== index) || [],
        );
        setSlots((prev) => ({
          ...prev,
          [day]: [
            ...(prev[day] || []).slice(0, index),
            validationResult,
            ...(prev[day] || []).slice(index + 1),
          ],
        }));
      });
    },
    [scheduleType, weeklySlots, customSlots, customTimezone, weeklyTimezone],
  );

  const handleDeleteSlot = useCallback(
    (day: string, index: number) => {
      hoursEdited.current = true;
      React.startTransition(() => {
        const deleteSlot = (prev: SlotsType) => {
          const updatedSlots = {
            ...prev,
            [day]: prev[day].filter((_, i) => i !== index),
          };
          if (updatedSlots[day].length === 0) delete updatedSlots[day];
          return updatedSlots;
        };
        if (scheduleType === ScheduleType.WEEKLY) {
          setWeeklySlots(deleteSlot);
        } else {
          setCustomSlots(deleteSlot);
        }
      });
    },
    [scheduleType],
  );

  const handlePrevMonth = useCallback(() => {
    setCurrentDate(
      (prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1),
    );
  }, []);

  const handleNextMonth = useCallback(() => {
    setCurrentDate(
      (prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1),
    );
  }, []);

  const handleToggleCustomDate = useCallback(
    (dateString: string, isSelected: boolean) => {
      hoursEdited.current = true;
      React.startTransition(() => {
        setCustomSlots((prev) => {
          const next = { ...prev };
          if (isSelected) {
            delete next[dateString];
          } else {
            next[dateString] = [{ startTime: "", endTime: "", isValid: false }];
          }
          return next;
        });
      });
    },
    [],
  );

  const reset = useCallback(() => {
    React.startTransition(() => {
      setFormData(getInitialFormData(consultant));
      installHours(consultant, customTimezone);
    });
  }, [consultant, customTimezone, installHours]);

  /** Why the form cannot be sent as it stands, or null. */
  const submitRefusal = (): string | null => {
    if (hours && hoursReloadFailed) return HOURS_RELOAD_FAILED_MESSAGE;
    if (hours) {
      const refusal = slotsRefusal(
        scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots,
      );
      if (refusal) return refusal;
    }
    return formData.domainId ? null : "Please select a domain before saving.";
  };

  /** The hours on screen, with the digest of the schedule they were loaded from. */
  const hoursOnTheWire = (): HoursOnTheWire => ({
    digest: availabilityDigest ?? "",
    scheduleType,
    ...(scheduleType === ScheduleType.WEEKLY
      ? {
          weeklyTimezone,
          availabilityWindowsWeekly: formatSlotsForApi(
            weeklySlots,
            true,
            weeklyTimezone,
          ),
        }
      : {
          availabilityWindowsCustom: formatSlotsForApi(
            customSlots,
            false,
            customTimezone,
          ),
        }),
  });

  /**
   * Asks first when the new hours leave bookings outside them or a weekly save
   * would remove custom dates; the save then waits for the confirm.
   */
  const previewThenSave = async (updatedData: SettingsSaveBody) => {
    const previewResponse = await fetch(
      `/api/user/consultants/${consultant.id}?preview=availability`,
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
    if (!consultant?.id) return;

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
    let updatedConsultant: TConsultantProfile;
    try {
      updatedConsultant = await fetchConsultantData(consultant.id);
    } catch {
      return false;
    }
    installHours(updatedConsultant, customTimezone);
    setFormData(getInitialFormData(updatedConsultant));
    queryClient.setQueryData(
      consultantSettingsQueryKey(consultant.id),
      updatedConsultant,
    );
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
    if (!consultant?.id) return;
    const response = await fetch(`/api/user/consultants/${consultant.id}`, {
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
        subsystem: "consultants",
        op: "ConsultantSettingsForm.save",
        extra: { consultantId: consultant?.id, scheduleType },
      });
    }
    console.error("Error updating settings:", error);
    const description = isExpectedRefusal(error)
      ? (customWindowRefusalMessage(
          error,
          sent?.availability?.availabilityWindowsCustom,
          customTimezone,
        ) ?? userMessageFrom(error))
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
    : availabilitySaveBlocker(
        scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots,
      );

  return {
    saveBlockedReason,
    hoursReloadFailed,
    pendingSave,
    confirmPendingSave,
    cancelPendingSave: () => setPendingSave(null),
    timezoneLoading,
    browserTimezone: timezone,
    profileTimezone,
    weeklyTimezone,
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
    // Today in the zone custom dates are edited in; an earlier day is wholly over.
    customTodayKey: customDateKey(new Date(), customTimezone),
    currentDate,
    handleInputChange,
    handleDomainChange,
    handleSubDomainChange,
    handleTagChange,
    handleScheduleTypeChange,
    handleAddSlot,
    handleUpdateSlot,
    handleDeleteSlot,
    handlePrevMonth,
    handleNextMonth,
    handleToggleCustomDate,
    handleSubmit,
    // While the latest hours failed to load, the form's own reset is the retry.
    reset: hoursReloadFailed ? () => void reloadLatestHours() : reset,
    resetLabel: hoursReloadFailed ? HOURS_RELOAD_ACTION : undefined,
  };
}

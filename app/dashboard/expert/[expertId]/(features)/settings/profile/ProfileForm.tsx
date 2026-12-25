"use client";

import { useQueryClient } from "@tanstack/react-query";
import type { TExpertProfile } from "types/expert";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import type {
  ProfileMediaChange,
  ProfileMediaValues,
} from "@/components/profile/ProfileMediaSection";
import { ProfileSection } from "../sections/ProfileSection";
import { useExpertSettingsForm } from "../use-expert-settings-form";
import {
  expertSettingsQueryKey,
  getInitialFormData,
  type FormData,
} from "../settings";

/** The number field hands back text, so "11" and 11 are the same answer. */
const comparable = (data: FormData) =>
  JSON.stringify({ ...data, experience: Number(data.experience) });

/** The Profile section's form — the domain lists ride in with `content`; it never sends hours. */
export function ProfileForm({ expert }: Readonly<{ expert: TExpertProfile }>) {
  const form = useExpertSettingsForm(expert, { content: true });
  const queryClient = useQueryClient();
  const media: ProfileMediaValues = {
    expertProfileId: expert.id,
    name: expert.user?.name ?? "",
    avatar: expert.user?.image ?? null,
    displayImage: expert.user?.profileDisplayImage ?? null,
    coverImage: expert.coverImagePath ?? null,
    introVideo: expert.videoIntroPath
      ? {
          url: expert.videoIntroPath,
          durationSeconds: expert.videoIntroDurationSeconds ?? null,
        }
      : null,
  };

  // Each upload is already saved; the cached profile takes the new value so
  // the uploaders and a later visit show it without a refetch.
  const onMediaChange = (change: ProfileMediaChange) => {
    queryClient.setQueryData<TExpertProfile>(
      expertSettingsQueryKey(expert.id),
      (previous) => (previous ? applyMediaChange(previous, change) : previous),
    );
    // The commit cleared the pasted link; the form must not save it back.
    if (change.field === "introVideo" && change.value) {
      form.setFormData((prev) => ({ ...prev, videoIntroUrl: "" }));
    }
  };

  if (form.isContentLoading || form.timezoneLoading) {
    return <SettingsBodySkeleton wide />;
  }

  if (form.contentError && form.domains.length === 0) {
    return (
      <ErrorState
        title="Couldn't load settings data"
        description="The domain and expertise options failed to load. Please retry."
        onRetry={() => void form.fetchContentData()}
        retryLabel="Retry"
      />
    );
  }

  const isDirty =
    comparable(form.formData) !== comparable(getInitialFormData(expert));

  return (
    <form
      onSubmit={form.handleSubmit}
      className="space-y-6"
      aria-label="Profile form"
    >
      <ProfileSection
        formData={form.formData}
        setFormData={form.setFormData}
        domains={form.domains}
        subDomainOptions={form.subDomainOptions}
        tagOptions={form.tagOptions}
        onInputChange={form.handleInputChange}
        onDomainChange={form.handleDomainChange}
        onSubDomainChange={form.handleSubDomainChange}
        onTagChange={form.handleTagChange}
        media={media}
        onMediaChange={onMediaChange}
      />
      <SettingsSaveBar
        isSaving={form.isSaving}
        isDirty={isDirty}
        onReset={form.reset}
        saveBlockedReason={
          form.formData.domainId
            ? null
            : "Choose your field of expertise to save."
        }
        guardLeave
      />
    </form>
  );
}

function applyMediaChange(
  expert: TExpertProfile,
  change: ProfileMediaChange,
): TExpertProfile {
  switch (change.field) {
    case "avatar":
      return {
        ...expert,
        user: { ...expert.user, image: change.value },
      };
    case "displayImage":
      return {
        ...expert,
        user: { ...expert.user, profileDisplayImage: change.value },
      };
    case "coverImage":
      return { ...expert, coverImagePath: change.value };
    case "introVideo":
      return {
        ...expert,
        videoIntroPath: change.value?.url ?? null,
        videoIntroDurationSeconds: change.value?.durationSeconds ?? null,
        ...(change.value ? { videoIntroUrl: null } : {}),
      };
  }
}

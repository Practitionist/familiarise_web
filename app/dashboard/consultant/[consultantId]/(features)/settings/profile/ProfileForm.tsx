"use client";

import { useQueryClient } from "@tanstack/react-query";
import { SettingsIcon } from "lucide-react";
import type { TConsultantProfile } from "types/consultant";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/dashboard/DataCard";
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import type {
  ProfileMediaChange,
  ProfileMediaValues,
} from "@/components/profile/ProfileMediaSection";
import { ProfileSection } from "../sections/ProfileSection";
import { SettingsFormActions } from "../SettingsFormActions";
import { AvailabilitySaveConfirm } from "../AvailabilitySaveConfirm";
import { useConsultantSettingsForm } from "../use-consultant-settings-form";
import { consultantSettingsQueryKey } from "../settings";

/** The Profile section's form — the domain lists ride in with `content`. */
export function ProfileForm({
  consultant,
}: Readonly<{ consultant: TConsultantProfile }>) {
  const form = useConsultantSettingsForm(consultant, { content: true });
  const queryClient = useQueryClient();
  const media: ProfileMediaValues = {
    consultantProfileId: consultant.id,
    name: consultant.user?.name ?? "",
    avatar: consultant.user?.image ?? null,
    displayImage: consultant.user?.profileDisplayImage ?? null,
    coverImage: consultant.coverImagePath ?? null,
    introVideo: consultant.videoIntroPath
      ? {
          url: consultant.videoIntroPath,
          durationSeconds: consultant.videoIntroDurationSeconds ?? null,
        }
      : null,
  };

  // Each upload is already saved; the cached profile takes the new value so
  // the uploaders and a later visit show it without a refetch.
  const onMediaChange = (change: ProfileMediaChange) => {
    queryClient.setQueryData<TConsultantProfile>(
      consultantSettingsQueryKey(consultant.id),
      (previous) => (previous ? applyMediaChange(previous, change) : previous),
    );
    // The commit cleared the pasted link; the form must not save it back.
    if (change.field === "introVideo" && change.value) {
      form.setFormData((prev) => ({ ...prev, videoIntroUrl: "" }));
    }
  };

  if (form.isContentLoading || form.timezoneLoading) {
    return <SettingsBodySkeleton />;
  }

  if (form.contentError && form.domains.length === 0) {
    return (
      <Card>
        <CardContent className="py-6">
          <EmptyState
            icon={SettingsIcon}
            title="Couldn't load settings data"
            description="The domain and expertise options failed to load. Please retry."
            action={
              <Button
                type="button"
                variant="outline"
                onClick={() => void form.fetchContentData()}
              >
                Retry
              </Button>
            }
          />
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <form
        onSubmit={form.handleSubmit}
        className="space-y-6"
        aria-label="Profile form"
      >
        <Card>
          <CardContent className="p-6 space-y-8">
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
          </CardContent>
        </Card>
        <SettingsFormActions isSaving={form.isSaving} onReset={form.reset} />
      </form>
      {/* Outside the form: the dialog's own submit must not resubmit it. */}
      <AvailabilitySaveConfirm
        consultantId={consultant.id}
        preview={form.pendingSave?.preview ?? null}
        saved={form.pendingSave?.saved ?? false}
        onConfirm={form.confirmPendingSave}
        onClose={form.cancelPendingSave}
      />
    </>
  );
}

function applyMediaChange(
  consultant: TConsultantProfile,
  change: ProfileMediaChange,
): TConsultantProfile {
  switch (change.field) {
    case "avatar":
      return {
        ...consultant,
        user: { ...consultant.user, image: change.value },
      };
    case "displayImage":
      return {
        ...consultant,
        user: { ...consultant.user, profileDisplayImage: change.value },
      };
    case "coverImage":
      return { ...consultant, coverImagePath: change.value };
    case "introVideo":
      return {
        ...consultant,
        videoIntroPath: change.value?.url ?? null,
        videoIntroDurationSeconds: change.value?.durationSeconds ?? null,
        ...(change.value ? { videoIntroUrl: null } : {}),
      };
  }
}

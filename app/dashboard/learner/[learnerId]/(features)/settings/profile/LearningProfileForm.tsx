"use client";

import * as Sentry from "@sentry/nextjs";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel } from "@/components/dashboard/Panel";
import {
  CommaListInput,
  SettingsField,
} from "@/components/dashboard/SettingsFields";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import React, { useEffect, useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { createLearnerQueries } from "@/lib/dashboard-queries";
import { CareerStage, BudgetPreference } from "@prisma/client";
import { EducationSection } from "@/app/form/onboarding/components/experience/EducationSection";
import type { Education as EducationForm } from "@/app/form/onboarding/components/experience/EducationSection";
import { WorkExperienceSection } from "@/app/form/onboarding/components/experience/WorkExperienceSection";
import { useUser } from "../../../UserContext";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import type { WorkExperience as WorkExperienceForm } from "@/app/form/onboarding/components/experience/WorkExperienceSection";

interface LearningProfileFormProps {
  learnerId: string;
}

interface ProfileFormData {
  aboutMe: string | null;
  preferredLanguage: string | null;
  careerStage: CareerStage | null;
  skillsToDevelop: string[];
  budgetPreference: BudgetPreference | null;
  goals: string | null;
}

/** Settings › Learning profile: the learner's own fields and background, saved together. */
export default function LearningProfileForm({
  learnerId,
}: Readonly<LearningProfileFormProps>) {
  const { toast } = useToast();
  const { userDetails } = useUser();
  const [isSaving, setIsSaving] = React.useState(false);

  const settingsQuery = createLearnerQueries(learnerId).settings;
  const {
    data: learnerData,
    isLoading,
    error,
    refetch,
  } = useQuery(settingsQuery);

  const [profileSettings, setProfileSettings] = React.useState<ProfileFormData>(
    {
      aboutMe: null,
      preferredLanguage: null,
      goals: null,
      careerStage: null,
      skillsToDevelop: [],
      budgetPreference: null,
    },
  );

  const [educationList, setEducationList] = React.useState<EducationForm[]>([]);
  const [workExperienceList, setWorkExperienceList] = React.useState<
    WorkExperienceForm[]
  >([]);

  const handleProfileChange = (
    e: React.ChangeEvent<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >,
  ) => {
    const { name, value } = e.target;
    setProfileSettings((prev) => ({
      ...prev,
      [name]: value,
    }));
  };

  // The saved values from the last load: Reset restores them and the save bar
  // shows only while the form differs from them.
  const saved = useMemo(() => {
    if (!learnerData) return null;
    // The settings query uses TLearnerProfileWithBackground, so
    // user.educations and user.workExperiences are properly typed.
    const { user } = learnerData;
    return {
      profileSettings: {
        aboutMe: learnerData.aboutMe,
        preferredLanguage: learnerData.preferredLanguage,
        goals: learnerData.goals,
        careerStage: learnerData.careerStage ?? null,
        skillsToDevelop: learnerData.skillsToDevelop ?? [],
        budgetPreference: learnerData.budgetPreference ?? null,
      } satisfies ProfileFormData,
      educationList: (user?.educations ?? []).map((edu): EducationForm => ({
        id: edu.id,
        institution: edu.institution,
        institutionDomain: edu.institutionDomain ?? undefined,
        degree: edu.degree,
        fieldOfStudy: edu.fieldOfStudy ?? undefined,
        startYear: edu.startYear ?? undefined,
        endYear: edu.endYear ?? undefined,
        grade: edu.grade ?? undefined,
        activities: edu.activities ?? undefined,
        description: edu.description ?? undefined,
      })),
      workExperienceList: (user?.workExperiences ?? []).map(
        (we): WorkExperienceForm => ({
          id: we.id,
          company: we.company,
          companyDomain: we.companyDomain ?? undefined,
          title: we.title,
          location: we.location ?? undefined,
          startDate: new Date(we.startDate),
          endDate: we.endDate ? new Date(we.endDate) : undefined,
          isCurrent: we.isCurrent,
          description: we.description ?? undefined,
        }),
      ),
    };
  }, [learnerData]);

  const restore = useCallback(() => {
    if (!saved) return;
    setProfileSettings(saved.profileSettings);
    setEducationList(saved.educationList);
    setWorkExperienceList(saved.workExperienceList);
  }, [saved]);

  useEffect(() => {
    restore();
  }, [restore]);

  const isDirty =
    !!saved &&
    JSON.stringify({ profileSettings, educationList, workExperienceList }) !==
      JSON.stringify(saved);

  const handleEducationUpdate = useCallback((updated: EducationForm[]) => {
    setEducationList(updated);
  }, []);

  const handleWorkExperienceUpdate = useCallback(
    (updated: WorkExperienceForm[]) => {
      setWorkExperienceList(updated);
    },
    [],
  );

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setIsSaving(true);

      // Save profile settings
      const profileResponse = await fetch(`/api/user/learners/${learnerId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(profileSettings),
      });
      if (!profileResponse.ok) throw new Error("Failed to update profile");

      // Save education and work experience via the user's onboarding endpoint
      // Get userId from learner data
      const userId = learnerData?.user?.id;
      if (userId) {
        const bgResponse = await fetchWithReauth(`/api/user/${userId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            educationHistory: educationList.map((edu) => ({
              institution: edu.institution,
              institutionDomain: edu.institutionDomain,
              degree: edu.degree,
              fieldOfStudy: edu.fieldOfStudy,
              startYear: edu.startYear,
              endYear: edu.endYear,
              grade: edu.grade,
              activities: edu.activities,
              description: edu.description,
            })),
            workExperiences: workExperienceList.map((we) => ({
              company: we.company,
              companyDomain: we.companyDomain,
              title: we.title,
              location: we.location,
              startDate: we.startDate,
              endDate: we.endDate,
              isCurrent: we.isCurrent,
              description: we.description,
            })),
          }),
        });
        if (!bgResponse.ok) {
          // Profile saved but background details didn't — say so instead of
          // reporting blanket success; the form stays dirty for a retry.
          toast({
            title: "Partially saved",
            description:
              "Your profile was saved, but education/work experience failed to update. Please try saving again.",
            variant: "destructive",
          });
          return;
        }
      }

      toast({ title: "Learning profile saved" });

      await refetch();
    } catch (error) {
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        { tags: { subsystem: "client" } },
      );
      toast({
        title: "Couldn't save your learning profile",
        description: "Failed to save settings. Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return <SettingsBodySkeleton wide />;
  }

  // A failed load shows an error, never a blank form that reads as empty settings.
  if (error && !learnerData) {
    return (
      <ErrorState
        title="Couldn't load your learning profile"
        error={error}
        onRetry={() => void refetch()}
      />
    );
  }

  // Only the learner edits this profile; an operator viewing it gets no form to save.
  if (learnerData?.user?.id !== userDetails?.id) {
    return (
      <Panel padded>
        <p className="text-sm text-muted-foreground">
          Only the learner can see and edit their learning profile.
        </p>
      </Panel>
    );
  }

  const grid = "grid gap-5 lg:grid-cols-2";

  return (
    <form
      onSubmit={handleSave}
      className="space-y-6"
      aria-label="Learning profile"
    >
      <Panel title="About you" padded>
        <div className={grid}>
          <SettingsField id="preferredLanguage" label="Preferred language">
            <Input
              id="preferredLanguage"
              name="preferredLanguage"
              className="h-10"
              value={profileSettings.preferredLanguage ?? ""}
              onChange={handleProfileChange}
              placeholder="Your preferred language"
            />
          </SettingsField>
          <SettingsField id="careerStage" label="Career stage">
            <Select
              value={profileSettings.careerStage ?? ""}
              onValueChange={(value) =>
                setProfileSettings((prev) => ({
                  ...prev,
                  careerStage: value as CareerStage,
                }))
              }
            >
              <SelectTrigger id="careerStage" className="h-10">
                <SelectValue placeholder="Select your career stage" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={CareerStage.STUDENT}>Student</SelectItem>
                <SelectItem value={CareerStage.EARLY_CAREER}>
                  Early career (0-3 years)
                </SelectItem>
                <SelectItem value={CareerStage.MID_CAREER}>
                  Mid career (3-10 years)
                </SelectItem>
                <SelectItem value={CareerStage.SENIOR}>
                  Senior (10+ years)
                </SelectItem>
                <SelectItem value={CareerStage.EXECUTIVE}>Executive</SelectItem>
              </SelectContent>
            </Select>
          </SettingsField>
          <SettingsField id="aboutMe" label="About me" wide>
            <Textarea
              id="aboutMe"
              name="aboutMe"
              className="min-h-28"
              value={profileSettings.aboutMe ?? ""}
              onChange={handleProfileChange}
              placeholder="Tell us about yourself"
            />
          </SettingsField>
          <SettingsField id="goals" label="Goals" wide>
            <Textarea
              id="goals"
              name="goals"
              className="min-h-28"
              value={profileSettings.goals ?? ""}
              onChange={handleProfileChange}
              placeholder="What you hope to achieve"
            />
          </SettingsField>
        </div>
      </Panel>

      <Panel title="Work experience">
        <WorkExperienceSection
          rows
          experiences={workExperienceList}
          onUpdate={handleWorkExperienceUpdate}
        />
      </Panel>

      <Panel title="Education">
        <EducationSection
          rows
          education={educationList}
          onUpdate={handleEducationUpdate}
        />
      </Panel>

      <Panel title="Career preferences" padded>
        <div className={grid}>
          <SettingsField id="skillsToDevelop" label="Skills to develop">
            <CommaListInput
              id="skillsToDevelop"
              className="h-10"
              value={profileSettings.skillsToDevelop ?? []}
              onChange={(skillsToDevelop) =>
                setProfileSettings((prev) => ({ ...prev, skillsToDevelop }))
              }
              placeholder="React, Python, Leadership (comma-separated)"
            />
          </SettingsField>
          <SettingsField id="budgetPreference" label="Budget preference">
            <Select
              value={profileSettings.budgetPreference ?? ""}
              onValueChange={(value) =>
                setProfileSettings((prev) => ({
                  ...prev,
                  budgetPreference: value as BudgetPreference,
                }))
              }
            >
              <SelectTrigger id="budgetPreference" className="h-10">
                <SelectValue placeholder="Select budget preference" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={BudgetPreference.BUDGET}>Budget</SelectItem>
                <SelectItem value={BudgetPreference.MODERATE}>
                  Moderate
                </SelectItem>
                <SelectItem value={BudgetPreference.PREMIUM}>
                  Premium
                </SelectItem>
                <SelectItem value={BudgetPreference.FLEXIBLE}>
                  Flexible
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingsField>
        </div>
      </Panel>

      <SettingsSaveBar
        isSaving={isSaving}
        isDirty={isDirty}
        onReset={restore}
        guardLeave
      />
    </form>
  );
}

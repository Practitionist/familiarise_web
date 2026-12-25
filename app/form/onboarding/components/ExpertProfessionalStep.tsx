"use client";

import { useState, useEffect } from "react";
import { Panel } from "@/components/onboarding/parts";
import ExpertProfileForm from "./ExpertProfileForm";
import {
  WorkExperienceSection,
  type WorkExperience,
} from "./experience/WorkExperienceSection";
import {
  EducationSection,
  type Education,
} from "./experience/EducationSection";
import {
  CertificationsSection,
  type Certification,
} from "./experience/CertificationsSection";
import AchievementsSection, {
  type Achievement,
} from "./experience/AchievementsSection";
import type { OnboardingFormData } from "@/utils/onboarding";
import type { PersonalInfoAndRole } from "@/schemas/user";

interface ExpertProfessionalStepProps {
  onNext: (data: Partial<OnboardingFormData>) => void;
  onBack: () => void;
  /** Field-level autosave: unsubmitted edits on this step. */
  onDraftChange?: (partial: Record<string, unknown>) => void;
  initialData: Partial<OnboardingFormData>;
  personalInfo: PersonalInfoAndRole;
}

export default function ExpertProfessionalStep({
  onNext,
  onBack,
  onDraftChange,
  initialData,
  personalInfo,
}: ExpertProfessionalStepProps) {
  // Professional background state
  const [workExperiences, setWorkExperiences] = useState<WorkExperience[]>(() =>
    (initialData?.workExperiences || []).map((exp, i) => ({
      ...exp,
      id: exp.id || `work_init_${i}`,
    })),
  );
  const [education, setEducation] = useState<Education[]>(() =>
    (initialData?.educationHistory || []).map((edu, i) => ({
      ...edu,
      id: edu.id || `edu_init_${i}`,
    })),
  );
  const [certifications, setCertifications] = useState<Certification[]>(() =>
    (initialData?.certificationsList || []).map((cert, i) => ({
      ...cert,
      id: cert.id || `cert_init_${i}`,
    })),
  );
  const [achievements, setAchievements] = useState<Achievement[]>(() =>
    (initialData?.achievements || []).map((ach, i) => ({
      ...ach,
      id: ach.id || `ach_init_${i}`,
    })),
  );

  // Sync professional background state when initialData changes (back navigation)
  useEffect(() => {
    if (initialData) {
      setWorkExperiences(
        (initialData.workExperiences || []).map((exp, i) => ({
          ...exp,
          id: exp.id || `work_init_${i}`,
        })),
      );
      setEducation(
        (initialData.educationHistory || []).map((edu, i) => ({
          ...edu,
          id: edu.id || `edu_init_${i}`,
        })),
      );
      setCertifications(
        (initialData.certificationsList || []).map((cert, i) => ({
          ...cert,
          id: cert.id || `cert_init_${i}`,
        })),
      );
      setAchievements(
        (initialData.achievements || []).map((ach, i) => ({
          ...ach,
          id: ach.id || `ach_init_${i}`,
        })),
      );
    }
  }, [initialData]);

  useEffect(() => {
    onDraftChange?.({
      workExperiences,
      educationHistory: education,
      certificationsList: certifications,
      achievements: achievements.map(({ id: _id, ...rest }) => rest),
    });
  }, [onDraftChange, workExperiences, education, certifications, achievements]);

  const handleNext = (data: Partial<OnboardingFormData>) => {
    onNext({
      ...data,
      workExperiences,
      educationHistory: education,
      certificationsList: certifications,
      achievements: achievements.map(({ id: _id, ...rest }) => rest),
    });
  };

  return (
    <ExpertProfileForm
      onNext={handleNext}
      onBack={onBack}
      onDraftChange={onDraftChange}
      initialData={initialData}
      personalInfo={personalInfo}
    >
      <Panel
        title="Your background"
        sub="Optional. Add what you have now, and the rest later from your dashboard."
      >
        <div className="divide-y divide-zinc-200 border-t border-zinc-200">
          <div className="py-4">
            <h3 className="mb-2 font-bold">Work experience</h3>
            <WorkExperienceSection
              experiences={workExperiences}
              onUpdate={setWorkExperiences}
            />
          </div>
          <div className="py-4">
            <h3 className="mb-2 font-bold">Education</h3>
            <EducationSection education={education} onUpdate={setEducation} />
          </div>
          <div className="py-4">
            <h3 className="mb-2 font-bold">Certifications</h3>
            <CertificationsSection
              certifications={certifications}
              onUpdate={setCertifications}
            />
          </div>
          <div className="pt-4">
            <h3 className="mb-2 font-bold">Achievements and portfolio</h3>
            <AchievementsSection
              achievements={achievements}
              onUpdate={setAchievements}
            />
          </div>
        </div>
      </Panel>
    </ExpertProfileForm>
  );
}

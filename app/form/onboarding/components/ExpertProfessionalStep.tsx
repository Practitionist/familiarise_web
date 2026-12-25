"use client";

import { useState, useEffect } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import {
  Briefcase,
  GraduationCap,
  Award,
  Trophy,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import {
  ExpertProfileFormSchema,
  type OnboardingFormData,
} from "@/utils/onboarding";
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
  const [activeTab, setActiveTab] = useState("expertise");
  const [expertiseData, setExpertiseData] =
    useState<Partial<OnboardingFormData> | null>(null);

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

  // If expertise data was already filled (coming back), pre-populate
  useEffect(() => {
    // Answers kept by Back are unchecked: the next tab opens only for a whole form.
    if (ExpertProfileFormSchema.safeParse(initialData).success) {
      setExpertiseData(initialData);
    }
  }, [initialData]);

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
      ...(expertiseData ?? {}),
      workExperiences,
      educationHistory: education,
      certificationsList: certifications,
      achievements: achievements.map(({ id: _id, ...rest }) => rest),
    });
  }, [
    onDraftChange,
    expertiseData,
    workExperiences,
    education,
    certifications,
    achievements,
  ]);

  const handleExpertiseNext = (data: Partial<OnboardingFormData>) => {
    setExpertiseData(data);
    setActiveTab("experience");
  };

  const handleFinalNext = () => {
    onNext({
      ...expertiseData,
      workExperiences,
      educationHistory: education,
      certificationsList: certifications,
      achievements: achievements.map(({ id: _id, ...rest }) => rest),
    });
  };

  return (
    <div className="space-y-4">
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="expertise">Expertise</TabsTrigger>
          <TabsTrigger value="experience" disabled={!expertiseData}>
            Experience &amp; credentials{" "}
            <span className="ml-1 text-muted-foreground">(optional)</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="expertise" className="mt-4">
          <ExpertProfileForm
            onNext={handleExpertiseNext}
            onBack={onBack}
            onDraftChange={onDraftChange}
            initialData={expertiseData || initialData}
            personalInfo={personalInfo}
          />
        </TabsContent>

        <TabsContent value="experience" className="mt-4">
          <div className="space-y-6">
            {/* Optional is said at the point of use (the tab label and each
                section) and once here; no asterisks, no warning banner. */}
            <p className="text-sm text-muted-foreground">
              Everything on this tab is optional — you can add or edit it later
              from your dashboard. Profiles with work experience and credentials
              do receive more bookings, so add what you have.
            </p>

            {/* Work Experience */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <Briefcase className="w-5 h-5 text-primary" />
                  Work Experience{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    (optional)
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <WorkExperienceSection
                  experiences={workExperiences}
                  onUpdate={setWorkExperiences}
                />
              </CardContent>
            </Card>

            {/* Education */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <GraduationCap className="w-5 h-5 text-primary" />
                  Education{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    (optional)
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <EducationSection
                  education={education}
                  onUpdate={setEducation}
                />
              </CardContent>
            </Card>

            {/* Certifications */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <Award className="w-5 h-5 text-primary" />
                  Certifications{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    (optional)
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <CertificationsSection
                  certifications={certifications}
                  onUpdate={setCertifications}
                />
              </CardContent>
            </Card>

            {/* Achievements */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <Trophy className="w-5 h-5 text-primary" />
                  Achievements & Portfolio{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    (optional)
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <AchievementsSection
                  achievements={achievements}
                  onUpdate={setAchievements}
                />
              </CardContent>
            </Card>

            {/* Navigation */}
            <div className="flex justify-between pt-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => setActiveTab("expertise")}
              >
                <ChevronLeft className="w-4 h-4 mr-2" />
                Back to Expertise
              </Button>
              <div className="flex gap-2">
                {/* The explicit exit for an optional tab: same handler, the
                    lists are simply whatever the user added (often nothing). */}
                <Button type="button" variant="ghost" onClick={handleFinalNext}>
                  Skip for now
                </Button>
                <Button type="button" onClick={handleFinalNext}>
                  Continue
                  <ChevronRight className="w-4 h-4 ml-2" />
                </Button>
              </div>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

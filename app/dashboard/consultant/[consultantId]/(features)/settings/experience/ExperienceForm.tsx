"use client";

import { useState, type FormEvent } from "react";
import { useParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { Section } from "@/components/dashboard/Section";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import {
  WorkExperienceSection,
  type WorkExperience,
} from "@/app/form/onboarding/components/experience/WorkExperienceSection";
import {
  EducationSection,
  type Education,
} from "@/app/form/onboarding/components/experience/EducationSection";
import {
  CertificationsSection,
  type CertificateFiles,
  type Certification,
} from "@/app/form/onboarding/components/experience/CertificationsSection";
import {
  CertificateFileViewSchema,
  type CertificateFileView,
} from "@/lib/profiles/certificate-file-contract";
import AchievementsSection, {
  type Achievement,
} from "@/app/form/onboarding/components/experience/AchievementsSection";

interface Background {
  workExperiences: WorkExperience[];
  educationHistory: Education[];
  certificationsList: Certification[];
  achievements: Achievement[];
}

/** The saved lists, and each saved certification's file; files save on their own, outside the PUT. */
interface Loaded {
  background: Background;
  files: Record<string, CertificateFileView | null>;
}

const fileOf = (value: unknown): CertificateFileView | null => {
  const parsed = CertificateFileViewSchema.nullable().safeParse(value);
  return parsed.success ? parsed.data : null;
};

const EXPERIENCE_URL = "/api/consultant/experience";
const experienceKey = ["consultant-experience"] as const;

const toDate = (value: unknown) => (value ? new Date(value as string) : null);

type LoadedCertification = Certification & { file?: unknown };

/** JSON carries dates as strings; the onboarding cards format Date objects. */
function revive(
  data: Omit<Background, "certificationsList"> & {
    certificationsList: LoadedCertification[];
  },
): Loaded {
  return {
    background: {
      ...data,
      workExperiences: data.workExperiences.map((w) => ({
        ...w,
        startDate: toDate(w.startDate) ?? new Date(),
        endDate: toDate(w.endDate),
      })),
      certificationsList: data.certificationsList.map((loaded) => {
        const c: LoadedCertification = { ...loaded };
        delete c.file;
        return {
          ...c,
          issueDate: toDate(c.issueDate) ?? new Date(),
          expiryDate: toDate(c.expiryDate),
        };
      }),
    },
    files: Object.fromEntries(
      data.certificationsList.map((c) => [c.id, fileOf(c.file)]),
    ),
  };
}

async function readBackground(response: Response, fallback: string) {
  const body = (await requireJsonResponse(response, fallback)) as {
    data: Omit<Background, "certificationsList"> & {
      certificationsList: LoadedCertification[];
    };
  };
  return revive(body.data);
}

/**
 * The four onboarding lists, editable after onboarding (#1527 §14). The cards
 * are the onboarding step's own, so adding a role here looks and validates
 * exactly as it did the first time; one save replaces all four.
 */
export function ExperienceForm() {
  const { consultantId } = useParams<{ consultantId: string }>();
  const { data: session, isPending: isSessionPending } = useSession();
  // #1527 review — ADMIN/STAFF can reach this route on another consultant's
  // dashboard (the layout never gates it), but the API resolves the
  // signed-in user, not :consultantId. Without this check a non-owner
  // viewer silently saw and could overwrite THEIR OWN experience under
  // someone else's settings URL.
  const isOwnDashboard =
    (session?.user as { consultantProfileId?: string } | undefined)
      ?.consultantProfileId === consultantId;

  const query = useQuery({
    queryKey: experienceKey,
    queryFn: async () =>
      readBackground(
        await fetch(EXPERIENCE_URL, { cache: "no-store" }),
        "Couldn't load your experience",
      ),
    refetchOnWindowFocus: false,
    enabled: isOwnDashboard,
  });
  // File changes confirmed on this page outlive the keyed editor: a save response may predate them.
  const [confirmedFiles, setConfirmedFiles] = useState<
    Record<string, CertificateFileView | null>
  >({});

  if (isSessionPending || (isOwnDashboard && query.isLoading)) {
    return <SettingsBodySkeleton />;
  }
  if (!isOwnDashboard) {
    return (
      <p className="text-sm text-muted-foreground">
        Experience and education can only be viewed and edited from the
        owner&apos;s own dashboard.
      </p>
    );
  }
  if (query.isError || !query.data) {
    return (
      <ErrorState
        title="Couldn't load your experience"
        onRetry={() => void query.refetch()}
      />
    );
  }
  // Keyed by the load, so a save or refetch resets the lists to the server.
  return (
    <ExperienceEditor
      key={query.dataUpdatedAt}
      loaded={query.data}
      certificateFiles={{
        byId: { ...query.data.files, ...confirmedFiles },
        onChange: (id, file) =>
          setConfirmedFiles((prev) => ({ ...prev, [id]: file })),
      }}
    />
  );
}

function ExperienceEditor({
  loaded,
  certificateFiles,
}: Readonly<{ loaded: Loaded; certificateFiles: CertificateFiles }>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const initial = loaded.background;
  const [draft, setDraft] = useState<Background>(initial);
  const isDirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const set =
    <K extends keyof Background>(key: K) =>
    (value: Background[K]) =>
      setDraft((prev) => ({ ...prev, [key]: value }));

  const save = useMutation({
    mutationFn: async (body: Background) =>
      readBackground(
        await fetch(EXPERIENCE_URL, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        "Couldn't save your experience",
      ),
    onSuccess: (saved) => {
      queryClient.setQueryData(experienceKey, saved);
      toast({
        title: "Experience saved",
        description: "Your public profile shows the changes.",
      });
    },
    onError: (error: Error) =>
      toast({
        title: "Couldn't save your experience",
        description: error.message,
        variant: "destructive",
      }),
  });

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate(draft);
  };

  return (
    <form
      onSubmit={onSubmit}
      className="space-y-6"
      aria-label="Experience and education"
    >
      <Section title="Work experience" variant="card">
        <WorkExperienceSection
          experiences={draft.workExperiences}
          onUpdate={set("workExperiences")}
        />
      </Section>
      <Section title="Education" variant="card">
        <EducationSection
          education={draft.educationHistory}
          onUpdate={set("educationHistory")}
        />
      </Section>
      <Section title="Certifications" variant="card">
        <CertificationsSection
          certifications={draft.certificationsList}
          onUpdate={set("certificationsList")}
          certificateFiles={certificateFiles}
        />
      </Section>
      <Section title="Achievements" variant="card">
        <AchievementsSection
          achievements={draft.achievements}
          onUpdate={set("achievements")}
        />
      </Section>
      <SettingsSaveBar
        isSaving={save.isPending}
        isDirty={isDirty}
        onReset={() => setDraft(initial)}
      />
    </form>
  );
}

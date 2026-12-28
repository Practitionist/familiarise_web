import {
  ACTION_LINK,
  MUTED,
  Panel,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";
import { formatInViewerZone, zoneDisplayLabel } from "@/lib/time/viewer-zone";
import { formatDayDisplay, type DayOfWeek } from "@/utils/dateTimeUtils";
import { timeRangeParts } from "@/lib/time/time-range";
import { formatDate } from "@/utils/dateTimeUtils";
import {
  weeklyRowLocalColumns,
  weeklySaveProbeOffsetMinutes,
} from "@/utils/schedule/weekly-projection";
import { OnboardingFormData } from "@/utils/onboarding";
import { useOnboardingHoursZone } from "../use-onboarding-hours-zone";
import { calendarYear, formatCalendarMonthYear } from "@/utils/calendar-day";
import React, { useState } from "react";
import { Loader2 } from "lucide-react";

interface Props {
  onSubmit: (data: Partial<OnboardingFormData>) => void | Promise<void>;
  onBack: () => void;
  formData: Partial<OnboardingFormData>;
  onGoToStep?: (step: number) => void;
}

/** Minutes after midnight as the hours step shows them: "10:00 AM". */
const clock = (minutes: number) =>
  formatInViewerZone(minutes * 60_000, "UTC", "h:mm a");

const ExpertReviewForm: React.FC<Props> = ({
  onSubmit,
  onBack,
  formData,
  onGoToStep,
}) => {
  const [isSubmitting, setIsSubmitting] = useState(false);
  // The zone the availability step typed these hours in.
  const { zone, isLoading: zoneLoading } = useOnboardingHoursZone(
    formData.timezone,
  );

  const handleSubmit = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onSubmit(formData);
    } finally {
      // A refused or failed submit stays on this step and must be retryable.
      setIsSubmitting(false);
    }
  };

  const isValidWeeklySlot = (slot: {
    startTimeUtc: number;
    endTimeUtc: number;
  }): boolean => {
    return slot.startTimeUtc !== slot.endTimeUtc;
  };

  const isValidCustomSlot = (slot: {
    startsAt: string;
    endsAt: string;
  }): boolean => {
    // Instants, not clock times: a whole day and the repeated hour end on the clock they start on.
    return new Date(slot.startsAt) < new Date(slot.endsAt);
  };

  const hours = () => {
    if (!formData.scheduleType || zoneLoading) return null;
    const weekly = formData.scheduleType === "WEEKLY";
    const zoneName = zoneDisplayLabel(new Date(), zone);
    const rows = weekly
      ? (formData.weeklySlots ?? []).filter(isValidWeeklySlot).map((slot) => {
          const local = weeklyRowLocalColumns(
            slot,
            zone,
            weeklySaveProbeOffsetMinutes(zone),
          );
          return {
            day: formatDayDisplay(local.localStartDay as DayOfWeek),
            from: clock(local.localStartMinutes),
            to: clock(local.localEndMinutes),
            endDay:
              local.localStartDay === local.localEndDay
                ? ""
                : formatDayDisplay(local.localEndDay as DayOfWeek),
          };
        })
      : (formData.customSlots ?? []).filter(isValidCustomSlot).map((slot) => ({
          day: formatDate(slot.startsAt, true, zone),
          ...timeRangeParts(
            new Date(slot.startsAt),
            new Date(slot.endsAt),
            zone,
          ),
          endDay: "",
        }));

    return (
      <Panel title="Your hours" aside={change("Your hours", 2)}>
        <p className={MUTED}>
          {weekly ? "The same every week." : "Only on chosen dates."}{" "}
          {weekly ? "Times are" : "Dates and times are"} in {zoneName}.
        </p>
        <ul className="mt-2 divide-y divide-zinc-200 border-y border-zinc-200">
          {rows.map((row, index) => (
            <li
              key={index}
              className="flex flex-wrap justify-between gap-x-4 py-2.5"
            >
              <span className="font-bold">{row.day}</span>{" "}
              <span>
                <span>{row.from}</span>
                {" to "}
                {row.endDay && <span>{row.endDay} </span>}
                <span>{row.to}</span>
              </span>
            </li>
          ))}
        </ul>
      </Panel>
    );
  };

  const change = (title: string, step: number) =>
    onGoToStep && (
      <button
        type="button"
        className={ACTION_LINK}
        onClick={() => onGoToStep(step)}
      >
        Change<span className="sr-only"> {title}</span>
      </button>
    );

  const facts = (rows: [string, React.ReactNode][]) => (
    <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
      {rows.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className={MUTED}>{label}</dt>
          <dd className="break-words font-semibold">{value || "Not added"}</dd>
        </div>
      ))}
    </dl>
  );

  const names = (items: { name: string }[] | undefined) =>
    items?.map((item) => item.name).join(", ");

  const background = [
    ...(formData.workExperiences ?? []).map((exp) => ({
      title: `${exp.title}, ${exp.company}`,
      detail: `${calendarYear(exp.startDate)} to ${
        exp.isCurrent ? "now" : exp.endDate ? calendarYear(exp.endDate) : ""
      }${exp.location ? `, ${exp.location}` : ""}`,
    })),
    ...(formData.educationHistory ?? []).map((edu) => ({
      title: `${edu.degree}, ${edu.institution}`,
      detail: [
        edu.fieldOfStudy,
        [edu.startYear, edu.endYear].filter(Boolean).join(" to "),
      ]
        .filter(Boolean)
        .join(", "),
    })),
    ...(formData.certificationsList ?? []).map((cert) => ({
      title: `${cert.name}, ${cert.issuingOrganization}`,
      detail: `Issued ${formatCalendarMonthYear(cert.issueDate)}${
        cert.expiryDate
          ? `, expires ${formatCalendarMonthYear(cert.expiryDate)}`
          : ""
      }`,
    })),
    ...(formData.achievements ?? []).map((item) => ({
      title: item.title,
      detail: item.description ?? "",
    })),
  ];

  const documents = formData.verificationDocuments?.length ?? 0;

  return (
    <div className="space-y-5">
      <div className="grid items-start gap-5 xl:grid-cols-2">
        <Panel title="About you" aside={change("About you", 0)}>
          {facts([
            ["Name", formData.name],
            ["Email", formData.email],
            ["Phone", formData.phone],
            ["City", formData.city],
            ["Country", formData.country],
          ])}
        </Panel>

        <Panel title="Your work" aside={change("Your work", 1)}>
          <p className="mb-4 whitespace-pre-line break-words">
            {formData.description || "Not added"}
          </p>
          {facts([
            ["Headline", formData.headline],
            [
              "Experience",
              formData.experience ? `${formData.experience} years` : undefined,
            ],
            ["Field", formData.domain?.name],
            ["Specialties", names(formData.subDomains)],
            ["Skills", names(formData.tags)],
          ])}
        </Panel>

        {hours()}

        <Panel title="Your background" aside={change("Your background", 1)}>
          {background.length ? (
            <ul className="space-y-3">
              {background.map((row, index) => (
                <li key={index}>
                  <p className="break-words font-semibold">{row.title}</p>
                  <p className={MUTED}>{row.detail}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p className={MUTED}>
              Not added. You can add it later from your dashboard.
            </p>
          )}
        </Panel>

        <Panel title="Identity check" aside={change("Identity check", 3)}>
          {facts([
            [
              "LinkedIn",
              formData.verificationLinkedinUrl && (
                <a
                  href={formData.verificationLinkedinUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-4"
                >
                  View profile
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              ),
            ],
            [
              "Documents",
              documents
                ? `${documents} ${documents === 1 ? "file" : "files"}`
                : undefined,
            ],
            ["Notes", formData.verificationNotes],
          ])}
        </Panel>
      </div>

      <StepActions onBack={onBack} backDisabled={isSubmitting}>
        <button
          type="button"
          onClick={() => void handleSubmit()}
          className={STEP_BUTTON}
          disabled={isSubmitting}
        >
          {isSubmitting ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Saving your answers
            </>
          ) : (
            "Finish and send"
          )}
        </button>
      </StepActions>
    </div>
  );
};

export default ExpertReviewForm;

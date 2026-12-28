import type { BookingMode } from "@prisma/client";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { NumberedList } from "@/components/explore/details/lists";
import type { ServiceTab } from "@/lib/explore/plan-selection";

type Step = readonly [title: string, body: string];

const JOIN: Step = [
  "Join the video call",
  "Open it from your dashboard when it’s time. It runs in your browser.",
];

/** The steps of the chosen kind of plan; a mentorship is always paid for when it is bought. */
function stepsFor(kind: ServiceTab, mode: BookingMode): readonly Step[] {
  if (kind === "mentorship") {
    return [
      ["Pick a start date", "Your first set of sessions starts on that day."],
      ["Pay securely", "You see the full total before you pay."],
      [
        "Meet every week",
        "Your expert schedules the sessions, and you join each one from your dashboard.",
      ],
    ];
  }
  if (mode === "REQUEST") {
    return [
      ["Ask for a time", "Choose any free time that suits you."],
      [
        "Pay once it’s confirmed",
        "The expert looks at your request first. You pay only after they say yes.",
      ],
      JOIN,
    ];
  }
  return [
    ["Pick a time", "Choose any free time that suits you."],
    ["Pay securely", "You see the full total before you pay."],
    JOIN,
  ];
}

export function HowBookingWorks({
  kind,
  mode,
}: Readonly<{ kind: ServiceTab; mode: BookingMode }>) {
  return (
    <DetailsSection id="how-booking-works" title="How booking works">
      <NumberedList
        items={stepsFor(kind, mode).map(([title, body]) => ({
          key: title,
          title,
          body: <p className="mt-1 text-zinc-600">{body}</p>,
        }))}
      />
    </DetailsSection>
  );
}

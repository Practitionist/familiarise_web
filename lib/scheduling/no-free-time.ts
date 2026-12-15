/** A session length as the pickers' empty states name it: "2-hour", "90-minute". */
export function sessionLengthLabel(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`;
}

/** The desktop picker's line when no day it searched has a time of this length. */
export function noLengthFreeInMonths(
  sessionMinutes: number,
  months: string,
): string {
  return `No ${sessionLengthLabel(sessionMinutes)} time is free in ${months}. A shorter session may fit, or check back later.`;
}

/** The mobile picker's line when no day of the two weeks shown has a time of this length. */
export function noLengthFreeInTwoWeeks(
  sessionMinutes: number,
  canNext: boolean,
): string {
  return `No ${sessionLengthLabel(sessionMinutes)} time is free in these two weeks. ${canNext ? "Try the next two weeks." : "Check back later."}`;
}

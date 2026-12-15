/** A webinar is sold until its session starts; the checkout handler and the checkout page share this rule. */
export const WEBINAR_STARTED_MESSAGE = "This webinar has started.";

/** Whether a webinar whose (first live) session starts at `startsAt` is past its sale. */
export function webinarSaleClosed(
  startsAt: Date | string,
  now: Date = new Date(),
): boolean {
  return new Date(startsAt).getTime() <= now.getTime();
}

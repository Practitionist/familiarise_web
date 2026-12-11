/**
 * Where User 360 sends an operator for the full list behind a tab. Each list
 * is opened with the filter it already reads from its URL: Payments, Support
 * and Appointments search by the person's email; Moderation's search reads
 * the reported person's name.
 */

export interface User360Person {
  name: string | null;
  email: string;
}

const withQuery = (path: string, params: Record<string, string>) =>
  `${path}?${new URLSearchParams(params)}`;

/** Every booking the person is on, in Appointments. */
export const bookingsListHref = (basePath: string, person: User360Person) =>
  withQuery(`${basePath}/appointments`, { tab: "all", q: person.email });

/** The person's bookings with a session still to come. */
export const upcomingBookingsHref = (basePath: string, person: User360Person) =>
  withQuery(`${basePath}/appointments`, {
    tab: "upcoming",
    q: person.email,
  });

/** Every payment the person made, in Payments. */
export const paymentsListHref = (basePath: string, person: User360Person) =>
  withQuery(`${basePath}/money/payments`, { q: person.email });

/** Every case the person raised, open or settled, in the Support inbox. */
export const casesListHref = (basePath: string, person: User360Person) =>
  withQuery(`${basePath}/support`, { view: "all", q: person.email });

/** Moderation searched for the person's name; null for a person with no name. */
export function reportsListHref(
  basePath: string,
  person: User360Person,
): string | null {
  const name = person.name?.trim();
  return name ? withQuery(`${basePath}/moderation`, { q: name }) : null;
}

/** The expert's earnings, on the Payouts page. */
export const expertEarningsHref = (basePath: string, expertProfileId: string) =>
  withQuery(`${basePath}/money/payouts`, { tab: "earnings", expertProfileId });

/** One payout, found by its id in the Payouts list across every status. */
export const payoutHref = (basePath: string, payoutId: string) =>
  withQuery(`${basePath}/money/payouts`, { status: "all", q: payoutId });

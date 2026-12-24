import type { Page } from "@playwright/test";

import { notificationSettingsScreen } from "../screens/notification-settings";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { NOTICES_LEARNER, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const preferences = () =>
  db.notificationPreference.findFirst({
    where: { user: { email: NOTICES_LEARNER.email } },
    select: {
      allNotifications: true,
      inAppEnabled: true,
      emailEnabled: true,
      appointmentReminders: true,
      paymentNotifications: true,
    },
  });
const BOOKINGS = "Bookings & sessions";

async function openMySettings(page: Page) {
  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(NOTICES_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  const settings = notificationSettingsScreen(page);
  await settings.open();
  return settings;
}

/** What no switch turns off, as the page words it for a learner. */
async function expectRequiredNotices(
  settings: ReturnType<typeof notificationSettingsScreen>,
) {
  await expect(
    settings.alwaysSent("Account and security notices"),
  ).toBeVisible();
  await expect(
    settings.alwaysSent("Changes someone else makes to your booking"),
  ).toBeVisible();
  await expect(settings.choice(BOOKINGS)).toHaveAccessibleDescription(
    /changes someone else makes to your booking.* are always sent/,
  );
}

test.afterAll(() => db.$disconnect());

test("a learner turns one notification off, and finds it off later", async ({
  page,
  anotherPerson,
}) => {
  const settings = await openMySettings(page);
  await expect(settings.choice(BOOKINGS)).toBeChecked();
  await expectRequiredNotices(settings);

  await settings.choice(BOOKINGS).click();
  await expect(settings.choice(BOOKINGS)).not.toBeChecked();
  await expect.poll(preferences).toEqual({
    allNotifications: true,
    inAppEnabled: true,
    emailEnabled: true,
    appointmentReminders: false,
    paymentNotifications: true,
  });

  // The same learner, later, in a browser that remembers nothing.
  const later = await openMySettings(await anotherPerson());
  await expect(later.choice(BOOKINGS)).not.toBeChecked();
  await expect(later.choice("Payments & earnings")).toBeChecked();
  await expect(later.choice("Email notifications")).toBeChecked();
  await expectRequiredNotices(later);
});

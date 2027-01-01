// Not covered: typing the emailed code (stored hashed, email is off) and the hand-over from it to
// onboarding. The second test starts from a seeded account that is verified but not onboarded.
import { createHash } from "node:crypto";

import { learnerHomeScreen } from "../screens/learner-home";
import { onboardingScreen } from "../screens/onboarding";
import { signInScreen } from "../screens/sign-in";
import { signUpScreen } from "../screens/sign-up";
import { verifyEmailScreen } from "../screens/verify-email";
import { expectAccessible } from "../support/accessibility";
import { openDatabase } from "../support/database";
import { NEW_SIGN_UP, PASSWORD, UNONBOARDED_LEARNER } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const account = (email: string) =>
  db.user.findUnique({
    where: { email },
    select: {
      emailVerified: true,
      onboardingCompleted: true,
      dateOfBirth: true,
      termsAcceptedAt: true,
      privacyAcceptedAt: true,
      adultConfirmedAt: true,
      accounts: { select: { providerId: true } },
      learnerProfile: { select: { id: true } },
      _count: { select: { sessions: true, consentArtifacts: true } },
    },
  });

// Better Auth stores a code's row under the SHA-256 of this key.
const waitingCodes = (email: string) =>
  db.verification.count({
    where: {
      identifier: createHash("sha256")
        .update(`email-verification-otp-${email}`)
        .digest("base64url"),
    },
  });

test.afterAll(() => db.$disconnect());

test("a new person signs up and is asked for the emailed code", async ({
  page,
}) => {
  const signUp = signUpScreen(page);
  await signUp.open();
  await expectAccessible(page);
  await signUp.signUp(NEW_SIGN_UP, PASSWORD);

  const verify = verifyEmailScreen(page);
  await expect(verify.heading).toBeVisible();
  await expect(verify.sentTo(NEW_SIGN_UP.email)).toBeVisible();
  await expect(verify.codeField).toBeVisible();
  await expect(verify.verifyButton).toBeDisabled();
  await expectAccessible(page);

  // The code is written after the response.
  await expect.poll(() => waitingCodes(NEW_SIGN_UP.email)).toBe(1);
  // No session and no consent record until the address is proven.
  expect(await account(NEW_SIGN_UP.email)).toMatchObject({
    emailVerified: false,
    onboardingCompleted: false,
    accounts: [{ providerId: "credential" }],
    learnerProfile: null,
    _count: { sessions: 0, consentArtifacts: 0 },
  });
});

test("a verified newcomer onboards as a learner and lands on the dashboard", async ({
  page,
}) => {
  const { name, email } = UNONBOARDED_LEARNER;
  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(email, PASSWORD);
  await expect(page).toHaveURL(/\/form\/onboarding/);

  const onboarding = onboardingScreen(page);
  await expect(onboarding.email).toHaveValue(email);
  await expectAccessible(page);
  await onboarding.tellAboutYourself(name, "1995-04-12");
  await expect(onboarding.finishButton).toBeDisabled();
  await expectAccessible(page);
  expect(await account(email)).toMatchObject({
    onboardingCompleted: false,
    learnerProfile: null,
  });
  await onboarding.acceptAndFinish();

  await expect(page).toHaveURL(/\/dashboard\/learner\//);
  await expect(
    learnerHomeScreen(page).greeting(name.split(" ")[0]),
  ).toBeVisible();

  const row = await account(email);
  expect(row).toMatchObject({
    onboardingCompleted: true,
    dateOfBirth: new Date("1995-04-12"),
    termsAcceptedAt: expect.any(Date),
    privacyAcceptedAt: expect.any(Date),
    adultConfirmedAt: expect.any(Date),
    // One per purpose, as verification left them: onboarding records none twice.
    _count: { consentArtifacts: 3 },
  });
  expect(page.url()).toContain(`/dashboard/learner/${row?.learnerProfile?.id}`);
});

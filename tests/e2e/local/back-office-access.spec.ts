import { backOfficeScreen } from "../screens/back-office";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { LEARNER, PASSWORD, STAFF } from "../support/people";
import { expect, test } from "../support/test";
import { totpCode } from "../support/totp";

const db = openDatabase();
const PAGES = ["/dashboard/staff/users", "/dashboard/admin/home"];
// A staff-only read: the operators' list of every appointment.
const STAFF_API = "/api/staff/appointments";

test.afterAll(() => db.$disconnect());

test("a signed-out person and a learner are kept out of the back office", async ({
  page,
}) => {
  const office = backOfficeScreen(page);
  const signIn = signInScreen(page);

  for (const path of PAGES) {
    await office.visit(path);
    await expect(signIn.heading).toBeVisible();
    await expect(page).toHaveURL(
      `/auth/signin?callbackUrl=${encodeURIComponent(path)}`,
    );
    await expect(office.supportInboxLink).toBeHidden();
    await expect(office.usersHeading).toBeHidden();
  }
  const anonymous = await page.request.get(STAFF_API);
  expect(anonymous.status()).toBe(401);
  expect(await anonymous.json()).toMatchObject({ code: "UNAUTHORIZED" });

  await signIn.open();
  await signIn.signIn(LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  const { role } = await db.user.findUniqueOrThrow({
    where: { email: LEARNER.email },
    select: { role: true },
  });
  expect(["ADMIN", "STAFF"]).not.toContain(role);

  for (const path of PAGES) {
    await office.visit(path);
    await expect(page).toHaveURL(/\/dashboard\/consultee\//);
    await expect(office.ownAppointmentsLink).toBeVisible();
    await expect(office.supportInboxLink).toBeHidden();
    await expect(office.usersHeading).toBeHidden();
  }
  const refused = await page.request.get(STAFF_API);
  expect(refused.status()).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "FORBIDDEN" });
});

test("a staff member signs in with a code and opens the back office", async ({
  page,
}) => {
  const office = backOfficeScreen(page);
  const signIn = signInScreen(page);
  const sessions = () =>
    db.session.count({ where: { user: { email: STAFF.email } } });
  const before = await sessions();

  await signIn.open();
  await signIn.signIn(STAFF.email, PASSWORD);
  await expect(page).toHaveURL(/\/auth\/two-factor/);
  // The password alone opens nothing.
  expect((await page.request.get(STAFF_API)).status()).toBe(401);
  expect(await sessions()).toBe(before);

  await signIn.enterCode(totpCode(STAFF.totpSecret));
  await expect(page).toHaveURL(/\/dashboard\/staff\/support/);
  await expect.poll(sessions).toBe(before + 1);

  // The directory, searched for one account, shows that account's row.
  await office.visit(
    `/dashboard/staff/users?q=${encodeURIComponent(LEARNER.email)}`,
  );
  await expect(office.usersHeading).toBeVisible();
  await expect(office.supportInboxLink).toBeVisible();
  await expect(office.userRow(LEARNER.email)).toContainText(LEARNER.name);
  expect((await page.request.get(STAFF_API)).status()).toBe(200);
});

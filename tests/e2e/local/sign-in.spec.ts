import { signInScreen } from "../screens/sign-in";
import { expectAccessible } from "../support/accessibility";
import { openDatabase } from "../support/database";
import { LEARNER, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const sessions = () =>
  db.session.count({ where: { user: { email: LEARNER.email } } });

test.afterAll(() => db.$disconnect());

test("a wrong password is refused, and the right one opens the dashboard", async ({
  page,
}) => {
  const screen = signInScreen(page);
  const before = await sessions();

  await screen.open();
  await expect(screen.heading).toBeVisible();
  await expectAccessible(page);
  await screen.signIn(LEARNER.email, `${PASSWORD}-wrong`);
  await expect(screen.fieldError).toBeVisible();
  await expectAccessible(page);
  await expect(screen.heading).toBeVisible();
  expect(await sessions()).toBe(before);

  await screen.signIn(LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);
  await expect.poll(sessions).toBe(before + 1);
});

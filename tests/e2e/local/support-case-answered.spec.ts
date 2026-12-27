import { signInScreen } from "../screens/sign-in";
import { supportCasesScreen } from "../screens/support-cases";
import { supportInboxScreen } from "../screens/support-inbox";
import { openDatabase } from "../support/database";
import { ASKING_LEARNER, PASSWORD, STAFF } from "../support/people";
import { expect, test } from "../support/test";
import { totpCode } from "../support/totp";

const SUBJECT = "My profile photo will not change";
const QUESTION = "I upload a new photo, and the old one stays on my profile.";
const ANSWER = "Please sign out and back in; your new photo will then show.";

const db = openDatabase();
const supportCase = () =>
  db.supportCase.findFirst({
    where: { title: SUBJECT, requester: { email: ASKING_LEARNER.email } },
    select: {
      status: true,
      firstAgentReplyAt: true,
      assignedTo: { select: { email: true } },
      messages: {
        orderBy: { seq: "asc" },
        select: {
          sender: true,
          body: true,
          isInternal: true,
          authorUser: { select: { email: true } },
        },
      },
    },
  });
const statusOf = async () => (await supportCase())?.status;
const asked = {
  sender: "USER",
  body: QUESTION,
  isInternal: false,
  authorUser: { email: ASKING_LEARNER.email },
};

test.afterAll(() => db.$disconnect());

test("a learner opens a support case, staff answer it, and the learner reads the answer", async ({
  page,
  anotherPerson,
}) => {
  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(ASKING_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  const mine = supportCasesScreen(page);
  await mine.open();
  await mine.raise({
    about: "Account issue",
    subject: SUBJECT,
    details: QUESTION,
  });
  await expect(page).toHaveURL(/\/support\/requests\/c_/);
  await expect(mine.heading(SUBJECT)).toBeVisible();
  await expect(mine.conversation).toContainText(QUESTION);

  await expect.poll(statusOf).toBe("OPEN");
  expect((await supportCase())?.messages).toEqual([asked]);

  const theirPage = await anotherPerson();
  const theirSignIn = signInScreen(theirPage);
  await theirSignIn.open();
  await theirSignIn.signIn(STAFF.email, PASSWORD);
  await expect(theirPage).toHaveURL(/\/auth\/two-factor/);
  await theirSignIn.enterCode(totpCode(STAFF.totpSecret));

  await expect(theirPage).toHaveURL(/\/dashboard\/staff\/home/);

  const inbox = supportInboxScreen(theirPage);
  await inbox.open();
  await expect(inbox.heading).toBeVisible();
  await inbox.openCase(SUBJECT);
  await expect(inbox.conversation).toContainText(QUESTION);
  await inbox.reply(ANSWER);
  await expect(inbox.conversation).toContainText(ANSWER);

  await expect.poll(statusOf).toBe("IN_PROGRESS");
  const answered = await supportCase();
  expect(answered?.assignedTo?.email).toBe(STAFF.email);
  expect(answered?.firstAgentReplyAt).not.toBeNull();
  expect(answered?.messages).toEqual([
    asked,
    {
      sender: "AGENT",
      body: ANSWER,
      isInternal: false,
      authorUser: { email: STAFF.email },
    },
  ]);

  // An open case asks for new messages every 30 seconds; coming back to the page asks at once.
  await page.reload();
  await expect(mine.heading(SUBJECT)).toBeVisible();
  await expect(mine.conversation).toContainText(STAFF.name);
  await expect(mine.conversation).toContainText(ANSWER);
});

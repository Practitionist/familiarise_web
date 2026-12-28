import { invitationScreen } from "../screens/invitation";
import { organisationHomeScreen } from "../screens/organisation-home";
import { organisationMembersScreen } from "../screens/organisation-members";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { INVITEE, ORG_OWNER, ORGANISATION, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const invitation = () =>
  db.invitation.findFirst({
    where: {
      email: INVITEE.email,
      organization: { slug: ORGANISATION.slug },
    },
    select: {
      token: true,
      status: true,
      role: true,
      persona: true,
      inviter: { select: { email: true } },
      user: { select: { email: true } },
    },
  });
const memberships = () =>
  db.orgMembership.findMany({
    where: {
      organization: { slug: ORGANISATION.slug },
      user: { email: INVITEE.email },
    },
    select: {
      role: true,
      persona: true,
      status: true,
      learnerProfile: { select: { user: { select: { email: true } } } },
    },
  });

test.afterAll(() => db.$disconnect());

test("an owner invites a person, who accepts and lands in the organisation", async ({
  page,
  anotherPerson,
}) => {
  const organisation = await db.organization.findUniqueOrThrow({
    where: { slug: ORGANISATION.slug },
    select: { id: true },
  });

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(ORG_OWNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  const members = organisationMembersScreen(page);
  await members.openInvitations(organisation.id);
  await members.inviteLearner(INVITEE.email);
  await expect(members.dialog).toBeHidden();
  await expect(members.waitingHeading).toBeVisible();
  await expect(members.invitation(INVITEE.email)).toBeVisible();

  await expect.poll(async () => (await invitation())?.status).toBe("PENDING");
  const sent = await invitation();
  expect(sent).toMatchObject({
    role: "MEMBER",
    persona: "LEARNER",
    inviter: { email: ORG_OWNER.email },
    user: null,
  });
  expect(await memberships()).toEqual([]);

  // Email is off, so the link is built from the row the invitation wrote.
  const theirPage = await anotherPerson();
  const invite = invitationScreen(theirPage);
  await invite.open(sent!.token);
  await expect(invite.invitedHeading(ORGANISATION.name)).toBeVisible();
  await expect(invite.invitedAs).toContainText("as a learner");
  await invite.signInToAccept();
  await signInScreen(theirPage).signIn(INVITEE.email, PASSWORD);

  // Signing in returns to the link, which asks before joining.
  await expect(invite.askToJoin(ORGANISATION.name)).toBeVisible();
  expect(await memberships()).toEqual([]);
  await invite.join(ORGANISATION.name);
  await invite.openOrganisation(ORGANISATION.name);
  await expect(theirPage).toHaveURL(
    new RegExp(`/dashboard/organization/${organisation.id}/home$`),
  );
  const home = organisationHomeScreen(theirPage);
  await expect(home.allowance).toBeVisible();
  await expect(home.myProgram).toBeVisible();
  await expect(home.organisationName(ORGANISATION.name)).toBeVisible();

  await expect.poll(memberships).toEqual([
    {
      role: "MEMBER",
      persona: "LEARNER",
      status: "ACTIVE",
      learnerProfile: { user: { email: INVITEE.email } },
    },
  ]);
  expect(await invitation()).toMatchObject({
    status: "ACCEPTED",
    user: { email: INVITEE.email },
  });

  await members.openInvitations(organisation.id);
  await members.showAccepted();
  await expect(members.invitation(INVITEE.email)).toContainText("Accepted");
});

import { backOfficeScreen } from "../screens/back-office";
import { onboardingGateScreen } from "../screens/onboarding-gate";
import { organisationHomeScreen } from "../screens/organisation-home";
import { organisationSignInScreen } from "../screens/organisation-sign-in";
import { signInAs, signInScreen } from "../screens/sign-in";
import { expectAccessible } from "../support/accessibility";
import { openDatabase } from "../support/database";
import { publishTxt } from "../support/dns";
import { IDP_CLIENT_ID, IDP_URL } from "../support/local-env";
import {
  ADMIN,
  PASSWORD,
  SSO_COLLEAGUE,
  SSO_DOMAIN,
  SSO_ORGANISATION,
  SSO_OWNER,
} from "../support/people";
import { expect, test } from "../support/test";
import { totpCode } from "../support/totp";

const db = openDatabase();
test.afterAll(() => db.$disconnect());

test("an owner connects the organisation's sign-in service, and a colleague joins with a work account", async ({
  page,
  anotherPerson,
}) => {
  const { id: organisationId } = await db.organization.findUniqueOrThrow({
    where: { slug: SSO_ORGANISATION.slug },
    select: { id: true },
  });
  const service = new URL(IDP_URL).hostname;

  await signInAs(page, SSO_OWNER);
  const settings = organisationSignInScreen(page);
  await settings.open(organisationId);
  await settings.addDomain(SSO_DOMAIN);
  const record = await settings.askedRecord();
  await publishTxt(record.name, record.value);
  await settings.checkRecord();
  await expect(settings.proofDialog).toBeHidden();

  await settings.addService({
    domain: SSO_DOMAIN,
    issuer: IDP_URL,
    clientId: IDP_CLIENT_ID,
    clientSecret: "e2e-client-secret",
    discovery: `${IDP_URL}/.well-known/openid-configuration`,
  });
  await expect(settings.service(service)).toContainText("We’re checking it");

  const adminPage = await anotherPerson();
  const adminSignIn = signInScreen(adminPage);
  await adminSignIn.open();
  await adminSignIn.signIn(ADMIN.email, PASSWORD);
  await adminSignIn.enterCode(totpCode(ADMIN.totpSecret));
  await expect(adminPage).toHaveURL(/\/dashboard\/admin\/home/);
  const office = backOfficeScreen(adminPage);
  await office.visit(`/dashboard/admin/organizations/${organisationId}`);
  await office.approveSsoProvider(SSO_DOMAIN, "Checked with their IT team");
  await expect(office.ssoProvider(SSO_DOMAIN)).toContainText("Approved");

  const theirPage = await anotherPerson();
  const theirSignIn = signInScreen(theirPage);
  await theirSignIn.open();
  await theirSignIn.signInWithWork(SSO_COLLEAGUE.email, SSO_ORGANISATION.name);
  const gate = onboardingGateScreen(theirPage);
  await expect(gate.heading).toBeVisible();
  await expectAccessible(theirPage);
  await gate.finish("1994-05-17");
  await expect(theirPage).toHaveURL(
    new RegExp(`/dashboard/organization/${organisationId}/home`),
  );
  await expect(
    organisationHomeScreen(theirPage).organisationName(SSO_ORGANISATION.name),
  ).toBeVisible();

  expect(
    await db.user.findUnique({
      where: { email: SSO_COLLEAGUE.email },
      select: {
        name: true,
        emailVerified: true,
        onboardingCompleted: true,
        accounts: { select: { providerId: true } },
        orgMemberships: {
          select: { organizationId: true, role: true, persona: true },
        },
      },
    }),
  ).toEqual({
    name: SSO_COLLEAGUE.name,
    emailVerified: true,
    onboardingCompleted: true,
    accounts: [{ providerId: expect.stringMatching(/^oidc-/) }],
    orgMemberships: [
      { organizationId: organisationId, role: "MEMBER", persona: "LEARNER" },
    ],
  });
});

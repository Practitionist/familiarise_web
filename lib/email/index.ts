import * as Sentry from "@sentry/nextjs";
import type { ReactElement } from "react";
import { WelcomeEmail } from "@/emails/auth/WelcomeEmail";
import { PasswordResetEmail } from "@/emails/auth/PasswordResetEmail";
import { PasswordResetCodeEmail } from "@/emails/auth/PasswordResetCodeEmail";
import { VerificationEmail } from "@/emails/auth/VerificationEmail";
import { AccountLinkedEmail } from "@/emails/auth/AccountLinkedEmail";
import { ExistingAccountEmail } from "@/emails/auth/ExistingAccountEmail";
import { PasswordChangedEmail } from "@/emails/auth/PasswordChangedEmail";
import { EmailChangeCodeEmail } from "@/emails/auth/EmailChangeCodeEmail";
import { EmailChangeUndoEmail } from "@/emails/auth/EmailChangeUndoEmail";
import { TwoFactorRecoveryEmail } from "@/emails/auth/TwoFactorRecoveryEmail";
import { PaymentLinkEmail } from "@/emails/payments/PaymentLinkEmail";
import { PaymentSuccessEmail } from "@/emails/payments/PaymentSuccessEmail";
import { PaymentFailedEmail } from "@/emails/payments/PaymentFailedEmail";
import { OrgInvitationEmail } from "@/emails/organizations/OrgInvitationEmail";
import { ContactInquiryEmail } from "@/emails/contact/ContactInquiryEmail";
import { NewsletterConfirmEmail } from "@/emails/newsletter/NewsletterConfirmEmail";
import { NewsletterWelcomeEmail } from "@/emails/newsletter/NewsletterWelcomeEmail";
import { buildConfirmUrl, buildUnsubscribeUrl } from "@/lib/newsletter/tokens";
import { getAppUrl } from "@/lib/url";
import { payLinkHref } from "@/lib/payments/pay-link-href";
import { EMAIL_BUDGET_MS, SENDERS, contactInboxAddress } from "./config";
import {
  deliver,
  stage,
  type DeliverOptions,
  type DeliverResult,
  type RenderedEmail,
  type StagedEmail,
  type StageOptions,
} from "./deliver";
import { REDACTED_CREDENTIAL_BODY } from "./classify";
import { renderEmail } from "./render";
import { attemptEach } from "./send-to-recipients";
import { listUnsubscribeHeaders } from "./unsubscribe";
import { zoneOfAddress } from "./preferences";
import { absolute, whenText } from "./senders/shared";

export { DEFAULT_FROM_ADDRESS, EMAIL_BUDGET_MS, SENDERS } from "./config";
export {
  attempt,
  deliver,
  getResendClient,
  recordFailedEmail,
  stage,
  stageRenderFailure,
  EmailNotConfiguredError,
  type DeliverOptions,
  type DeliverResult,
  type RenderedEmail,
  type StagedEmail,
  type StageOptions,
} from "./deliver";
export * from "./send-to-recipients";
export * from "./senders/booking";
export * from "./senders/collaborators";
export * from "./senders/money";
export * from "./senders/onboarding";
export * from "./senders/people";
export * from "./senders/security";
export * from "./senders/sso";
export { absolute, stageSpecGuarded, type StagingTx } from "./senders/shared";

type AppointmentType =
  "consultation" | "mentorship" | "webinar" | "class" | "trial";

export type SendOptions = Partial<DeliverOptions>;

export interface StagedSend {
  emailType: string;
  staged: StagedEmail | null;
  message: RenderedEmail;
}

async function renderEnvelope(
  emailType: string,
  element: ReactElement,
  envelope: Omit<RenderedEmail, "html" | "text">,
): Promise<RenderedEmail | { error: unknown }> {
  try {
    const rendered = await renderEmail(element);
    return { ...envelope, ...rendered };
  } catch (error) {
    console.error(`[email] ${emailType} render failed:`, error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "email", emailType }, level: "warning" },
    );
    return { error };
  }
}

async function send(
  emailType: string,
  element: ReactElement,
  envelope: Omit<RenderedEmail, "html" | "text">,
  opts: DeliverOptions,
): Promise<DeliverResult> {
  const message = await renderEnvelope(emailType, element, envelope);
  if ("error" in message) return { success: false, error: message.error };
  return deliver(message, emailType, opts);
}

async function stageSend(
  emailType: string,
  element: ReactElement,
  envelope: Omit<RenderedEmail, "html" | "text">,
  opts: StageOptions,
): Promise<StagedSend | null> {
  const message = await renderEnvelope(emailType, element, envelope);
  if ("error" in message) return null;
  const staged = await stage(message, emailType, opts);
  return { emailType, staged, message };
}

/** Attempts staged sends in order and reports once for the whole list; it stops at a quota refusal. */
export async function attemptStagedEmails(
  list: readonly StagedSend[],
  budgetMs: number,
): Promise<void> {
  if (list.length === 0) return;
  try {
    await attemptEach(list, list[0].emailType, budgetMs);
  } catch (error) {
    console.error(`[email] ${list[0].emailType} attempt failed:`, error);
  }
}

export async function attemptStagedEmail(
  staged: StagedSend | null,
  budgetMs: number,
): Promise<void> {
  await attemptStagedEmails(staged ? [staged] : [], budgetMs);
}

interface DirectEmail {
  emailType: string;
  element: ReactElement;
  envelope: Omit<RenderedEmail, "html" | "text">;
  defaults: DeliverOptions;
}

function defineDirectEmailSender<TArgs>(
  build: (args: TArgs) => DirectEmail | Promise<DirectEmail>,
) {
  return async (
    args: TArgs,
    opts: SendOptions = {},
  ): Promise<DeliverResult> => {
    const spec = await build(args);
    return send(spec.emailType, spec.element, spec.envelope, {
      ...spec.defaults,
      ...opts,
    });
  };
}

const userRef = (userId?: string) => (userId ? `user:${userId}` : undefined);
const paymentRef = (paymentId?: string) =>
  paymentId ? `payment:${paymentId}` : undefined;
const capitalize = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1);

// ── Auth & Account Senders ──────────────────────────────────────────────────

export const sendWelcomeEmail = defineDirectEmailSender<{
  email: string;
  name: string;
  userId?: string;
  dashboardUrl?: string;
}>(({ email, name, userId, dashboardUrl = "/dashboard" }) => ({
  emailType: "WELCOME",
  element: WelcomeEmail({ name, dashboardUrl: absolute(dashboardUrl) }),
  envelope: {
    from: SENDERS.onboarding,
    to: email,
    subject: "Welcome to Familiarise!",
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

function resetPasswordLink(token: string, callbackUrl?: string | null): string {
  const query = new URLSearchParams({ token });
  if (callbackUrl) query.set("callbackUrl", callbackUrl);
  return `${getAppUrl()}/auth/reset-password?${query}`;
}

export const sendPasswordResetEmail = defineDirectEmailSender<{
  email: string;
  name: string;
  token: string;
  /** The page the person was on their way to, checked by the caller. */
  callbackUrl?: string | null;
  userId?: string;
  invite?: boolean;
}>(({ email, name, token, callbackUrl, userId, invite = false }) => ({
  // Its own cap bucket, so password-reset floods cannot spend the invitation's.
  emailType: invite ? "STAFF_INVITE" : "PASSWORD_RESET",
  element: PasswordResetEmail({
    name,
    resetLink: resetPasswordLink(token, callbackUrl),
    invite,
  }),
  envelope: {
    from: SENDERS.security,
    to: email,
    subject: invite
      ? "Set your Familiarise staff password"
      : "Reset your Familiarise password",
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

/** The app's reset: a code instead of a link, on the reset link's own daily cap. */
export const sendPasswordResetCodeEmail = defineDirectEmailSender<{
  email: string;
  otp: string;
  expiresInMinutes: number;
  userId: string;
}>(({ email, otp, expiresInMinutes, userId }) => ({
  emailType: "PASSWORD_RESET",
  element: PasswordResetCodeEmail({ code: otp, expiresInMinutes }),
  envelope: {
    from: SENDERS.security,
    to: email,
    subject: "Your Familiarise password reset code",
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

/** A credential type: stored redacted, retried once in process, never replayed. */
export const sendTwoFactorRecoveryEmail = defineDirectEmailSender<{
  email: string;
  name: string;
  token: string;
  userId: string;
}>(({ email, name, token, userId }) => ({
  emailType: "TWO_FACTOR_RECOVERY",
  element: TwoFactorRecoveryEmail({
    name,
    recoveryLink: `${getAppUrl()}/auth/two-factor/recover?token=${encodeURIComponent(token)}`,
  }),
  envelope: {
    from: SENDERS.security,
    to: email,
    subject: "Reset your Familiarise two-factor sign-in",
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

export const sendVerificationEmail = defineDirectEmailSender<{
  email: string;
  otp: string;
  expiresInMinutes: number;
}>(({ email, otp, expiresInMinutes }) => {
  if (process.env.NODE_ENV === "development") {
    console.log(`[verify-email] ${email} -> ${otp}`);
  }
  return {
    emailType: "EMAIL_VERIFICATION",
    element: VerificationEmail({ code: otp, expiresInMinutes }),
    envelope: {
      from: SENDERS.onboarding,
      to: email,
      subject: "Your Familiarise verification code",
    },
    defaults: { budgetMs: EMAIL_BUDGET_MS.AUTH },
  };
});

export const sendExistingAccountEmail = defineDirectEmailSender<{
  email: string;
  userId: string;
}>(({ email, userId }) => ({
  emailType: "EXISTING_ACCOUNT_SIGN_UP",
  element: ExistingAccountEmail({
    signInUrl: `${getAppUrl()}/auth/signin`,
    resetUrl: `${getAppUrl()}/auth/forgot-password`,
  }),
  envelope: {
    from: SENDERS.security,
    to: email,
    subject: "Someone tried to sign up with your email",
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

export const sendPasswordChangedEmail = defineDirectEmailSender<{
  email: string;
  name: string;
  userId: string;
}>(({ email, name, userId }) => ({
  emailType: "PASSWORD_CHANGED",
  element: PasswordChangedEmail({
    name,
    resetUrl: `${getAppUrl()}/auth/forgot-password`,
  }),
  envelope: {
    from: SENDERS.security,
    to: email,
    subject: "Your Familiarise password was changed",
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

export const sendAccountLinkedEmail = defineDirectEmailSender<{
  email: string;
  name: string;
  provider: string;
  userId?: string;
  dashboardUrl?: string;
}>(({ email, name, provider, userId, dashboardUrl = "/dashboard" }) => ({
  emailType: "ACCOUNT_LINKED",
  element: AccountLinkedEmail({
    name,
    provider,
    dashboardUrl: absolute(dashboardUrl),
  }),
  envelope: {
    from: SENDERS.security,
    to: email,
    subject: `Your Familiarise account is now linked with ${provider}`,
  },
  defaults: { entityRef: userRef(userId), budgetMs: EMAIL_BUDGET_MS.AUTH },
}));

// ── Payment Senders ─────────────────────────────────────────────────────────

export const PAYMENT_LINK_REMINDER_EMAIL_TYPE = "PAYMENT_LINK_REMINDER";

export function emailPayUrl(
  paymentId: string | undefined,
  paymentUrl: string,
): string {
  const href =
    payLinkHref({ paymentId, checkoutUrl: paymentUrl }) ?? paymentUrl;
  return absolute(href);
}

export const sendPaymentLinkEmail = defineDirectEmailSender<{
  email: string;
  name: string;
  expertName: string;
  appointmentType: AppointmentType;
  amount: number;
  currency: string;
  paymentUrl: string;
  expiresAt: Date;
  paymentId?: string;
  reminder?: boolean;
}>(
  async ({
    email,
    name,
    expertName,
    appointmentType,
    amount,
    currency,
    paymentUrl,
    expiresAt,
    paymentId,
    reminder = false,
  }) => ({
    emailType: reminder ? PAYMENT_LINK_REMINDER_EMAIL_TYPE : "PAYMENT_LINK",
    element: PaymentLinkEmail({
      name,
      expertName,
      appointmentType,
      amount,
      currency,
      paymentUrl: emailPayUrl(paymentId, paymentUrl),
      expiresAtText: whenText(expiresAt, await zoneOfAddress(email)),
      reminder,
    }),
    envelope: {
      from: SENDERS.payments,
      to: email,
      subject: reminder
        ? `Reminder: payment due - ${capitalize(appointmentType)} with ${expertName}`
        : `Payment Required - ${capitalize(appointmentType)} with ${expertName}`,
    },
    defaults: {
      entityRef: paymentRef(paymentId),
      budgetMs: EMAIL_BUDGET_MS.WEBHOOK,
    },
  }),
);

export interface PaymentSuccessEmailArgs {
  email: string;
  name: string;
  expertName: string;
  appointmentType: AppointmentType;
  amount: number;
  currency: string;
  receiptUrl?: string;
  dashboardUrl?: string;
  paymentReference?: string;
}

export async function renderPaymentSuccessEmail({
  email,
  name,
  expertName,
  appointmentType,
  amount,
  currency,
  receiptUrl,
  dashboardUrl = "/dashboard",
  paymentReference,
}: PaymentSuccessEmailArgs): Promise<RenderedEmail> {
  const rendered = await renderEmail(
    PaymentSuccessEmail({
      name,
      expertName,
      appointmentType,
      amount,
      currency,
      receiptUrl: receiptUrl ? absolute(receiptUrl) : undefined,
      dashboardUrl: absolute(dashboardUrl),
      paymentReference,
    }),
  );
  return {
    from: SENDERS.payments,
    to: email,
    subject: `Payment Confirmed - ${capitalize(appointmentType)} with ${expertName}`,
    ...rendered,
  };
}

export interface PaymentFailedEmailArgs {
  email: string;
  name: string;
  expertName: string;
  appointmentType: AppointmentType;
  amount: number;
  currency: string;
  retryUrl: string;
  failureReason?: string;
  paymentId?: string;
}

export async function renderPaymentFailedEmail({
  email,
  name,
  expertName,
  appointmentType,
  amount,
  currency,
  retryUrl,
  failureReason = "Payment could not be processed",
}: PaymentFailedEmailArgs): Promise<RenderedEmail> {
  const rendered = await renderEmail(
    PaymentFailedEmail({
      name,
      expertName,
      appointmentType,
      amount,
      currency,
      retryUrl: absolute(retryUrl),
      failureReason,
    }),
  );
  return {
    from: SENDERS.payments,
    to: email,
    subject: `Payment Failed - ${capitalize(appointmentType)} with ${expertName}`,
    ...rendered,
  };
}

export async function stageOrgInvitationEmail(
  {
    email,
    inviterName,
    orgName,
    role,
    inviteUrl,
    expiresAt,
  }: {
    email: string;
    inviterName: string;
    orgName: string;
    role: string;
    inviteUrl: string;
    expiresAt?: string;
  },
  opts: StageOptions = {},
): Promise<StagedSend | null> {
  return stageSend(
    "ORG_INVITATION",
    OrgInvitationEmail({
      inviterName,
      orgName,
      role,
      inviteUrl: absolute(inviteUrl),
      expiresAt,
    }),
    {
      from: SENDERS.notifications,
      to: email,
      subject: orgInvitationSubject(orgName),
    },
    opts,
  );
}

/** To the address an account asks to move to, before it is proven, so it names nobody. */
export async function stageEmailChangeCodeEmail(
  {
    email,
    code,
    expiresInMinutes,
    userId,
  }: { email: string; code: string; expiresInMinutes: number; userId: string },
  tx: StageOptions["tx"],
): Promise<StagedSend | null> {
  return stageSend(
    "EMAIL_CHANGE_CODE",
    EmailChangeCodeEmail({ code, expiresInMinutes }),
    {
      from: SENDERS.security,
      to: email,
      subject: "Confirm your new Familiarise email",
    },
    { tx, entityRef: userRef(userId) },
  );
}

export async function stageEmailChangeUndoEmail(
  { email, token, userId }: { email: string; token: string; userId: string },
  tx: StageOptions["tx"],
): Promise<StagedSend | null> {
  return stageSend(
    "EMAIL_CHANGE_UNDO",
    EmailChangeUndoEmail({
      undoLink: `${getAppUrl()}/auth/email-change/undo?token=${encodeURIComponent(token)}`,
    }),
    {
      from: SENDERS.security,
      to: email,
      subject: "Undo the change of your Familiarise email",
    },
    { tx, entityRef: userRef(userId) },
  );
}

const orgInvitationSubject = (orgName: string) =>
  `You're invited to join ${orgName} on Familiarise`;

/** Records, inside `tx`, an invitation email that is not sent: a body-less row born dead, never attempted. */
export async function stageOrgInvitationNotSent(
  { email, orgName }: { email: string; orgName: string },
  opts: {
    tx: NonNullable<StageOptions["tx"]>;
    entityRef: string;
    lastError: string;
  },
): Promise<void> {
  await opts.tx.emailOutbox.create({
    data: {
      recipient: email,
      fromAddress: SENDERS.notifications,
      subject: orgInvitationSubject(orgName),
      htmlBody: REDACTED_CREDENTIAL_BODY,
      textBody: null,
      emailType: "ORG_INVITATION",
      status: "DEAD_LETTER",
      lastError: opts.lastError,
      entityRef: opts.entityRef,
    },
    select: { id: true },
  });
}

// ── Newsletter & Contact Senders ────────────────────────────────────────────

export async function sendNewsletterConfirmEmail(
  {
    email,
    name,
    issuedAt,
  }: {
    email: string;
    name?: string | null;
    issuedAt: number;
  },
  opts: SendOptions = {},
) {
  let confirmLink: string;
  try {
    confirmLink = buildConfirmUrl(email, issuedAt);
  } catch (error) {
    console.error("Failed to sign newsletter confirmation link:", error);
    return { success: false as const, error };
  }
  if (process.env.NODE_ENV === "development") {
    console.log(`[newsletter-confirm] ${email} -> ${confirmLink}`);
  }
  return send(
    "NEWSLETTER_CONFIRM",
    NewsletterConfirmEmail({ name, confirmLink }),
    {
      from: SENDERS.newsletter,
      to: email,
      subject: "Confirm your Familiarise newsletter subscription",
    },
    {
      entityRef: `newsletter:${email}`,
      budgetMs: EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER,
      ...opts,
    },
  );
}

const NEWSLETTER_WELCOME = "NEWSLETTER_WELCOME";

/** Renders the welcome before the confirming transaction; null when it could not be rendered, which never stops a confirmation. */
export async function prepareNewsletterWelcomeEmail({
  email,
  name,
}: {
  email: string;
  name: string | null;
}): Promise<RenderedEmail | null> {
  let unsubscribeLink: string;
  try {
    unsubscribeLink = buildUnsubscribeUrl(email);
  } catch (error) {
    console.error("Failed to sign newsletter unsubscribe link:", error);
    return null;
  }
  const message = await renderEnvelope(
    NEWSLETTER_WELCOME,
    NewsletterWelcomeEmail({ name, unsubscribeLink }),
    {
      from: SENDERS.newsletter,
      to: email,
      subject: "Welcome to the Familiarise newsletter",
      headers: listUnsubscribeHeaders(unsubscribeLink),
    },
  );
  return "error" in message ? null : message;
}

/** Stages the welcome in the transaction that confirms the subscription. */
export async function stageNewsletterWelcomeEmail(
  tx: StageOptions["tx"],
  email: string,
  message: RenderedEmail,
): Promise<StagedSend> {
  const staged = await stage(message, NEWSLETTER_WELCOME, {
    tx,
    entityRef: `newsletter:${email}`,
  });
  return { emailType: NEWSLETTER_WELCOME, staged, message };
}

export async function sendContactInquiryEmail(
  {
    firstName,
    lastName,
    email,
    phone,
    subject,
    message,
    category,
    referenceNumber,
  }: {
    firstName: string;
    lastName: string;
    email: string;
    phone?: string | null;
    subject: string;
    message: string;
    category?: string | null;
    referenceNumber: string;
  },
  opts: SendOptions = {},
) {
  const isGrievance = category === "grievance";
  return send(
    "CONTACT_INQUIRY",
    ContactInquiryEmail({
      firstName,
      lastName,
      email,
      phone,
      subject,
      message,
      category,
      referenceNumber,
    }),
    {
      from: SENDERS.notifications,
      to: contactInboxAddress(),
      subject: `[${isGrievance ? "Grievance" : "Contact"} ${referenceNumber}] ${subject}`,
      replyTo: email,
    },
    {
      entityRef: isGrievance
        ? `grievance:${referenceNumber}`
        : `contact:${email}`,
      budgetMs: EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER,
      ...opts,
    },
  );
}

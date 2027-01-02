/**
 * POST /api/contact
 *
 * The lead-capture endpoint behind the /contactus form, which both /enterprise
 * CTAs point at.
 *
 * Public and unauthenticated by necessity — a prospect has no account yet — so
 * it carries the same protections as the other public write endpoints: a
 * per-IP rate limit, a honeypot, a Turnstile check and strict length caps.
 * Delivery failures fall through to the EmailOutbox retry worker rather than
 * being swallowed.
 */

import { createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { Prisma, type LeadSource } from "@prisma/client";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { sendContactInquiryEmail } from "@/lib/email";
import { applyRateLimit, getClientIp, spamLimiter } from "@/lib/rate-limit";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import { overRecipientCap } from "@/lib/email/recipient-cap";
import {
  turnstileHostnames,
  turnstileVerifySecret,
  verifyTurnstileToken,
} from "@/lib/turnstile";
import { newId } from "@/lib/ids/new-id";
import { createGrievanceCaseTx } from "@/lib/support/create-ticket";
import {
  INTAKE_RECEIPT_EMAIL_TYPE,
  resolvePublicIntakeUserId,
  stageExternalIntakeReceiptTx,
} from "@/lib/support/external-requester";
import {
  CONTACT_CAPTCHA_COPY,
  INQUIRY_CATEGORIES,
} from "@/app/(pages)/constants";
import {
  DEMO_BUDGET_BANDS,
  DEMO_BUDGET_BAND_VALUES,
  DEMO_TEAM_SIZES,
  DEMO_TEAM_SIZE_VALUES,
  DEMO_USE_CASES,
  DEMO_USE_CASE_VALUES,
} from "@/app/enterprise/demo/constants";
import { optionalE164PhoneSchema } from "@/schemas/phone";

const CATEGORY_SET = new Set<string>(INQUIRY_CATEGORIES.map((c) => c.value));

const ContactBodySchema = z.object({
  firstName: z.string().trim().min(1, "First name is required").max(100),
  lastName: z.string().trim().min(1, "Last name is required").max(100),
  email: z.string().trim().email("Enter a valid email address").max(320),
  phone: optionalE164PhoneSchema,
  subject: z.string().trim().min(1, "Subject is required").max(200),
  message: z.string().trim().min(1, "Message is required").max(5000),
  category: z
    .string()
    .refine((v) => v === "" || CATEGORY_SET.has(v), {
      message: "Unknown inquiry category",
    })
    .optional()
    .or(z.literal("")),
  // Sent only by the /enterprise/demo form.
  // One line only: a newline here would let a submitter forge the labelled
  // lines appended to the lead message.
  companyName: z
    .string()
    .trim()
    .max(200)
    .transform((v) => v.replace(/\s+/g, " "))
    .optional(),
  useCase: z.enum(DEMO_USE_CASE_VALUES).optional(),
  teamSize: z.enum(DEMO_TEAM_SIZE_VALUES).optional(),
  budgetBand: z.enum(DEMO_BUDGET_BAND_VALUES).optional(),
  // Honeypot: a real person never fills a hidden field. Bots fill everything.
  // Present in the payload but never rendered visibly.
  website: z.string().max(200).optional(),
});

type ContactBody = z.infer<typeof ContactBodySchema>;

const LEAD_SOURCE_BY_CATEGORY: Partial<Record<string, LeadSource>> = {
  enterprise: "ENTERPRISE",
  "team-training": "TEAM_TRAINING",
};

/** The demo form's structured answers, appended so staff see them in the lead and the email. */
function messageWithDemoDetails(data: ContactBody): string {
  const label = (
    options: readonly { value: string; label: string }[],
    value: string | undefined,
  ) => options.find((o) => o.value === value)?.label;
  const lines: [string, string][] = [];
  const add = (key: string, value: string | undefined) => {
    if (value) lines.push([key, value]);
  };
  add("Company", data.companyName);
  add("Interested in", label(DEMO_USE_CASES, data.useCase));
  add("Team size", label(DEMO_TEAM_SIZES, data.teamSize));
  add("Budget", label(DEMO_BUDGET_BANDS, data.budgetBand));
  if (lines.length === 0) return data.message;
  const details = lines.map((line) => line.join(": ")).join("\n");
  return `${data.message}\n\n${details}`;
}

async function recordContactLeadIfApplicable(data: ContactBody): Promise<void> {
  const sourceCategory = LEAD_SOURCE_BY_CATEGORY[data.category ?? ""];
  if (!sourceCategory) return;
  const message = messageWithDemoDetails(data);
  const dayBucket = new Date().toISOString().slice(0, 10);
  const submissionKey = createHash("sha256")
    .update(
      JSON.stringify([
        dayBucket,
        data.email.toLowerCase(),
        data.firstName,
        data.lastName,
        data.phone ?? "",
        data.subject,
        message,
        data.category ?? "",
        data.companyName ?? "",
      ]),
    )
    .digest("hex");
  try {
    await prisma.lead.create({
      data: {
        submissionKey,
        sourceCategory,
        companyName: data.companyName || null,
        contactName: `${data.firstName} ${data.lastName}`.trim(),
        contactEmail: data.email,
        phone: data.phone || null,
        subject: data.subject,
        message,
      },
    });
  } catch (err) {
    if (!(
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    )) {
      throw err;
    }
  }
}

/**
 * A signed-in filer's grievance belongs to their account and is answered in
 * the dashboard; an anonymous one is held by the public-intake system user and
 * receives staff content only once its email address is confirmed.
 */
async function recordPublicGrievanceTicket(
  data: ContactBody,
): Promise<string | null> {
  if (data.category !== "grievance") return null;
  const session = await getSession().catch(() => null);
  const sessionUser = session?.user?.id
    ? await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { id: true, email: true, name: true },
      })
    : null;
  const ownerId = sessionUser?.id ?? (await resolvePublicIntakeUserId());
  const name = sessionUser?.name ?? `${data.firstName} ${data.lastName}`.trim();
  const email = sessionUser?.email ?? data.email;
  // The cap reads Redis, so it is checked before the transaction opens.
  const sendReceipt =
    !sessionUser && !(await overRecipientCap(email, INTAKE_RECEIPT_EMAIL_TYPE));

  return prisma.$transaction(async (tx) => {
    const supportCase = await createGrievanceCaseTx(tx, {
      category: "GRIEVANCE",
      ownerId,
      title: `[Grievance] ${data.subject || "Public Grievance"}`,
      description: sessionUser
        ? data.message
        : `Submitted via public form by ${name} <${email}>\n\n${data.message}`,
      message: {
        authorUserId: sessionUser?.id ?? null,
        body: data.message,
        metadata: sessionUser
          ? { origin: "public-grievance" }
          : { origin: "public-grievance", email, name },
      },
      ...(sessionUser
        ? {}
        : { external: { email, name, receipt: sendReceipt } }),
    });
    if (sendReceipt)
      await stageExternalIntakeReceiptTx(tx, {
        caseId: supportCase.id,
        reference: supportCase.referenceNumber,
        to: email,
      });
    return supportCase.referenceNumber;
  });
}

/** The handle of a message that opens no case: our inbox finds it by this text. */
const newMessageReference = () =>
  `MSG-${newId().replace(/-/g, "").slice(-8).toUpperCase()}`;

/** A check that could not run refuses with a retry message; the grievance officer's address stays open. */
const unverifiedRefusal = () =>
  NextResponse.json(
    {
      error: CONTACT_CAPTCHA_COPY.unavailable,
      code: "VERIFICATION_UNAVAILABLE",
    },
    { status: 503 },
  );

/** Null when the token passes, or when keys are unset off a deployed build (`next dev`, tests); never accepts unverified otherwise. */
async function turnstileRefusal(
  req: NextRequest,
  ip: string,
): Promise<NextResponse | null> {
  const sentryEnvironment = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
  const secretKey = turnstileVerifySecret({
    secretKey: process.env.TURNSTILE_SECRET_KEY,
    siteKey: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
    sentryEnvironment,
  });
  // Every deployed context carries the keys (production, previews, branch deploys); a build without them refuses.
  if (!secretKey)
    return process.env.NODE_ENV === "production" ? unverifiedRefusal() : null;
  const verdict = await verifyTurnstileToken(
    req.headers.get("x-captcha-response"),
    {
      secretKey,
      allowedHostnames: turnstileHostnames({
        sentryEnvironment,
        authUrl: process.env.BETTER_AUTH_URL,
      }),
      remoteIp: ip,
    },
  );
  switch (verdict.outcome) {
    case "PASS":
      return null;
    case "MISSING":
      return NextResponse.json(
        { error: CONTACT_CAPTCHA_COPY.missing, code: "MISSING_RESPONSE" },
        { status: 400 },
      );
    case "REJECTED":
      return NextResponse.json(
        { error: CONTACT_CAPTCHA_COPY.failed, code: "VERIFICATION_FAILED" },
        { status: 403 },
      );
    case "UNAVAILABLE":
      captureThrottled("contact:turnstile", verdict.error, {
        subsystem: "contact",
        op: "turnstile-siteverify",
        level: "warning",
      });
      return unverifiedRefusal();
  }
}

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);

  const rl = await applyRateLimit(spamLimiter, `contact:${ip}`);
  if (rl) return rl;

  const raw = await req.json().catch(() => null);
  const parsed = ContactBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Please correct the highlighted fields.",
        fieldErrors: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  // Honeypot tripped — respond exactly as we would on success so the bot gets
  // no signal, but do not send anything.
  if (parsed.data.website) {
    return NextResponse.json(
      { ok: true, referenceNumber: newMessageReference() },
      { status: 202 },
    );
  }

  const refusal = await turnstileRefusal(req, ip);
  if (refusal) return refusal;

  await recordContactLeadIfApplicable(parsed.data);
  const referenceNumber =
    (await recordPublicGrievanceTicket(parsed.data)) ?? newMessageReference();

  const result = await sendContactInquiryEmail({
    firstName: parsed.data.firstName,
    lastName: parsed.data.lastName,
    email: parsed.data.email,
    phone: parsed.data.phone || null,
    subject: parsed.data.subject,
    message: messageWithDemoDetails(parsed.data),
    category: parsed.data.category || null,
    referenceNumber,
  });

  if (!result.success && !result.staged) {
    return NextResponse.json(
      {
        error:
          "We could not send your message right now. Please email us directly and we will pick it up.",
      },
      { status: 502 },
    );
  }

  return NextResponse.json({ ok: true, referenceNumber }, { status: 202 });
}

import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { admin, customSession, emailOTP, twoFactor } from "better-auth/plugins";
import { adminAc, userAc, defaultAc } from "better-auth/plugins/admin/access";
import { sso } from "@better-auth/sso";
import { passkey } from "@better-auth/passkey";
import bcrypt from "bcrypt";
import prisma from "@/lib/prisma";
import { scheduleAfter } from "@/lib/api/after-safe";
import { CLIENT_IP_HEADER } from "@/lib/request-ip";
import { assertSsoSessionAllowed } from "@/lib/sso/enforce-session";
import {
  assertSsoAccountClaims,
  assertSsoAccountUpdate,
  discardUnfinishedSsoUser,
} from "@/lib/sso/account-claims";
import { ssoPluginOptions } from "@/lib/sso/plugin-options";
import {
  assertSsoAccountLink,
  assertSsoEmailOnDomain,
  isSsoProviderId,
} from "@/lib/sso/account-domain";
import {
  VERIFICATION_CODE_TTL_SECONDS,
  accountLifecycle,
  notifyAccountLinked,
  notifyExistingAccountSignUp,
  onPasswordReset,
  provisionNewUser,
  sendVerificationCode,
  userFlags,
  welcomeVerifiedUser,
} from "@/lib/auth/account-lifecycle";
import { reportAuthLogToSentry } from "@/lib/auth/auth-logger";
import { browserCookies } from "@/lib/auth/browser-cookies";
import { corePolicy } from "@/lib/auth/core-policy";
import { identityPolicy } from "@/lib/auth/identity-policy";
import { verificationPassword } from "@/lib/auth/verification-password";
import {
  codeRefusedLater,
  sendingStopPolicy,
} from "@/lib/auth/sending-stop-policy";
import { twoFactorRecovery } from "@/lib/auth/two-factor-recovery";
import {
  SESSION_PROFILES_AND_MEMBERSHIPS_SELECT,
  sessionProfilesAndMemberships,
} from "@/lib/auth/session-profiles";
import {
  isBackofficeRole,
  refusesOperatorAccount,
  refusesOperatorSession,
} from "@/lib/auth/operator-session-policy";
import {
  deployEnvironment,
  isQaOperatorExemptFrom2fa,
} from "@/lib/auth/qa-accounts";
import {
  SESSION_EXPIRES_IN_SECONDS,
  authenticationStart,
  cappedSessionFields,
  refreshSessionLifetime,
  sessionMaxAgeMs,
} from "@/lib/auth/session-lifetime";
import {
  refuseErasedSession,
  removeErasedAccountLink,
} from "@/lib/auth/refuse-erased-session";
import { supersededSessionRevocation } from "@/lib/auth/supersede-session";
import { breachedPasswordCheck } from "@/lib/auth/password-policy";
import { networkPrefix, signInThrottle } from "@/lib/auth/account-throttle";
import { turnstileCaptcha } from "@/lib/auth/captcha";
import { turnstileHostnames } from "@/lib/turnstile";
import {
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
} from "@/lib/auth/password-rules";
import { authRateLimit } from "@/lib/auth/rate-limit";
import { betterAuthTrustedOrigins } from "@/lib/auth/trusted-origins";
import { stripSessionToken } from "@/lib/auth/strip-session-token";
import { notifySecurityEvents } from "@/lib/auth/security-event-hook";
import { revokeSessionById } from "@/lib/auth/session-revoke";
import {
  endSessionsWithinRequest,
  noteSignInStart,
  noteWritten,
  passesGateLater,
  pendingPassword,
  signInGate,
} from "@/lib/auth/sign-in-gate";
import {
  endReasonForPath,
  recordSessionEnds,
  recordSessionStart,
  recordSignIn,
  sessionSnapshot,
  stampSessionEnds,
} from "@/lib/auth/session-access-log";
import { resetReturnPath } from "@/lib/navigation/auth-return";
import { previewSocialSignIn } from "@/lib/auth/preview-social-sign-in";
import { socialProviderConfig } from "@/lib/auth/social-providers";
import {
  assertOperatorMayEnableTwoFactor,
  assertTwoFactorRequestPolicy,
  generateBackupCodes,
  isTwoFactorEnrolment,
} from "@/lib/auth/two-factor-policy";
import { assertSensitiveAuthAction } from "@/lib/auth/step-up";
import {
  assertOperatorMayRegisterPasskey,
  operatorPasskeyOptions,
  refusePasskeyOfEndedSession,
} from "@/lib/auth/passkey-policy";
import { sendSecurityEventEmail } from "@/lib/auth/security-email";
import { isMobileRequest } from "@/lib/mobile/v1/request-scope";
import {
  isSentryIdentityEnabled,
  resolveSentryUserId,
} from "@/lib/observability/identity";

// STAFF = moderator: read users only. No `session:*` (those endpoints return
// raw tokens) and no `set-role`/`ban`: /admin/set-role never compares ranks.
const staffAc = defaultAc.newRole({
  user: ["list", "get"],
});

const ID_TOKEN_PATHS = new Set(["/sign-in/social", "/link-social"]);

/** The provider's ID token names the person and is needed only by the checks at sign-in, so no row keeps it. */
const WITHOUT_ID_TOKEN = { data: { idToken: null } };

export const auth = betterAuth({
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL,
  trustedOrigins: betterAuthTrustedOrigins(),

  // BetterAuth swallows endpoint exceptions into 500s; this forwards its
  // `error` logs to Sentry (lib/auth/auth-logger.ts).
  logger: {
    log: reportAuthLogToSentry,
  },

  // Endpoints that return raw session tokens (bearer credentials for the
  // whole account) or bypass the app's audited revoke path. Every session
  // list and revoke in the app goes through lib/auth/session-select.ts and
  // lib/auth/session-revoke.ts instead. Blocks HTTP only; `auth.api.*`
  // server calls are unaffected.
  disabledPaths: [
    "/list-sessions",
    "/revoke-session",
    "/revoke-sessions",
    "/revoke-other-sessions",
    // No caller: these hand out the linked provider's OAuth tokens or let the
    // browser write session fields.
    "/get-access-token",
    "/account-info",
    "/refresh-token",
    "/update-session",
    // Email/SMS OTP is not configured; operators use TOTP or backup codes.
    "/two-factor/send-otp",
    "/two-factor/verify-otp",
    // Session + password would return the TOTP secret, letting a session thief
    // clone the authenticator. Enrolment shows the URI from /two-factor/enable.
    "/two-factor/get-totp-uri",
    // The admin plugin's whole HTTP surface. It stays installed for the
    // role/ban columns, the sign-in ban check and the server-side
    // `auth.api.createUser` used by staff onboarding, but its endpoints skip
    // the back-office permission matrix, the 2FA gate and OpsActionLog. Every
    // operator action has an audited door under app/api/admin instead.
    // Impersonation is off: support reads a customer's data through the
    // back office, it does not become the customer.
    "/admin/set-role",
    "/admin/get-user",
    "/admin/create-user",
    "/admin/update-user",
    "/admin/list-users",
    "/admin/list-user-sessions",
    "/admin/unban-user",
    "/admin/ban-user",
    "/admin/impersonate-user",
    "/admin/stop-impersonating",
    "/admin/revoke-user-session",
    "/admin/revoke-user-sessions",
    "/admin/remove-user",
    "/admin/set-user-password",
    "/admin/has-permission",
    // Verification is a 6-digit code (emailOTP below). The link endpoints and
    // the plugin's OTP sign-in, reset and email-change flows stay unmounted.
    "/verify-email",
    "/send-verification-email",
    "/sign-in/email-otp",
    "/email-otp/check-verification-otp",
    "/email-otp/request-password-reset",
    "/forget-password/email-otp",
    "/email-otp/reset-password",
    "/email-otp/request-email-change",
    "/email-otp/change-email",
    // SSO provider lifecycle. Registration, edits and deletes go through
    // app/api/organizations/[orgId]/sso/providers (org-scoped, audited,
    // server-generated providerId), and approval through the ADMIN door
    // under app/api/admin/organizations. Without the organization plugin the
    // plugin's own endpoints authorize on `provider.userId`, which our
    // org-scoped rows leave null, and its verify-domain endpoint would flip
    // `domainVerified` without staff approval.
    "/sso/register",
    "/sso/providers",
    "/sso/get-provider",
    "/sso/update-provider",
    "/sso/delete-provider",
    "/sso/request-domain-verification",
    "/sso/verify-domain",
    "/sso/saml2/sp/metadata",
    // The shared callback only serves providers with `redirectURI` set; ours
    // all return to /sso/callback/:providerId, which enforcement keys on.
    "/sso/callback",
    // The preview proxy's old address; it finishes on /callback/:id/oauth-proxy.
    "/oauth-proxy-callback",
  ],

  // SSO is OIDC-only, but @better-auth/sso 1.7.14 has no switch to leave the
  // SAML endpoints unmounted, and `disabledPaths` matches concrete paths so
  // it cannot cover the `:providerId` ones. `ctx.path` here is the route
  // template, so one prefix check 404s the whole SAML surface.
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path?.startsWith("/sso/saml2")) {
        throw new APIError("NOT_FOUND");
      }
      await noteSignInStart(ctx.path);
      // sign-in/sso resolves `organizationSlug` through the organization
      // plugin's model, which is not mounted, so the adapter would throw a
      // 500 (and an auth-error Sentry event) on a junk parameter. Our client
      // signs in by providerId or email only.
      if (ctx.path === "/sign-in/sso" && ctx.body?.organizationSlug) {
        throw new APIError("BAD_REQUEST", {
          message: "organizationSlug is not supported",
        });
      }
      // Only the app sends an ID token, through a door that requires its nonce and takes it once.
      if (
        ID_TOKEN_PATHS.has(ctx.path ?? "") &&
        ctx.body?.idToken &&
        !isMobileRequest()
      ) {
        throw new APIError("NOT_FOUND");
      }
      await assertTwoFactorRequestPolicy(ctx);
      await assertOperatorMayEnableTwoFactor(ctx);
      await assertSensitiveAuthAction(ctx);
      await assertOperatorMayRegisterPasskey(ctx);
    }),
    after: createAuthMiddleware(async (ctx) => {
      await refusePasskeyOfEndedSession(ctx);
      await notifySecurityEvents(ctx);
      return stripSessionToken(ctx);
    }),
  },

  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),

  // Per-IP budgets in Upstash (lib/auth/rate-limit.ts); middleware.ts skips
  // /api/auth/* so nothing is counted twice.
  rateLimit: authRateLimit,

  emailAndPassword: {
    enabled: true,
    minPasswordLength: PASSWORD_MIN_LENGTH,
    // bcrypt reads 72 bytes; password-policy.ts also caps the UTF-8 byte length.
    maxPasswordLength: PASSWORD_MAX_BYTES,
    // No session until the address is proven, so a pre-registered victim
    // address cannot be auto-linked into on a later OAuth sign-in. This also
    // makes a duplicate sign-up answer exactly like a new one.
    requireEmailVerification: true,
    // Scheduled like the code a new address gets, so both answers cost the same.
    onExistingUserSignUp: async ({ user }) => {
      void scheduleAfter(
        () => notifyExistingAccountSignUp(user),
        "auth:existing-account",
      );
    },
    password: {
      hash: (password) => bcrypt.hash(password, 12),
      verify: async ({ password, hash }) => {
        return bcrypt.compare(password, hash);
      },
    },
    sendResetPassword: async ({ user, url, token }) => {
      // A new operator's first "reset" is their invitation: the account was
      // created with a random password (lib/auth/operators.ts), so the email
      // says "set your password" until they have enrolled 2FA.
      const { role, twoFactorEnabled } = user as {
        role?: string | null;
        twoFactorEnabled?: boolean | null;
      };
      // Better Auth starts this callback before the response; the send itself
      // begins only after it, so timing cannot reveal the account.
      const mayMail = await passesGateLater();
      void scheduleAfter(async () => {
        if (!(await mayMail())) return;
        // Loaded on send so the email stack stays out of every route's auth graph.
        const { sendPasswordResetEmail } = await import("@/lib/email");
        await sendPasswordResetEmail({
          email: user.email,
          name: user.name || "User",
          token,
          callbackUrl: resetReturnPath(url),
          userId: user.id,
          invite: isBackofficeRole(role) && twoFactorEnabled !== true,
        });
      }, "auth:reset-password");
    },
    resetPasswordTokenExpiresIn: 1800, // 30 minutes
    // A reset ends EVERY session, a thief's included. The resetting browser
    // holds no session, so nothing needs preserving. (changePassword keeps
    // the current session via `revokeOtherSessions: true` instead.)
    revokeSessionsOnPasswordReset: true,
    onPasswordReset: async ({ user }, request) => {
      await endSessionsWithinRequest(user.id);
      await signInThrottle.clear(user.email, networkPrefix(request?.headers));
      await onPasswordReset(user);
    },
  },

  // The sender is emailOTP's (overrideDefaultEmailVerification). Verifying
  // needs the code and the sign-up password (lib/auth/verification-password.ts).
  emailVerification: {
    sendOnSignUp: true,
    // Only reached after the password matched, so it proves the password too.
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    // Credential sign-ups get the welcome mail only now.
    afterEmailVerification: async (user) => {
      if (isBackofficeRole(userFlags(user).role)) return;
      welcomeVerifiedUser(user);
    },
  },

  // Reset tokens and OTP identifiers are stored as SHA-256, so a leaked
  // verifications table yields no usable links or codes.
  verification: { storeIdentifier: "hashed" },

  // Only providers whose client id and secret are configured.
  socialProviders: socialProviderConfig(),

  account: {
    accountLinking: {
      enabled: true,
      // No trustedProviders on purpose. A trusted provider links into an
      // existing account on its email claim alone, so a provider that lets
      // users set an unverified email could take over any account. Without
      // it, BetterAuth only auto-links when the provider asserts
      // email_verified AND the local user's email is verified
      // (requireLocalEmailVerified, default true), and identityPolicy
      // narrows that to a provider that runs the mailbox itself.
    },
    // OAuth tokens are encrypted with the Better Auth secret; nothing in the
    // app reads them directly.
    encryptOAuthTokens: true,
    // Stated so an upstream default change cannot stop token rotation.
    updateAccountOnSignIn: true,
  },

  // Every cookie and IP attribute is stated so it is reviewable and a default
  // change upstream cannot move it silently.
  advanced: {
    // Netlify serves over https, so this is already what BetterAuth derives —
    // but "already correct by coincidence" is not the same as asserted, and the
    // session cookie carries the whole session. Stated, not relied upon.
    useSecureCookies: true,
    // `__Secure-` is the default prefix with useSecureCookies on. Stated
    // because `lib/auth-session-lookup.ts` hardcodes both names when it has to
    // clear a stale cookie, and a prefix change would silently desync the two.
    cookiePrefix: "better-auth",
    // Better Auth omits every id and Prisma's @default(uuid(7)) fills it. Only "uuid" also formats
    // the reserved verification ids as uuids, which the uuid `verifications.id` column requires.
    database: { generateId: "uuid" },
    defaultCookieAttributes: {
      // `lax` still sends the cookie on a top-level GET navigation, which is
      // what the OAuth and SSO callbacks are. `strict` would drop the session
      // on every one of them.
      sameSite: "lax",
      httpOnly: true,
    },
    ipAddress: {
      // The rate-limit key and the session's recorded IP: only the single IP
      // middleware stamps, which overwrites anything the client sent.
      ipAddressHeaders: [CLIENT_IP_HEADER],
      // Key IPv6 on the /64. One host usually owns a whole /64, so per-address
      // keys would let it rotate through 2^64 buckets.
      ipv6Subnet: 64,
    },
    // Auth mail is sent after the response (Netlify waitUntil), so response
    // time no longer reveals whether an address has an account.
    backgroundTasks: {
      handler: (promise) => scheduleAfter(() => promise, "auth:background"),
    },
  },

  session: {
    expiresIn: SESSION_EXPIRES_IN_SECONDS,
    updateAge: 24 * 60 * 60, // 24 hours
    // Off: every session read hits the database, so a revoke, ban or role
    // change applies on the very next request. Lifetime caps for operators
    // and SSO sessions live in lib/auth/session-lifetime.ts.
    cookieCache: { enabled: false },
    // Stamped by app/api/user/reauthenticate; read by lib/auth/step-up.ts.
    additionalFields: {
      reauthenticatedAt: { type: "date", required: false, input: false },
    },
  },

  user: {
    validateUserInfo: identityPolicy,
    additionalFields: {
      role: {
        type: "string",
        required: false,
        defaultValue: "USER",
        input: false,
      },
      onboardingCompleted: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      // Written server-side by onboarding and profile routes, never through
      // /sign-up/email or /update-user.
      phone: {
        type: "string",
        required: false,
        input: false,
      },
      timezone: {
        type: "string",
        required: false,
        input: false,
      },
      address: {
        type: "string",
        required: false,
        input: false,
      },
    },
  },

  databaseHooks: {
    user: {
      create: {
        // Checked here as well as in account.create.before: the adapter runs
        // without transactions, so a refusal at the account step would leave
        // the user row (and its welcome email) behind, squatting the address.
        before: async (user, ctx) => {
          if (ctx?.path?.startsWith("/sso/")) {
            await assertSsoEmailOnDomain(ctx.params?.providerId, user.email);
            return { data: { emailVerified: true } };
          }
        },
        after: async (user, ctx) => {
          await provisionNewUser(user, ctx?.path);
        },
      },
      update: {
        // Enrolment ends every session; the plugin then mints the enrolling
        // device's new one.
        after: async (user, ctx) => {
          if (isTwoFactorEnrolment(user, ctx?.path)) {
            await endSessionsWithinRequest(user.id);
            await sendSecurityEventEmail(user, { kind: "authenticator-added" });
          }
        },
      },
    },
    // Server-side SSO veto. Runs on every session creation path (credential,
    // OAuth, SSO, verification) just before the cookie is issued, so it is THE
    // enforcement gate: a direct POST to `/api/auth/sign-in/email` that
    // bypasses the sign-in UI is rejected here.
    //
    // For an enforced email domain only an approved provider covering that
    // domain may mint the session, through its SSO callback. Domains no
    // approved provider covers fail open — see `lib/sso/enforce-session.ts`.
    //
    // The same hook keeps operators on password + TOTP: the twoFactor plugin
    // never challenges a social or SSO callback, so those are refused here
    // for STAFF/ADMIN (lib/auth/operator-session-policy.ts). It also applies
    // the lifetime caps (lib/auth/session-lifetime.ts); `update.before` holds
    // them on refresh.
    session: {
      create: {
        before: async (session, ctx) => {
          // A password change writes the password first and opens this session last.
          if (ctx?.path === "/change-password") {
            await endSessionsWithinRequest(session.userId);
          }
          const user = await prisma.user.findUnique({
            where: { id: session.userId },
            select: { email: true, role: true, twoFactorEnabled: true },
          });

          // Before the row exists: the app has no second factor for staff.
          if (isMobileRequest() && isBackofficeRole(user?.role)) {
            throw new APIError("FORBIDDEN", {
              message: "Staff and admin accounts sign in on the web.",
              code: "OPERATOR_ACCOUNT_WEB_ONLY",
            });
          }
          if (refusesOperatorSession(user?.role, ctx?.path)) {
            throw new APIError("FORBIDDEN", {
              message:
                "Staff accounts sign in with email, password and an authenticator code.",
              code: "STAFF_PASSWORD_SIGN_IN_ONLY",
            });
          }
          if (
            user &&
            ctx?.path === "/sign-in/email" &&
            user.twoFactorEnabled !== true &&
            isQaOperatorExemptFrom2fa(user, deployEnvironment())
          ) {
            console.info("[auth] QA operator signed in without 2FA", {
              userId: session.userId,
              environment: deployEnvironment().sentryEnvironment,
            });
          }

          const enforcedOrg = await assertSsoSessionAllowed(prisma, {
            email: user?.email,
            path: ctx?.path,
            providerId: ctx?.params?.providerId,
          });

          const ssoEnforced =
            ctx?.path === "/sso/callback/:providerId" &&
            (enforcedOrg?.registeredProviderIds.length ?? 0) > 0;
          const maxAgeMs = sessionMaxAgeMs(user, { ssoEnforced });
          if (maxAgeMs === null) return;
          const authStart = authenticationStart(
            ctx?.path,
            session.userId,
            ctx?.context.session?.session,
            new Date(),
          );
          return {
            data: cappedSessionFields(session.expiresAt, authStart, maxAgeMs),
          };
        },
        after: async (session, ctx) => {
          await noteWritten.session(session);
          const live = await recordSessionStart(
            sessionSnapshot(session),
            ctx?.headers ?? ctx?.request?.headers,
          );
          await refuseErasedSession(session, live);
          await recordSignIn(session.userId);
        },
      },
      // Every Better Auth delete (sign-out, an expired cookie, its revoke
      // routes) lands here; the app's own revokes stamp via stampSessionEnds.
      delete: {
        after: async (session, ctx) => {
          await recordSessionEnds(
            prisma,
            [sessionSnapshot(session)],
            endReasonForPath(ctx?.path),
          );
        },
      },
      update: {
        // Only get-session's sliding refresh writes `expiresAt`, and it has
        // just loaded this session and its user into `ctx.context.session`,
        // so the policy needs no query. Returning false makes BetterAuth drop
        // the cookie and answer no session; the row is revoked first.
        before: async (data, ctx) => {
          const current = ctx?.context.session;
          if (!data.expiresAt || !current) return;
          const decision = refreshSessionLifetime(
            current.user as { role?: string; twoFactorEnabled?: boolean },
            current.session,
            new Date(data.expiresAt),
            new Date(),
          );
          if (decision.kind === "end") {
            const { ended } = await revokeSessionById(
              prisma,
              current.session.userId,
              current.session.id,
              "EXPIRED",
            );
            await stampSessionEnds(ended);
            return false;
          }
          if (decision.expiresAt) {
            return { data: { expiresAt: decision.expiresAt } };
          }
        },
      },
    },
    account: {
      create: {
        before: async (account, ctx) => {
          if (account.providerId === "credential") {
            // A sign-up's password opens nothing before the emailed code, which is mailed after the gate.
            return account.password && ctx?.path !== "/sign-up/email"
              ? { data: { password: pendingPassword(account.password) } }
              : undefined;
          }
          const user = await prisma.user.findUnique({
            where: { id: account.userId },
            select: { role: true, email: true },
          });
          if (refusesOperatorAccount(user?.role, account.providerId)) {
            throw new APIError("FORBIDDEN", {
              message:
                "Staff accounts sign in with email, password and an authenticator code.",
              code: "STAFF_PASSWORD_SIGN_IN_ONLY",
            });
          }
          if (isSsoProviderId(account.providerId)) {
            try {
              await assertSsoAccountLink(account, user?.email);
              await assertSsoAccountClaims(account);
            } catch (refusal) {
              await discardUnfinishedSsoUser(account.userId);
              throw refusal;
            }
          }
          return WITHOUT_ID_TOKEN;
        },
        after: async (account) => {
          await noteWritten.link(account);
          if (await removeErasedAccountLink(account)) return;
          await notifyAccountLinked(account);
        },
      },
      update: {
        before: async (account) => {
          await assertSsoAccountUpdate(account);
          if (!account.password) return WITHOUT_ID_TOKEN;
          const password = await noteWritten.password(account.password);
          return { data: { ...WITHOUT_ID_TOKEN.data, password } };
        },
      },
    },
    verification: {
      create: { after: async (row, ctx) => noteWritten.token(row, ctx) },
    },
  },

  plugins: [
    // Turnstile on sign-up, reset request and code resend (lib/auth/captcha.ts).
    ...turnstileCaptcha({
      secretKey: process.env.TURNSTILE_SECRET_KEY,
      siteKey: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
      sentryEnvironment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
      allowedHostnames: turnstileHostnames({
        sentryEnvironment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
        authUrl: process.env.BETTER_AUTH_URL,
      }),
    }),

    // Google sign-in on deploy previews, through the dev site; off in production.
    ...previewSocialSignIn({
      sentryEnvironment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT,
      authUrl: process.env.BETTER_AUTH_URL,
    }),

    // Growing Retry-After on repeated wrong passwords for one address.
    signInThrottle.plugin,

    // Rejects breached and over-72-byte passwords on sign-up, reset and change.
    breachedPasswordCheck,

    // Display-name rules, OTP type restriction, sign-up race answer.
    corePolicy,

    // The code alone does not activate a password somebody else chose.
    verificationPassword,

    // While email sending is stopped, a code or reset link is refused honestly.
    sendingStopPolicy,

    // Password-changed notice and token cleanup after /change-password.
    accountLifecycle,

    // Email verification only: the sign-in, reset and email-change flows the
    // plugin also mounts are listed in `disabledPaths`.
    emailOTP({
      overrideDefaultEmailVerification: true,
      sendVerificationOnSignUp: true,
      otpLength: 6,
      expiresIn: VERIFICATION_CODE_TTL_SECONDS,
      allowedAttempts: 5,
      storeOTP: "hashed",
      disableSignUp: true,
      sendVerificationOTP: async ({ email, otp, type }) => {
        // Begins after the response, like the reset link above.
        if (type === "email-verification") {
          const refused = await codeRefusedLater();
          const mayMail = await passesGateLater();
          void scheduleAfter(async () => {
            if (!refused() && (await mayMail()))
              await sendVerificationCode(email, otp);
          }, "auth:verification-code");
        }
      },
    }),

    // Two-factor: TOTP (authenticator app) + single-use backup codes, used by
    // operators only. Mandatory for STAFF/ADMIN: `session.create.before`
    // limits them to credential + TOTP sessions, the API/page guards in
    // lib/auth-helpers.ts and lib/auth-guard.ts confine an unenrolled
    // operator to /auth/two-factor/setup, and lib/auth-server.ts's
    // getSession() reads their session as signed out everywhere else. Off
    // production, designated QA operators skip that (lib/auth/qa-accounts.ts).
    //
    // `allowPasswordless` stays off, so enrolling needs the account password.
    // Every operator account is created with a credential account, so nobody
    // is stranded by it.
    twoFactor({
      issuer: "Familiarise",
      // The pending-2FA cookie is the window in which a correct password has
      // been given but the second factor has not. 10 minutes is the plugin
      // default and is right: long enough to fetch an authenticator, short
      // enough that a shoulder-surfed six-digit code is not worth waiting for.
      twoFactorCookieMaxAge: 600,
      backupCodeOptions: {
        amount: 10,
        length: 10,
        storeBackupCodes: "encrypted",
        customBackupCodesGenerate: generateBackupCodes,
      },
    }),

    // An ADMIN at a live challenge with no authenticator or backup code left
    // asks for a one-time emailed link that removes the second factor.
    twoFactorRecovery,

    // After twoFactor(), which clears `newSession` while a challenge is pending.
    supersededSessionRevocation,
    // Operator passkeys: registration is limited to enrolled operators in
    // hooks.before, and TOTP stays the recovery factor.
    passkey(operatorPasskeyOptions(process.env.BETTER_AUTH_URL)),

    // Moderation: provides User.banned/banReason/banExpires, blocks sign-in
    // for banned users and auto-unbans once banExpires passes. Ban writes go
    // through lib/moderation via Prisma, not auth.api.banUser.
    // defaultRole must be a valid PlatformRole enum value — the plugin's
    // user.create.before hook otherwise writes "user" and breaks signup.
    admin({
      defaultRole: "USER",
      adminRoles: ["ADMIN", "STAFF"],
      // adminRoles must map to keys in `roles` or the plugin throws at
      // module load. STAFF = moderator: a subset of full admin capability.
      // USER and ORG_OPERATOR are keys so a permission lookup never meets an
      // unknown role.
      roles: {
        ADMIN: adminAc,
        STAFF: staffAc,
        USER: userAc,
        ORG_OPERATOR: userAc,
      },
      bannedUserMessage:
        "Your account has been suspended. If you believe this is a mistake, please contact support.",
    }),

    // Enterprise: SSO plugin (OIDC). Per-org providers are linked via
    // `SsoProvider.organizationId`; options and the JIT membership hook live
    // in lib/sso/plugin-options.ts.
    sso(ssoPluginOptions),

    customSession(async ({ user: baseUser, session }) => {
      // Cast to include additionalFields (available at runtime via BetterAuth,
      // but not reflected in the customSession callback's parameter type)
      const user = baseUser as typeof baseUser & {
        role?: string | null;
        onboardingCompleted?: boolean | null;
        phone?: string | null;
        address?: string | null;
        timezone?: string | null;
        twoFactorEnabled?: boolean | null;
        banned?: boolean | null;
        banExpires?: Date | null;
      };

      // Defense in depth: sessions are deleted at ban time and sign-in
      // is plugin-gated, but a session minted in the race window must still
      // resolve as banned. `user` is the row BetterAuth just read (the cookie
      // cache is off), so it is current.
      const effectivelyBanned =
        user.banned === true &&
        (!user.banExpires || new Date(user.banExpires) > new Date());

      // The profile ids (the personas) and the active org memberships, so
      // OrgSwitcher and checkout render without another round trip. One
      // joined statement on every session read.
      const row = await prisma.user.findUnique({
        where: { id: user.id },
        select: SESSION_PROFILES_AND_MEMBERSHIPS_SELECT,
        relationLoadStrategy: "join",
      });
      const { profiles, personas, organizationMemberships } =
        sessionProfilesAndMemberships(row);

      // SSO enforcement is decided once, in `session.create.before`; this
      // hot read does not re-check it. Add a read-time check only together
      // with a consumer for it.

      return {
        user: {
          ...user,
          sentryUserId: isSentryIdentityEnabled()
            ? resolveSentryUserId(user.id)
            : undefined,
          role: user.role ?? "USER",
          onboardingCompleted: user.onboardingCompleted ?? false,
          phone: user.phone ?? undefined,
          address: user.address ?? undefined,
          timezone: user.timezone ?? undefined,
          expertProfileId: profiles.expertProfileId ?? undefined,
          learnerProfileId: profiles.learnerProfileId ?? undefined,
          staffProfileId: profiles.staffProfileId ?? undefined,
          adminProfileId: profiles.adminProfileId ?? undefined,
          orgWorkspaceProfileId: profiles.orgWorkspaceProfileId ?? undefined,
          personas,
          banned: effectivelyBanned,
          // Read by the operator 2FA gates (lib/auth-helpers.ts,
          // lib/auth-guard.ts). Fresh per request: the cookie cache is off,
          // so `user` is the row BetterAuth just read.
          twoFactorEnabled: user.twoFactorEnabled === true,
          organizationMemberships,
        },
        session: publicSession(session),
      };
    }),
    signInGate, // After every plugin that writes
    browserCookies(), // Must be last
  ],
});

/**
 * The token is the cookie's value, a bearer credential the browser already
 * holds. Impersonation is off, so its column never reaches the client either.
 */
function publicSession<T extends { token: string; impersonatedBy?: unknown }>(
  session: T,
): Omit<T, "token" | "impersonatedBy"> {
  const { token: _token, impersonatedBy: _impersonatedBy, ...rest } = session;
  return rest;
}

export type Session = typeof auth.$Infer.Session;

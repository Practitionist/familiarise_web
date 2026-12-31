import { getSessionCookie } from "better-auth/cookies";
import { NextRequest, NextResponse, after } from "next/server";

import {
  getMaintenanceState,
  isMaintenanceExempt,
  validateBypass,
  isWriteBlockedInDegraded,
  isFailClosedWhenUnreadable,
  HAS_FILE_EXTENSION,
  type MaintenanceState,
} from "@/lib/maintenance-edge";
import {
  sessionMgmtLimiter,
  searchLimiter,
  eligibilityLimiter,
  newsletterLimiter,
  availabilityLimiter,
  availabilityGridLimiter,
  orgWalletTopUpLimiter,
  ssoDomainCheckLimiter,
  inviteAcceptIpLimiter,
  applyRateLimit,
  isBypassableIp,
  streamJoinLimiter,
  streamApiLimiter,
  mobileApiIpLimiter,
} from "@/lib/rate-limit";
import { bearerToSessionCookie } from "@/lib/mobile/v1/bearer";
import { mobileError } from "@/lib/mobile/v1/error-response";
import { isMobileApiPath } from "@/lib/mobile/v1/path";
import { captureThrottled } from "@/lib/observability/throttled-capture";
import { flush } from "@sentry/core";
import { Ratelimit } from "@upstash/ratelimit";
import { CLIENT_IP_HEADER, edgeClientIp } from "@/lib/request-ip";
import {
  ATTRIBUTION_COOKIE_MAX_AGE_S,
  EXPERT_VIA_COOKIE,
  parseViaToken,
} from "@/lib/referrals/attribution-token-shape";
import {
  matchesPrefix,
  PROTECTED_PAGE_PREFIXES,
} from "@/lib/navigation/protected-routes";

const LIVENESS_PATH = "/api/health/live";

const URLS = {
  SIGNIN: "/auth/signin",
};

const ROUTE_PATTERNS = {
  PROTECTED_PREFIXES: [...PROTECTED_PAGE_PREFIXES],
  PUBLIC_AUTH_PREFIXES: ["/auth/"],
  AUTHENTICATED_API_PREFIXES: [
    "/api/verification/",
    "/api/user/",
    "/api/bookings/",
    "/api/plans/",
    "/api/participants/",
    "/api/dashboard/",
    "/api/trials/",
    "/api/scheduling/",
    "/api/admin/",
    "/api/staff/",
    "/api/organizations/",
    "/api/uploads/",
  ],
  PUBLIC_API_PREFIXES: [
    "/api/auth/",
    "/api/health/",
    "/api/organizations/public",
    // The undo of a change of email: the replaced address no longer signs in.
    "/api/user/email-change/undo",
    "/api/user/experts",
    "/api/user/reviews",
    "/api/plans/classes",
    "/api/plans/webinars",
    "/api/scheduling/availability/",
    "/api/scheduling/availability-with-allocation/",
  ],
};

const matchesAnyPrefix = (pathname: string, prefixes: string[]): boolean =>
  prefixes.some((prefix) => matchesPrefix(pathname, prefix));

function maintenanceRetryAfterHeaders(
  estimatedEnd: string | null,
): Record<string, string> {
  if (!estimatedEnd) return {};
  const secs = Math.ceil(
    (new Date(estimatedEnd).getTime() - Date.now()) / 1000,
  );
  return secs > 0 ? { "Retry-After": String(secs) } : {};
}

// Every isolate that refuses reports, so each reports rarely; an outage is one issue, not a quota drain.
const FAIL_CLOSED_ALERT_INTERVAL_MS = 15 * 60_000;

/** Pages that bookings and payments are refused because the maintenance state is not confirmed. */
function alertFailClosed(cause: MaintenanceState["unreadableCause"]): void {
  const reported = captureThrottled(
    "maintenance-edge:fail-closed",
    new Error(
      `Bookings and payments refused: maintenance state ${cause ?? "unreadable"}`,
    ),
    { subsystem: "maintenance", op: "edge-fail-closed", expected: false },
    FAIL_CLOSED_ALERT_INTERVAL_MS,
  );
  if (!reported) return;
  try {
    after(() => flush(2_000));
  } catch {
    // No request scope, as in a unit test: nothing freezes, so the flush may float.
    void flush(2_000);
  }
}

/** An API refusal middleware answers itself, in the error shape that path's callers read. */
function refuseApi(
  pathname: string,
  body: { error: string; code?: string } & Record<string, unknown>,
  init: { status: number; headers: Record<string, string> },
): NextResponse {
  if (!isMobileApiPath(pathname)) return NextResponse.json(body, init);
  return mobileError({
    status: init.status,
    code: "MAINTENANCE",
    message: "We're doing maintenance. Try again in a few minutes.",
    retryAfter: init.headers["Retry-After"],
  });
}

type MaintenanceGate =
  | { kind: "respond"; response: NextResponse }
  | { kind: "banner"; headers: Record<string, string> };

function handleMaintenance(
  req: NextRequest,
  pathname: string,
  state: MaintenanceState,
  forwarded: Headers,
): MaintenanceGate | null {
  if (
    state.unreadable &&
    isFailClosedWhenUnreadable(
      pathname,
      req.method,
      req.nextUrl.searchParams,
    ) &&
    !validateBypass(req, null)
  ) {
    alertFailClosed(state.unreadableCause);
    return {
      kind: "respond",
      response: refuseApi(
        pathname,
        {
          error: "Bookings and payments are briefly unavailable. Please retry.",
          code: "MAINTENANCE_STATE_UNREADABLE",
        },
        { status: 503, headers: { "Retry-After": "30" } },
      ),
    };
  }
  // A job twin reads the Postgres window itself, so a stale unreadable phase never holds it here.
  if (state.unreadable && matchesPrefix(pathname, "/api/cleanup/")) return null;
  if (state.phase === "OFF" || isMaintenanceExempt(pathname)) return null;
  if (validateBypass(req, state.bypassSecret)) return null;

  const headers = maintenanceRetryAfterHeaders(state.estimatedEnd);

  if (state.phase === "OFFLINE") {
    if (pathname.startsWith("/api/")) {
      return {
        kind: "respond",
        response: refuseApi(
          pathname,
          {
            error: "Service temporarily unavailable during maintenance",
            phase: "OFFLINE",
            reason: state.reason || null,
            estimatedEnd: state.estimatedEnd || null,
          },
          { status: 503, headers },
        ),
      };
    }
    const response = NextResponse.rewrite(new URL("/maintenance", req.url), {
      request: { headers: forwarded },
    });
    for (const [key, value] of Object.entries(headers)) {
      response.headers.set(key, value);
    }
    return { kind: "respond", response };
  }

  if (
    isWriteBlockedInDegraded(pathname, req.method, req.nextUrl.searchParams)
  ) {
    return {
      kind: "respond",
      response: refuseApi(
        pathname,
        {
          error: "Writes are temporarily unavailable during maintenance",
          phase: "DEGRADED",
          reason: state.reason || null,
          estimatedEnd: state.estimatedEnd || null,
        },
        { status: 503, headers },
      ),
    };
  }

  return {
    kind: "banner",
    headers: {
      "x-maintenance-phase": "degraded",
      "x-maintenance-reason": encodeURIComponent(state.reason || ""),
      "x-maintenance-eta": encodeURIComponent(state.estimatedEnd || ""),
    },
  };
}

type RateRule = {
  label: string;
  match: (pathname: string, method: string) => boolean;
  limiter: Ratelimit;
  scope?: string;
  key?: (pathname: string, clientIp: string) => string | null;
  skipLocalhost: boolean;
};

const RATE_LIMIT_RULES: RateRule[] = [
  {
    // IP backstop only: each door has its own budgets.
    label: "mobile: app api",
    match: isMobileApiPath,
    limiter: mobileApiIpLimiter,
    skipLocalhost: true,
  },
  {
    label: "policy: enterprise.sso-domain-check",
    match: (p, m) => m === "GET" && p.startsWith("/api/auth/sso/domain-check"),
    limiter: ssoDomainCheckLimiter,
    scope: "enterprise.sso-domain-check",
    skipLocalhost: true,
  },
  {
    label: "policy: enterprise.org-invite-accept",
    match: (p, m) =>
      m === "POST" && p === "/api/organizations/invitations/accept",
    limiter: inviteAcceptIpLimiter,
    scope: "enterprise.org-invite-accept",
    skipLocalhost: true,
  },
  {
    label: "auth: session/device management",
    match: (p) =>
      p.startsWith("/api/user/sessions") &&
      !p.startsWith("/api/user/sessions/current"),
    limiter: sessionMgmtLimiter,
    skipLocalhost: true,
  },
  {
    // IP backstop only: the session cannot be validated at the edge, so the
    // per-user limit is applied by the join route after authentication.
    label: "stream: meeting join",
    match: (p, m) => m === "POST" && /^\/api\/meetings\/[^/]+\/join$/.test(p),
    limiter: streamJoinLimiter,
    skipLocalhost: true,
  },
  {
    label: "stream: api",
    match: (p) =>
      p.startsWith("/api/stream/") && !p.startsWith("/api/stream/webhooks"),
    limiter: streamApiLimiter,
    skipLocalhost: true,
  },
  {
    label: "public: expert search / explore",
    match: (p) => p.startsWith("/api/user/experts"),
    limiter: searchLimiter,
    skipLocalhost: false,
  },
  {
    label: "public: trial eligibility check",
    match: (p) => p.startsWith("/api/trials/check-eligibility"),
    limiter: eligibilityLimiter,
    skipLocalhost: false,
  },
  {
    label: "public: newsletter signup",
    match: (p, m) => m === "POST" && p === "/api/newsletter",
    limiter: newsletterLimiter,
    skipLocalhost: false,
  },
  {
    label: "public: booking-page availability",
    match: (p) => p.startsWith("/api/scheduling/availability/"),
    limiter: availabilityLimiter,
    skipLocalhost: false,
  },
  {
    label: "public: availability grid (with allocation)",
    match: (p) => p.startsWith("/api/scheduling/availability-with-allocation/"),
    limiter: availabilityGridLimiter,
    skipLocalhost: false,
  },
  {
    label: "enterprise: wallet top-up (per-org)",
    match: (p, m) =>
      m === "POST" &&
      p.startsWith("/api/organizations/") &&
      p.endsWith("/billing-account/wallet/top-ups"),
    limiter: orgWalletTopUpLimiter,
    key: (p) => {
      const orgId = p.split("/")[3];
      return orgId ? `org:${orgId}` : null;
    },
    skipLocalhost: true,
  },
];

async function applyEdgeRateLimits(
  req: NextRequest,
  pathname: string,
  clientIp: string,
): Promise<NextResponse | null> {
  const isLocalhost = isBypassableIp(clientIp);

  for (const rule of RATE_LIMIT_RULES) {
    if (rule.skipLocalhost && isLocalhost) continue;
    if (!rule.match(pathname, req.method)) continue;
    const id = rule.key ? rule.key(pathname, clientIp) : clientIp;
    if (id === null) return null;
    const limited = await applyRateLimit(rule.limiter, id, rule.scope);
    if (!limited || !isMobileApiPath(pathname)) return limited;
    return mobileError({
      status: 429,
      code: "RATE_LIMITED",
      message: "Too many requests. Try again in a moment.",
      retryAfter: limited.headers.get("Retry-After"),
    });
  }
  return null;
}

let isolateRequestCount = 0;

/** Middleware's own time only; the downstream origin or cache fetch is not included. */
function appendServerTiming(
  response: NextResponse,
  startedAt: number,
  maintenanceMs: number,
  coldIsolate: boolean,
): NextResponse {
  const totalMs = performance.now() - startedAt;
  response.headers.append(
    "Server-Timing",
    `mw-maintenance;dur=${maintenanceMs.toFixed(1)}, mw-total;dur=${totalMs.toFixed(1)}, mw-isolate;desc=${coldIsolate ? "cold" : "warm"}`,
  );
  return response;
}

export async function middleware(req: NextRequest): Promise<NextResponse> {
  const startedAt = performance.now();
  const coldIsolate = isolateRequestCount++ === 0;
  const { pathname } = req.nextUrl;
  const clientIp = edgeClientIp(req.headers);
  const forwarded = forwardedHeaders(req, clientIp);

  // Liveness reads no dependency, the maintenance mirror included.
  if (
    pathname === LIVENESS_PATH ||
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/favicon") ||
    HAS_FILE_EXTENSION.test(pathname)
  ) {
    return NextResponse.next({ request: { headers: forwarded } });
  }

  const maintenanceStartedAt = performance.now();
  const maintenanceState = await getMaintenanceState();
  const maintenanceMs = performance.now() - maintenanceStartedAt;
  const maintenance = handleMaintenance(
    req,
    pathname,
    maintenanceState,
    forwarded,
  );
  if (maintenance?.kind === "respond") {
    return appendServerTiming(
      maintenance.response,
      startedAt,
      maintenanceMs,
      coldIsolate,
    );
  }

  const response = await routeRequest(req, pathname, clientIp, forwarded);
  rememberExpertVia(req, pathname, response);
  if (maintenance?.kind === "banner") {
    for (const [key, value] of Object.entries(maintenance.headers)) {
      response.headers.set(key, value);
    }
  }
  return appendServerTiming(response, startedAt, maintenanceMs, coldIsolate);
}

/**
 * What every pass-through forwards: the edge-resolved client IP, never a client-sent stamp or
 * `x-pathname`, and under the app's API the session cookie its bearer token stands for.
 */
function forwardedHeaders(req: NextRequest, clientIp: string): Headers {
  const headers = new Headers(req.headers);
  headers.delete("x-pathname");
  headers.delete(CLIENT_IP_HEADER);
  headers.set(CLIENT_IP_HEADER, clientIp);
  bearerToSessionCookie(headers, req.nextUrl.pathname);
  return headers;
}

export function isExpertShareAttributionPath(pathname: string): boolean {
  return /^\/explore\/(experts|programs\/plans|products)\//.test(pathname);
}

/** An expert's signed share link: keep the token for checkout, which verifies it. */
function rememberExpertVia(
  req: NextRequest,
  pathname: string,
  response: NextResponse,
): void {
  if (!isExpertShareAttributionPath(pathname)) return;
  const via = parseViaToken(req.nextUrl.searchParams.get("via"));
  if (!via) return;
  response.cookies.set(EXPERT_VIA_COOKIE, via, {
    maxAge: ATTRIBUTION_COOKIE_MAX_AGE_S,
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });
}

async function routeRequest(
  req: NextRequest,
  pathname: string,
  clientIp: string,
  forwarded: Headers,
): Promise<NextResponse> {
  const rateLimited = await applyEdgeRateLimits(req, pathname, clientIp);
  if (rateLimited) return rateLimited;

  const next = (extra?: Record<string, string>): NextResponse => {
    for (const [key, value] of Object.entries(extra ?? {})) {
      forwarded.set(key, value);
    }
    return NextResponse.next({ request: { headers: forwarded } });
  };

  if (matchesAnyPrefix(pathname, ROUTE_PATTERNS.PUBLIC_API_PREFIXES)) {
    return next();
  }

  const isAuthenticated = !!getSessionCookie(req);

  if (matchesAnyPrefix(pathname, ROUTE_PATTERNS.AUTHENTICATED_API_PREFIXES)) {
    // `code`/`message` is the coded shape file routes answer with; `error` stays for older clients.
    return isAuthenticated
      ? next()
      : NextResponse.json(
          {
            code: "UNAUTHORIZED",
            message: "Sign in required.",
            error: "Unauthorized",
          },
          { status: 401 },
        );
  }

  if (matchesAnyPrefix(pathname, ROUTE_PATTERNS.PUBLIC_AUTH_PREFIXES)) {
    return next();
  }

  if (matchesAnyPrefix(pathname, ROUTE_PATTERNS.PROTECTED_PREFIXES)) {
    if (!isAuthenticated) {
      const signInUrl = new URL(URLS.SIGNIN, req.url);
      signInUrl.searchParams.set("callbackUrl", pathname + req.nextUrl.search);
      return NextResponse.redirect(signInUrl);
    }
    return next({ "x-pathname": pathname + req.nextUrl.search });
  }

  return next();
}

// Covers all of /api plus every page path, so no IP reader is reachable without
// the stamp; a dotted page path skips middleware and must never read the client IP.
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)",
    "/api/(.*)",
  ],
};

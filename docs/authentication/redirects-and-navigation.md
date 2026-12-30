---
title: Redirects, sign-out and tabs
type: explanation
audience: engineers changing auth pages, redirects or sign-out
status: live
last-reviewed: 2026-12-24
---

# Redirects and navigation

This page answers one question: where the browser goes after sign-in, sign-out and revocation, and how several tabs stay honest. Read it before touching a `redirect`, `router.push`, `router.replace` or `useSession` call in `app/auth/**`, `app/dashboard/**` or `lib/auth-guard.ts`. Each rule prevents a visible flicker or a redirect loop. What a session is and how it is read is in [architecture](./architecture.md).

## 1. Where sign-in leads

Look for which moves keep history (`push`) and which leave it (`replace`).

```mermaid
flowchart LR
  accTitle: Redirects after sign-up and sign-in
  accDescr: Sign-up and an unverified sign-in push to the verify page. An operator goes to the authenticator challenge or setup. A signed-in visitor is replaced to the callback address or to onboarding, and a guard may send them to the invitee gate.
  SU["/auth/signup"] -- "push" --> VE["/auth/verify-email"]
  SI["/auth/signin"] -- "push, unverified" --> VE
  SI -- "push, 2FA challenge" --> TF["/auth/two-factor"]
  SI -- "replace, operator<br/>not enrolled" --> TFS["/auth/two-factor/setup"]
  SI -- "replace, signed in" --> D{"Onboarded?"}
  SU -- "replace, signed in" --> D
  VE -- "replace, verified" --> D
  TF -- "full navigation" --> CB["callbackUrl<br/>or /dashboard"]
  D -- yes --> CB
  D -- no --> ON["/form/onboarding"]
  CB -- "guard: invitee or<br/>org member" --> GATE["/onboarding/gate"]
  GATE --> CB
```

| Signed-in visitor on an auth page       | Goes to                          |
| --------------------------------------- | -------------------------------- |
| Operator without 2FA (sign-in, sign-up) | `/auth/two-factor/setup`         |
| Onboarded                               | `callbackUrl`, else `/dashboard` |
| Not onboarded                           | `/form/onboarding?callbackUrl=…` |
| Forgot-password page                    | `/dashboard`                     |
| Verify page, address not yet proven     | Stays and shows the code form    |

A page guard (`requireOnboarded`) sends an invitee or an active organisation member who has not finished to `/onboarding/gate`, which collects date of birth and consent and returns to `callbackUrl`. Everyone else finishes in the wizard ([onboarding](../onboarding/01-system-reference.md)). The address being verified is handed to the verify page in browser storage, so it never appears in a URL.

`returnTo` is separate from `callbackUrl`. It is the way back for a visitor who picked a session time and has not signed in yet. Sign-in and sign-up pass it to each other (`authHref`) and never redirect to it.

## 2. The rules

### Leaving `/auth/*` is `replace`, stepping within it is `push`

A signed-in visitor is sent on with `router.replace`, and so is a successful code. `push` would leave `/auth/*` in history, so Back from the dashboard would remount the page and bounce forward again. A forward step in the signed-out flow keeps history: sign-up and an unverified sign-in push to the verify page, and a 2FA challenge pushes to `/auth/two-factor`. The challenge itself leaves with a full navigation (`window.location.assign`), which keeps its history entry, so that the server guards read the new cookie. The reset page uses `replace`, so the single-use token leaves history, and the recovery page removes its token with `history.replaceState`.

### Read the session again before leaving sign-in or sign-up

`useSession` can still hold a user whose server session was revoked, because a soft navigation never refetches, and the server guards would send that visitor straight back. `useSignedInRedirect` therefore reads again with `authClient.getSession()`. A dead session is forgotten instead of followed. A failed read (503) keeps the store's view rather than stranding the page. Compute the target during render, never in delayed state: a target that changes between renders fires two navigations.

### Redirect targets go through `safeSameOriginPath()`

`lib/navigation/safe-path.ts` is the only validator for a user-controlled target, including the `callbackUrl` threaded through the verify page and the social `errorCallbackURL`. A prefix test such as `startsWith("/")` is not safe: URL parsing turns backslashes into forward slashes, so `/\attacker.example` passes it and resolves to another site. The validator resolves against a fixed probe origin and rejects anything that leaves it.

### A refused provider callback returns to where it started

`SocialLoginButtons` passes `errorCallbackURL`, the sign-in or sign-up page with its `callbackUrl`. The page renders the `?error=<code>` through `humanizeAuthError` ([errors](./errors.md)); an unknown code gets the generic text.

### Dashboard entry points redirect on the server

`app/dashboard/(index)/page.tsx` works out the home and calls `redirect()` in a server component, as do the expert, learner and back-office entry pages. A client stub paints a skeleton, hydrates and then replaces, which is a three-frame flash, and seconds on a cold start. Give a new route segment a `loading.tsx`, so a slow boot does not show a white screen; skeletons inside a shell draw content only, never a second shell. After changing an auth or dashboard page, sign up, enter the code and press Back from the dashboard: there should be no flash and no bounce.

### Middleware only asks whether a cookie exists

`middleware.ts` never validates a session and never pushes a cookie-holding visitor off `/auth/*`. Edge validation against a stale cookie is the classic redirect loop. Real validation lives in server guards and layouts. A guard sends a session that turns out dead through `/api/auth/clear-stale-session`, keeping the intended page in `callbackUrl`, and never threads an auth address back into itself.

## 3. Sign-out and revocation

All of it lives in `lib/auth/sign-out.ts`. The rule is to leave with `location.replace`, so Back cannot restore a signed-in page.

- `signOutEverywhere` disconnects the Stream sockets, calls sign-out, posts a `BroadcastChannel("auth")` message once the server confirms, or just before leaving when no answer came in time, and replaces the location. It decides where the tab goes: while it runs (`isSigningOut`), `AuthSyncProvider` does not send the tab to sign-in for the session it sees end. It waits at most 3 seconds for the sockets and 5 for the answer, then leaves anyway. A page that Back restores from the browser's cache checks its session again. Deleting an account uses it with `/`.
- A tab that receives it clears local state and replaces to sign-in (protected page) or reloads (public page). It never calls sign-out again.
- A confirmed revocation leaves with `signInHref("session-revoked")`, which carries the current page as `callbackUrl`.
- A password change in Settings that answers `SESSION_EXPIRED` or `SESSION_NOT_FRESH` signs out and keeps the return path, because retrying in place cannot succeed.

## 4. How tabs stay honest

`providers/AuthSyncProvider.tsx` is mounted once at the root. One browser has one cookie, so every tab shares one session. Look at what a tab does with each answer.

```mermaid
sequenceDiagram
  accTitle: Tab revalidation and sign-out in another tab
  accDescr: On focus a tab asks the current-session route. The same user stays, another user reloads, 401 or 403 leaves for sign-in and a failed lookup only refetches. A sign-out in another tab is followed without a second call.
  participant A as Tab A
  participant B as Tab B
  participant P as sessions/current
  B->>P: GET on focus, visibility or page restore
  alt 200, same user
    P-->>B: stay
  else 200, another user
    P-->>B: reload the page
  else 401 or 403
    P-->>B: replace to sign-in with the reason
  else 503 or network error
    P-->>B: refetch only, never sign out
  end
  A->>A: signs out
  A-)B: BroadcastChannel signed-out
  B->>B: replace or reload, no second sign-out
```

- **When.** On `visibilitychange`, window `focus` and `pageshow`, at most every 30 seconds. A back-forward cache restore skips the throttle, because the page may be a signed-out user's history.
- **The route.** `GET /api/user/sessions/current` answers `{ active: true, userId }`. It uses `requireApiSession`, so an operator who has not enrolled 2FA is not read as signed out, and it is exempt from the edge limiter.
- **User switch.** The first user a page load resolves is its identity. Another id, from the session store or the route, hard-reloads the tab, so no stale page or cache acts as the new account.
- **Cold load.** If the browser remembers being signed in but there is no session, a public page forgets it quietly. A protected page asks the server first. The protected prefixes are shared with `middleware.ts` (`lib/navigation/protected-routes.ts`).
- **Public cached pages** call no authenticated API until `useSession` reports a user. `ProfileReviewComposer` on the expert profile is the model: a signed-out visitor makes no request.

A visible, untouched tab on a revoked device keeps its last picture until the next request, focus or page restore. Pushing revocation to tabs (a signal or a polling tick) was rejected: it costs traffic all the time to beat "next request or next focus" by seconds.

### The identity header on writes

A tab rendered for one user can still post after another tab signed in as someone else. `fetchWithIdentity` sends `X-Expected-User` with the id this page load belongs to. The server answers 409 `IDENTITY_CHANGED` if the session is someone else, and the tab reloads. An absent header passes.

The server checks it on `requireApiAuth({ expectUser: true })`, `requireOrgAccess(orgId, { expectUser: true })`, every `withOpsAction` door and the sensitive BetterAuth endpoints. Examples of where it is wired:

| Group                | Writes                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| Money                | Checkout, instant payouts                                                                                  |
| Bookings             | Appointment cancel, reschedule, retime, session moves and extra sessions, class session routes, open hours |
| Support              | Cases, appeals, evidence and attachments                                                                   |
| Accounts and content | User writes, reauthenticate, organisation members and invitations, blog submissions                        |
| Back office          | Every `withOpsAction` door                                                                                 |

**Example.** Priya Anderson has the checkout open in one tab and signs in as another account in a second. She presses Pay in the first tab. The request names Priya, the cookie belongs to the other account, the server answers 409 and the tab reloads. Nothing is charged.

## Where in code

- `providers/AuthSyncProvider.tsx`, `lib/auth/sign-out.ts`, `lib/auth/identity-header.ts`, `lib/auth-guard.ts`.
- `app/auth/useSignedInRedirect.ts`, `app/auth/signin/SignInForm.tsx`, `app/auth/signup/SignUpForm.tsx`, `app/auth/verify-email/page.tsx`.
- `lib/navigation/safe-path.ts`, `auth-return.ts`, `protected-routes.ts`, `app/api/user/sessions/current/route.ts`, `app/api/auth/clear-stale-session/route.ts`.

## Deprecated & Superseded Approaches

- **Force-fresh client reads** (`disableCookieCache`) guarded by a ref keyed on the target: the cookie cache is off, delete any copy.
- **`window.location.href` sign-out** and every tab posting `/sign-out` again: it left the signed-in page in history.
- **Forced sign-in redirect on public pages** for a remembered but expired session: the flag is now forgotten quietly.
- **A signed-out visitor probing an authenticated API** to learn it is signed out: gate the query on the client session.

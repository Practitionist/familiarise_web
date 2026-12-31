---
title: Clients and tokens
type: explanation
audience: engineers who change how the browser connects to Stream, mints tokens or handles a failed connection
status: live
last-reviewed: 2026-12-31
---

# Clients and tokens

How the browser connects to Stream, how it proves who it is, and what happens when it cannot. The server side of a Stream failure is at the end.

## The two clients

The browser holds one chat client and one video client. Both live at module level in `lib/stream/disconnect.ts`, which imports no Stream library, so a sign-out button can close them without loading the SDKs.

The provider is split in two so that the SDKs stay out of every page's first load and the page is never remounted when a connection settles:

- `providers/StreamProvider.tsx` renders the page at once and loads the connector only in the browser.
- `providers/StreamProviderImpl.tsx` renders nothing. It connects and publishes the result to a small store (`lib/stream/connection-store.ts`) that pages read with `useStreamConnection`.

The SDK's React contexts are mounted only by the screens that use them (`StreamChatScope`, `StreamVideoScope`). Wrapping the whole dashboard in the SDKs, as before, changed the element type above the page when a socket settled, which remounted everything and tore down a join that was in progress.

### Chat connects only when a chat opens

Stream bills chat by the people who connect in a month, so opening a dashboard must not connect it. `ChatSurface` asks for chat when it mounts (`requestStreamChat`), and only then does the connector open the chat socket. That covers the expert, learner and organisation Messages pages and the chat sheet on an appointment. A new chat screen gets the same by using `ChatSurface`.

- The request stays on until sign-out (`resetStreamConnection`), so moving between pages does not drop chat.
- Nothing above the page changes shape when chat joins, and a live video client is adopted, not reconnected.
- Video connects where `enableVideo` is on: the personal dashboards, the meeting pages, and an organisation's appointments.
- The sidebar's unread dot needs no connection ([messages](../10-chat/04-messages.md#the-unread-dot)).

## Tokens

A token is minted only on the server, by the actions `chatTokenProvider` and `tokenProvider` (`actions/stream/chat/stream.action.ts`). Before either mints, the caller must be signed in, asking for their own id, not banned, not erased, and hold `STREAM_DATA_PROCESSING` consent. No role is exempt, because Stream's server credentials skip every permission check, so this binding is what stops one person acting as another.

| Case                         | The action                                                  |
| ---------------------------- | ----------------------------------------------------------- |
| no session                   | returns a refusal (`401 UNAUTHENTICATED`), not an exception |
| no consent                   | returns a refusal (`403 CONSENT_REQUIRED`)                  |
| banned, erased, another user | throws                                                      |

A refusal is returned rather than thrown because an exception from a server action is captured by Sentry.

A token lives one hour and always carries an issued-at time, set 60 seconds back for clock skew. The issued-at matters: once a user's tokens are revoked, Stream treats a token with no issued-at as invalid forever, so a short suspension would have locked the person out permanently. Video tokens are tied to the user, not to one call: one video client is shared by the tab, and the server grants entry per call at [join](../20-video/02-joining-and-access.md). There are no guest tokens and no per-call tokens.

The browser reuses a token for at most 45 minutes: it caches it for 50 (`STREAM_TOKEN_CACHE_MS`) and does not use it in the last five. It is keyed to the user so one person's token never serves another, and kept in memory only. When an SDK asks its provider a second time, the token it holds was refused (expired or revoked), so the cache is skipped and a new one minted.

### The first token arrives with the page

The dashboard and meeting layouts mint the first tokens (chat's too, though most visits never use it) while rendering (`lib/stream/initial-tokens.ts`), so the first connection does not wait for a second request. The browser stores them once, only if they belong to the signed-in user and the cache window has not passed. This gives identity only; every later token comes from the action, which checks the live session. If the mint fails, the browser asks the action as usual.

## Connecting

The connector waits for the profile (id, name, avatar, role), then connects when the browser is idle. The chat path writes the person at Stream first and stops when that write returns `refused: "consent"`; any other write failure is logged and the connect continues.

```mermaid
sequenceDiagram
  accTitle: From page load to a connected client and a refused token
  accDescr: The page arrives with a token, the browser connects, and when Stream later refuses the token the SDK asks for a new one, which the server gives only if the person may still have it.
  participant P as Page
  participant B as Connector
  participant A as Token action
  participant S as Stream
  P->>B: page and first token
  B->>B: profile loaded, idle
  B->>A: ask if no usable token
  B->>S: connectUser with a token provider
  S-->>B: connected
  S--xB: token expired or revoked
  B->>A: mint again
  alt still allowed
    A-->>B: new token
  else banned, erased or no consent
    A-->>B: refusal
    B->>B: show it, no retry
  end
```

A rendering error inside the chat or the room is caught by `StreamErrorBoundary`, which offers a retry up to three times.

Chat and video connect side by side, and one failing does not discard the other. Overlapping calls for one person share one attempt, only the newest run commits, and a live client is never replaced by nothing. A video client is built without a user, so that its connect can be awaited and a failed one disconnected. A change of signed-in user disconnects the old clients first.

## When a connect fails

`classifyConnectFailure` (`lib/stream/connect-failure.ts`) reads Stream's error code, from the error or from the JSON inside its message. The codes it treats as final are a copy of the SDK's own table, which the SDK does not export; `__tests__/stream/connect-failure.test.ts` fails if the two drift.

```mermaid
flowchart TB
  accTitle: From a failed connect to a screen
  accDescr: A consent refusal offers to grant consent, a disabled account offers support, other final errors offer a reload, a sign-in refusal asks to sign in again, and anything else retries then offers a retry button.
  F["Connect failed"]
  C{"Consent<br/>refused?"}
  S{"Signed out?"}
  D{"Code 16?"}
  N{"Code marked<br/>final?"}
  G["Grant consent<br/>and connect"]
  L["Please sign in<br/>again"]
  A["Messaging is off:<br/>contact support"]
  R["Reload"]
  T["Retry with backoff,<br/>then a Retry button"]
  F --> C
  C -->|"yes"| G
  C -->|"no"| S
  S -->|"yes"| L
  S -->|"no"| D
  D -->|"yes"| A
  D -->|"no"| N
  N -->|"yes"| R
  N -->|"no"| T
```

| Kind               | When                                                                   | Retried       | Reported to Sentry                       |
| ------------------ | ---------------------------------------------------------------------- | ------------- | ---------------------------------------- |
| `consent`          | the upsert or token refused for consent                                | no            | no                                       |
| `account-disabled` | code 16: deactivated, deleted or never created                         | no            | once, as a warning                       |
| `not-retryable`    | a signed-out refusal, or a code Stream marks final (bad token, region) | no            | once, as an error; not a sign-in refusal |
| `retryable`        | a network failure, a timeout, a rate limit, or no code                 | five attempts | once, when all five fail                 |

Retries back off `min(1 s × 2ⁿ, 30 s)` with jitter. The connector reports with a fixed fingerprint, so a disabled account is one Sentry issue. The profile fetch that gates the connect has its own budget of four attempts (capped at 8 seconds) and shows "Couldn't load your profile" with **Retry**. A signed-out tab stops retrying and mints nothing.

## Dropped connections and sign-out

A dropped chat socket is a grace window. The page keeps the chat layout for 15 seconds with a "Reconnecting…" banner, and after 8 seconds offline the connector starts its own reconnect, so a Wi-Fi blip keeps the draft, the scroll position and the open channel. A retryable failure on a client that had already connected is not shown until the retries are spent. When the SDK recovers by itself, a retryable failure is cleared; an account or consent failure is not, because a socket event cannot fix it.

A longer outage unmounts the layout, so the unsent text of each channel is also kept in `sessionStorage` under `chat-draft:<userId>:<cid>`.

Sign-out (`disconnectStreamClients`) disconnects both clients, clears caches and the store, and removes every `chat-draft:` key so the next person on the tab never sees them. A failed disconnect still clears the references, unless a newer connection has already replaced them. Unmounting a page does not disconnect: the clients are reused across pages and remounts, and only timers are cancelled.

## Server calls and Stream outages

Server calls to Stream go through `withStreamCircuitBreaker` (`lib/stream-client.ts`), Stream's own breaker and separate from Redis's, so a video outage does not stop checkout or bookings. It is held in memory in each server instance. After at least 20 requests, five failures in a row open it for 30 seconds, and three successes close it. A channel or call that does not exist (`404`, code 16), a rate limit (`429`) and a billing refusal (code 99) do not count. An open breaker fails fast (`StreamUnavailableError`), which routes answer as `503`. A billing refusal is reported under its own reason, because it needs a person. Sweeps and loops hand it a run reporter, so one run reports once.

The chat client times out after 30 seconds and the video client after 15, under the host's function limit. `/api/health` shows Stream's status with a 2 second probe of its own.

## Where in code

- `providers/StreamProvider.tsx`, `StreamProviderImpl.tsx`, `components/stream/`
- `lib/stream/disconnect.ts`, `connect-failure.ts`, `connection-store.ts`, `initial-tokens.ts`, `seed-token-cache.ts`, `token-ttl.ts`, `backoff.ts`, `health.ts`
- `actions/stream/chat/stream.action.ts`, `lib/stream-client.ts`, `hooks/useUserData.ts`, `components/chat/ChatSurface.tsx`, `ChatUnavailable.tsx`

## Deprecated & Superseded Approaches

- Connecting chat on every expert and learner dashboard page, switched by an `enableChat` prop.
- Two separate state hooks for the two clients, and SDK providers wrapping the whole dashboard.
- Loading the Stream SDKs in the root bundle.
- Disconnecting sockets when a page unmounts.
- Tokens without an issued-at, and staff minting tokens for other people.

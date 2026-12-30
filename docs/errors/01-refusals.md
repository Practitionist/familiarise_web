---
title: Refusals, typed answers that are not faults
type: explanation
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-24
---

# Refusals: typed answers that are not faults

This page answers one question: how does an expected "no" reach a person without being counted as a fault?

A refusal is an outcome the code anticipated and answers on purpose: there is no session, the caller does not own the calendar, a reschedule window has closed. A plain thrown `Error` for these has one audience. On the server it was captured by Next's `onRequestError` hook or a route's catch-all as an error; in the browser its text, ids and all, went into a toast and was captured again.

## The rail

`Refusal` (`lib/errors/refusal.ts`) is an `Error` with two messages for two readers. Look for which door the throw leaves by and whether Sentry hears of it.

```mermaid
flowchart TD
  accTitle: How a refusal travels
  accDescr: A route answers a refusal with its status and code, a server action returns it as a value, the browser turns either into a sentence, and Sentry only hears of a refusal that chose a 5xx on the apiError path.
  T["Code refuses with a Refusal"] --> W{"Answered by"}
  W -->|route| R["apiError or refusalJson"]
  W -->|server action| A["ActionResult, ok false"]
  R --> S{"apiError and<br/>status 500 or above?"}
  S -->|yes| I["Info event, expected"]
  S -->|no| N["No Sentry event"]
  A --> N
  R --> U["userMessageFrom in the browser"]
  A --> U
```

| Field         | What it holds                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------- |
| `userMessage` | The sentence a toast shows, with no identifiers                                                         |
| `devMessage`  | The `Error`'s message, for logs. May name ids. Defaults to `userMessage`                                |
| `code`        | Stable and machine-readable; a client branches on it                                                    |
| `httpStatus`  | 401 not signed in, 403 forbidden, 404 not found, 409 conflict or state (the default), 422 invalid input |
| `context`     | Optional ids for the log line                                                                           |

```ts
throw new Refusal({
  code: "NOT_OWNER",
  httpStatus: 403,
  userMessage: "Only this expert can see their appointment details.",
  devMessage: "Forbidden: appointment details require expert ownership",
  context: { expertId, userId },
});
```

`isRefusal(error)` is the type guard. `RefusalShape`, `{ code, message }`, is what travels to the browser, where `message` is the user's sentence and nothing else.

## Routes

| Helper        | Used for                                   | What it does                                                                                                                                                                                                                                                          |
| ------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiError`    | A route that also handles faults           | Logs one `console.warn` line with the code and developer message and answers `{ error, errorType, code }` with the refusal's status (with `Retry-After` on a 503). Only a status of 500 or above is recorded, through `reportSentryError` as an expected `info` event |
| `refusalJson` | A route that wants only the refusal answer | Returns `{ error, code }` for a refusal and `null` for anything else. It records nothing                                                                                                                                                                              |

Both also turn a malformed id that a `uuid` column rejected into a 400 `INVALID_ID`. A route that throws a coded `Error` instead of a `Refusal` still works when its code is registered in `BUSINESS_ERROR_CODES`, or when the route answers it itself. For an `Error` with no registered code, `classifyError()` compares the message with a fixed list of business wordings (`BUSINESS_ERROR_PATTERNS`), which answer 400, 409 or 422 as an expected refusal. Anything else is a fault: 500, captured, with a general sentence in the body. New code throws a `Refusal`.

## Server actions

An action cannot throw a refusal, because anything a `"use server"` function throws is captured by `onRequestError` before the caller sees it. It returns a value instead: an `ActionResult<T>` is `{ ok: true, data }` or `{ ok: false, refusal }`, built with `okResult()` and `refusalResult()`. The Stream token actions use it, so an expired cookie comes back as code `UNAUTHENTICATED` and the provider stops connecting, shows the sentence and neither retries nor reports. `addMemberToChannel()` returns `{ success: false, refusal }` for a channel whose members come from bookings.

## The browser

`lib/errors/client-refusal.ts` reads the three shapes a refusal arrives in: an `ApiResponseError`, a `Refusal` thrown locally, and an `ActionResult` with `ok: false`.

- `userMessageFrom(error, fallback?)` returns the sentence to show. Anything unknown gets the generic fallback, never its raw text.
- `isExpectedRefusal(error)` is true for those shapes, an `ApiResponseError` only when its status is 4xx. A converted page captures to Sentry only when it is false.
- `refusalFromShape(shape)` rebuilds a `Refusal` so client code can throw and match on it.

### Titles and words

A toast has a title naming the problem and a body saying what to do. The body is usually the server's sentence, because only the server knows the deadline or the count. The client picks the title from the `code`, in `TYPED_CODE_TOAST_MAP` (`lib/errors/mapping/payment-error-toast-map.ts`), read through `codedRefusalToast(code, serverSentence, fallbackTitle)`; a code the table does not list keeps the caller's title, which names the action that failed. Checkout's coarse error types keep theirs in `ERROR_TOAST_MAP`, read through `getErrorToast()`. Titles are sentence case with no trailing "!", and `__tests__/errors/refusal-titles.test.ts` refuses a toast titled "Error" or "Not done". The code and status never change when the words do, so a copy change is safe for every caller.

**Example.** On a paid booking a learner may move a session twice and so may an expert (on a trial, once each). When an expert tries a third move of one session, the reschedule route answers 409 `EXPERT_RESCHEDULE_CAP`. The toast is titled "No moves left for this session", and the body says what is left: cancel, or for a plan session release it back to the learner. A class make-up refused with `MAKEUP_WINDOW_LAPSED` says which condition failed, and for the deadline names the date in the viewer's zone, 14 days after the cancellation (`makeUpWindowRefusal()` in `lib/booking/class-sessions.ts`).

## Deliberately not on the rail

Money refusals keep their own classes (`RefundError`, `RefundGatewayError`, `RefundValidationError`). They are modelled outcomes that still need a person, so the cancel route and a moderation job that record one for follow-up report it as expected at `warning` and write an error row in `SystemEvent`. A real failure is still a failure: a 504 from a notification trigger, a network error at checkout and a 5xx from any route are captured.

## Where in code

- `lib/errors/refusal.ts`, `api-error.ts`, `refusal-json.ts`, `action-result.ts`, `client-refusal.ts`, `invalid-id.ts`.
- `lib/errors/classification/payment-error-classification.ts`: `BUSINESS_ERROR_CODES`, `classifyError()`.
- Tests: `__tests__/errors/refusal-rails.test.ts`, `__tests__/errors/refusal-titles.test.ts`.

## Deprecated & Superseded Approaches

- Toasts titled "Error" or "Not done", so the problem was only in the body. Each now names what failed.
- Title Case checkout titles became sentence case.

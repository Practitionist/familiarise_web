/**
 * @vitest-environment node
 */

/**
 * #1134 — the operator script that widens the Stream webhook subscription.
 *
 * It exists because the live app was subscribed to six of the ten event types
 * the code handles, so attendance and chat moderation shipped dead even after
 * the missing webhook secret was fixed. It is run by hand against a shared
 * production Stream app that has no rehearsal environment, which is the reason
 * these cases are pinned rather than trusted.
 *
 * The bug these guard: `updateAppSettings({ event_hooks })` REPLACES the whole
 * array. Submitting `[theOneHookIWant]` therefore deletes every other hook on
 * the app — a second webhook another integration owns, or an SQS or Pusher hook,
 * neither of which even appears in the `hook_type === "webhook"` filter. Doing
 * it inside the per-hook loop compounded it: each write was built from data read
 * before the previous write, so with two hooks to widen only the last survived.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockGetAppSettings = vi.hoisted(() => vi.fn());
const mockUpdateAppSettings = vi.hoisted(() => vi.fn());
const mockIsStreamConfigured = vi.hoisted(() => vi.fn(() => true));

vi.mock("../../lib/stream-client", () => ({
  // Wrapped rather than passed directly: the factory body runs while the
  // module under test is being imported, which is before this file's `const`
  // declarations have initialised. An arrow defers the reference.
  isStreamConfigured: vi.fn(() => mockIsStreamConfigured()),
  getStreamChatClient: vi.fn(function () {
    return {
      getAppSettings: mockGetAppSettings,
      updateAppSettings: mockUpdateAppSettings,
    };
  }),
}));

import {
  DRIFT_EXIT_CODE,
  ensureWebhookSubscription,
} from "../../scripts/stream/ensure-webhook-subscription";
import { HANDLED_EVENT_TYPES } from "../../lib/stream/webhook-events";

/** The live hook, subscribed to six of the ten handled types. */
const liveWebhook = {
  id: "hook_live",
  hook_type: "webhook",
  enabled: true,
  webhook_url: "https://familiarisenow.com/api/stream/webhooks",
  event_types: [
    "call.recording_started",
    "call.recording_stopped",
    "call.recording_ready",
    "call.recording_failed",
    "call.session_ended",
    "call.ended",
  ],
};

/** A hook this codebase does not own and must never destroy. */
const foreignSqsHook = {
  id: "hook_sqs",
  hook_type: "sqs",
  enabled: true,
  event_types: ["message.new"],
};

function appWith(hooks: unknown[]) {
  return { app: { event_hooks: hooks } };
}

/** The event_hooks array actually submitted to Stream. */
function submitted(): {
  id: string;
  event_types?: string[];
  webhook_url?: string;
  product?: string;
}[] {
  const call = mockUpdateAppSettings.mock.calls.at(-1);
  if (!call) throw new Error("updateAppSettings was never called");
  return call[0].event_hooks;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUpdateAppSettings.mockResolvedValue({});
});

describe("ensure-webhook-subscription", () => {
  it("is a dry run by default and writes nothing", async () => {
    mockGetAppSettings.mockResolvedValue(appWith([liveWebhook]));

    const code = await ensureWebhookSubscription("dry-run");

    expect(code).toBe(0);
    expect(mockUpdateAppSettings).not.toHaveBeenCalled();
  });

  it("widens the hook to cover every handled event type", async () => {
    mockGetAppSettings.mockResolvedValue(appWith([liveWebhook]));

    await ensureWebhookSubscription("apply");

    const hook = submitted().find((h) => h.id === "hook_live");
    for (const t of HANDLED_EVENT_TYPES) {
      expect(hook?.event_types).toContain(t);
    }
  });

  describe("hook creation guard", () => {
    const original = process.env.NEXT_PUBLIC_APP_URL;
    const videoOnly = { ...liveWebhook, product: "video" };
    afterEach(() => {
      if (original === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = original;
    });

    it.each([
      ["a loopback origin", "http://localhost:3000"],
      ["a preview origin", "https://deploy-preview-1--familiarise.netlify.app"],
    ])("never creates the chat hook at %s", async (_label, origin) => {
      process.env.NEXT_PUBLIC_APP_URL = origin;
      mockGetAppSettings.mockResolvedValue(appWith([videoOnly]));

      const code = await ensureWebhookSubscription("apply");

      expect(code).toBe(DRIFT_EXIT_CODE);
      const urls = submitted().map((h) => h.webhook_url);
      expect(urls).toEqual([liveWebhook.webhook_url]);
    });

    it("creates the chat hook at the URL the live hook already delivers to", async () => {
      process.env.NEXT_PUBLIC_APP_URL = "https://familiarisenow.com";
      mockGetAppSettings.mockResolvedValue(appWith([videoOnly]));

      const code = await ensureWebhookSubscription("apply");

      expect(code).toBe(0);
      const chat = submitted().find((h) => h.product === "chat");
      expect(chat?.webhook_url).toBe(liveWebhook.webhook_url);
    });
  });

  describe("URL rewrite guard", () => {
    const original = process.env.NEXT_PUBLIC_APP_URL;
    afterEach(() => {
      if (original === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = original;
    });

    it("keeps the hook URL on --apply when the local origin differs", async () => {
      process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
      mockGetAppSettings.mockResolvedValue(appWith([liveWebhook]));

      await ensureWebhookSubscription("apply");

      const hook = submitted().find((h) => h.id === "hook_live");
      expect(hook?.webhook_url).toBe(liveWebhook.webhook_url);
    });

    it("rewrites the URL only when the rewrite flag is passed", async () => {
      process.env.NEXT_PUBLIC_APP_URL = "https://example.test";
      mockGetAppSettings.mockResolvedValue(appWith([liveWebhook]));

      await ensureWebhookSubscription("apply", true);

      const hook = submitted().find((h) => h.id === "hook_live");
      expect(hook?.webhook_url).toBe(
        "https://example.test/api/stream/webhooks",
      );
    });
  });

  it("PRESERVES a hook it does not own", async () => {
    // The one that mattered. `hook_sqs` is filtered out of the webhook loop
    // entirely, so a payload built from that loop would not mention it — and
    // updateAppSettings replaces the array, so it would be deleted.
    mockGetAppSettings.mockResolvedValue(
      appWith([liveWebhook, foreignSqsHook]),
    );

    await ensureWebhookSubscription("apply");

    const ids = submitted().map((h) => h.id);
    expect(ids).toContain("hook_sqs");
    expect(ids).toContain("hook_live");
    expect(submitted()).toHaveLength(2);
  });

  it("leaves the untouched hook's own event_types alone", async () => {
    mockGetAppSettings.mockResolvedValue(
      appWith([liveWebhook, foreignSqsHook]),
    );

    await ensureWebhookSubscription("apply");

    const sqs = submitted().find((h) => h.id === "hook_sqs");
    expect(sqs?.event_types).toEqual(["message.new"]);
  });

  it("widens two webhooks in a SINGLE write, so neither clobbers the other", async () => {
    const second = { ...liveWebhook, id: "hook_second" };
    mockGetAppSettings.mockResolvedValue(appWith([liveWebhook, second]));

    await ensureWebhookSubscription("apply");

    // One write. Per-hook writes meant the second payload was built from a read
    // taken before the first landed, so only the last hook's widening survived.
    expect(mockUpdateAppSettings).toHaveBeenCalledTimes(1);
    for (const id of ["hook_live", "hook_second"]) {
      const h = submitted().find((x) => x.id === id);
      expect(h?.event_types).toContain("call.recording_ready");
    }
  });

  it("replaces a wildcard subscription with the explicit handled events", async () => {
    mockGetAppSettings.mockResolvedValue(
      appWith([{ ...liveWebhook, event_types: ["*"] }]),
    );

    const code = await ensureWebhookSubscription("apply");

    expect(code).toBe(0);
    expect(mockUpdateAppSettings).toHaveBeenCalledWith({
      event_hooks: [
        expect.objectContaining({
          id: "hook_live",
          event_types: [...HANDLED_EVENT_TYPES].sort(),
        }),
      ],
    });
  });

  it("refuses when the app has no webhook hook at all", async () => {
    mockGetAppSettings.mockResolvedValue(appWith([foreignSqsHook]));

    const code = await ensureWebhookSubscription("apply");

    expect(code).toBe(1);
    expect(mockUpdateAppSettings).not.toHaveBeenCalled();
  });
});

describe("ensure-webhook-subscription — check mode exit codes", () => {
  it("fails when the live hook is missing a handled event type", async () => {
    mockGetAppSettings.mockResolvedValue(appWith([liveWebhook]));

    const code = await ensureWebhookSubscription("check");

    expect(code).toBe(DRIFT_EXIT_CODE);
    expect(mockUpdateAppSettings).not.toHaveBeenCalled();
  });

  it("passes when the live hook matches the exact handled events and flags extra events as drift", async () => {
    mockGetAppSettings.mockResolvedValue(
      appWith([
        {
          ...liveWebhook,
          event_types: [...HANDLED_EVENT_TYPES, "call.session_started"],
        },
      ]),
    );

    expect(await ensureWebhookSubscription("check")).toBe(DRIFT_EXIT_CODE);

    mockGetAppSettings.mockResolvedValue(
      appWith([{ ...liveWebhook, event_types: [...HANDLED_EVENT_TYPES] }]),
    );

    expect(await ensureWebhookSubscription("check")).toBe(0);
  });

  it("fails when an event has no hook that may carry it — in EVERY mode", async () => {
    // Every handled event is `video`-scoped since #1270, so a `chat`-only hook
    // can carry none of them. `--apply` cannot fix this either: the remedy is a
    // new hook, which decides a public URL and belongs to a human. Reporting
    // success here is how a whole feature stays dead with the script saying it
    // is fine.
    const chatOnly = { ...liveWebhook, product: "chat" };
    mockGetAppSettings.mockResolvedValue(appWith([chatOnly]));
    expect(await ensureWebhookSubscription("check")).toBe(DRIFT_EXIT_CODE);

    mockGetAppSettings.mockResolvedValue(appWith([chatOnly]));
    expect(await ensureWebhookSubscription("apply")).toBe(DRIFT_EXIT_CODE);
  });

  it("still exits 1, not the drift code, when Stream is unconfigured", async () => {
    // The two must stay distinguishable: a missing runner secret and a
    // narrowed hook in the dashboard need completely different responses.
    mockIsStreamConfigured.mockReturnValueOnce(false);

    expect(await ensureWebhookSubscription("check")).toBe(1);
  });

  it("leaves the bare dry run green so a human can look without a red exit", async () => {
    mockGetAppSettings.mockResolvedValue(appWith([liveWebhook]));

    expect(await ensureWebhookSubscription("dry-run")).toBe(0);
  });
});

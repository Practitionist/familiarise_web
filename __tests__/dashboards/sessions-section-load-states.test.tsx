/**
 * @vitest-environment jsdom
 */

/**
 * SessionsSection load states (#1856).
 *
 * A 401 means THIS session is gone (revoked elsewhere, expired) —
 * offering Retry on a dead cookie can never succeed, so the section
 * says so and points at sign-in. Anything else (500/503/429/network)
 * is transient and keeps the Retry button. A refresh failure with a
 * loaded list keeps the stale rows (flagged by toast) instead of
 * blanking the section.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Single stable toast fn: useToast() must return a referentially stable
// `toast` or SessionsSection's `load` callback (dep: [toast]) is recreated
// every render and the mount effect refetches forever.
vi.mock("../../hooks/use-toast", () => {
  const toast = vi.fn();
  return {
    __esModule: true,
    useToast: () => ({ toast }),
  };
});

vi.mock("../../lib/auth-client", () => ({
  __esModule: true,
  authClient: {
    changePassword: vi.fn(),
    listAccounts: vi.fn(),
    unlinkAccount: vi.fn(),
  },
  useSession: () => ({ data: null }),
}));

vi.mock("../../lib/auth/sign-out", () => ({
  __esModule: true,
  signOutEverywhere: vi.fn(),
  signInHref: () => "/auth/signin?callbackUrl=%2Fdashboard%2Faccount",
}));

vi.mock("../../components/auth/auth-icons", () => ({
  __esModule: true,
  PROVIDER_ICONS: {},
}));

vi.mock("../../components/dashboard/Section", () => ({
  __esModule: true,
  Section: ({
    title,
    children,
  }: {
    title: string;
    children: React.ReactNode;
  }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock("../../components/dashboard/ConfirmDialog", () => {
  return {
    __esModule: true,
    // Test double: renders the trigger plus a confirm button carrying
    // the real confirmLabel, and surfaces a rejected onConfirm inline
    // the way the real dialog does.
    ConfirmDialog: ({
      trigger,
      title,
      onConfirm,
      confirmLabel,
    }: {
      trigger?: React.ReactNode;
      title?: React.ReactNode;
      onConfirm: (ctx: unknown) => unknown;
      confirmLabel?: string;
    }) => {
      const [error, setError] = useState<string | null>(null);
      return (
        <div>
          {trigger}
          <h3>{title}</h3>
          <button
            onClick={() => {
              setError(null);
              Promise.resolve()
                .then(() => onConfirm({}))
                .catch((e: Error) => setError(e.message));
            }}
          >
            {confirmLabel ?? "confirm"}
          </button>
          {error && <p role="alert">{error}</p>}
        </div>
      );
    },
  };
});

vi.mock("../../components/dashboard/StatusBadge", () => ({
  __esModule: true,
  StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
}));

vi.mock("../../components/dashboard/SettingsLayout", () => ({
  __esModule: true,
  FieldError: () => null,
  SettingsSaveBar: () => null,
  invalidProps: () => ({}),
}));

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as Sentry from "@sentry/nextjs";
import {
  PasswordSection,
  SessionsSection,
} from "../../components/dashboard/account/SignInSecuritySection";

const captureException = Sentry.captureException as Mock;

// The stable toast fn from the mock (no hook call — rules-of-hooks).
const { toast } = await vi.hoisted(async () =>
  (
    (await import("../../hooks/use-toast")) as unknown as {
      useToast: () => { toast: Mock };
    }
  ).useToast(),
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const realFetch = global.fetch;

const session = (id: string, isCurrent: boolean) => ({
  id,
  label: `Device ${id}`,
  ipAddress: "1.2.3.4",
  createdAt: "2026-09-28T08:00:00.000Z",
  lastSeenAt: "2026-09-28T08:05:00.000Z",
  expiresAt: "2026-10-28T08:00:00.000Z",
  isCurrent,
});

const okList = (rows: unknown[]) =>
  Promise.resolve({
    ok: true,
    status: 200,
    json: async () => ({
      sessions: rows,
      total: rows.length,
      nextCursor: null,
    }),
  });

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("SessionsSection load states (#1856)", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    global.fetch = vi.fn();
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    global.fetch = realFetch;
  });

  async function mount(): Promise<void> {
    await act(async () => {
      root = createRoot(container);
      root.render(<SessionsSection />);
    });
    await flush();
  }

  function text(): string {
    return container.textContent ?? "";
  }

  /** The dialog double renders its confirm button after the trigger. */
  function lastButton(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll("button"))
      .filter((b) => b.textContent === label)
      .at(-1);
  }

  it("a 401 says the session ended and offers sign-in, never Retry", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    });

    await mount();

    expect(text()).toContain("Your session ended");
    expect(text()).toContain("Sign in again");
    expect(text()).not.toContain("Retry");
    expect(text()).not.toContain("Device s1");
  });

  it("a 500 reports once to Sentry; Retry clicks do not re-report", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({}),
    });

    await mount();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { subsystem: "auth", op: "sessions-list" },
        extra: expect.objectContaining({ status: 500 }),
      }),
    );

    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    );
    await act(async () => {
      retry?.click();
    });
    await flush();

    // One event per mount: a broken backend must not turn every Retry
    // click into a Sentry event.
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("a 401 never reports — a dead session is an expected flow", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    });

    await mount();

    expect(text()).toContain("Sign in again");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("a 429 never reports — the limiter working is not a defect", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({}),
    });

    await mount();

    expect(text()).toContain("We couldn't load your sessions.");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("a 500 offers Retry, and Retry loads the list", async () => {
    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({}),
    });

    await mount();

    expect(text()).toContain("We couldn't load your sessions.");
    expect(text()).toContain("Retry");

    (global.fetch as Mock).mockResolvedValue(okList([session("s1", true)]));
    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.click();
    });
    await flush();

    expect(text()).toContain("Device s1");
    expect(text()).toContain("This device");
  });

  it("lists rows with per-row Sign out only on the non-current device", async () => {
    (global.fetch as Mock).mockResolvedValue(
      okList([session("s-new", false), session("s-cur", true)]),
    );

    await mount();

    expect(text()).toContain("Device s-new");
    expect(text()).toContain("Device s-cur");
    const signOuts = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Sign out",
    );
    expect(signOuts).toHaveLength(1);
  });

  it("per-row revoke on a dead session signs out instead of erroring", async () => {
    (global.fetch as Mock)
      .mockResolvedValueOnce(
        okList([session("s-old", false), session("s-cur", true)]),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({}),
      });

    await mount();

    const rowSignOut = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Sign out",
    );
    expect(rowSignOut).toBeDefined();
    await act(async () => {
      rowSignOut?.click();
    });
    await flush();
    const confirm = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Sign out device",
    );
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm?.click();
    });
    await flush();

    const { signOutEverywhere } =
      (await import("../../lib/auth/sign-out")) as unknown as {
        signOutEverywhere: Mock;
      };
    expect(signOutEverywhere).toHaveBeenCalledWith(
      "/auth/signin?callbackUrl=%2Fdashboard%2Faccount",
    );
  });

  it("per-row revoke on 429 shows the rate-limit message inline", async () => {
    (global.fetch as Mock)
      .mockResolvedValueOnce(
        okList([session("s-old", false), session("s-cur", true)]),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: async () => ({}),
      });

    await mount();

    const rowSignOut = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Sign out",
    );
    await act(async () => {
      rowSignOut?.click();
    });
    await flush();
    const confirm = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Sign out device",
    );
    await act(async () => {
      confirm?.click();
    });
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Too many requests");
  });

  it("password change revokes other sessions in the same request", async () => {
    const { authClient } =
      (await import("../../lib/auth-client")) as unknown as {
        authClient: { changePassword: Mock };
      };
    authClient.changePassword.mockResolvedValue({});

    async function submitPasswordForm(): Promise<void> {
      const setInput = (id: string, value: string) => {
        const el = document.getElementById(id) as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value",
        )?.set;
        setter?.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      setInput("password-current", "old-password-1");
      setInput("password-next", "new-password-1");
      setInput("password-confirm", "new-password-1");
      const form = container.querySelector("form");
      expect(form).not.toBeNull();
      await act(async () => {
        form?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      await flush();
    }

    async function mountPassword(): Promise<void> {
      await act(async () => {
        root = createRoot(container);
        root.render(<PasswordSection />);
      });
      await flush();
    }

    await mountPassword();
    await submitPasswordForm();
    // One request: BetterAuth ends the other sessions itself.
    expect(authClient.changePassword).toHaveBeenCalledWith(
      expect.objectContaining({ revokeOtherSessions: true }),
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Password changed",
        description: "Your other devices were signed out.",
      }),
    );
  });

  it("a failed revoke reports to Sentry unless it is 401/429", async () => {
    (global.fetch as Mock)
      .mockResolvedValueOnce(
        okList([session("s-old", false), session("s-cur", true)]),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      });

    await mount();

    await act(async () => {
      lastButton("Sign out other devices")?.click();
    });
    await flush();

    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { subsystem: "auth", op: "sessions-revoke-others" },
      }),
    );
  });

  it("a failed sign-out-others shows its error in the dialog and keeps the stale list", async () => {
    (global.fetch as Mock).mockResolvedValue(
      okList([session("s-new", false), session("s-cur", true)]),
    );

    await mount();
    expect(text()).toContain("Device s-new");

    (global.fetch as Mock).mockRejectedValue(new Error("down"));
    await act(async () => {
      lastButton("Sign out other devices")?.click();
    });
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "We couldn't end your other sessions. Please try again.",
    );
    // Both rows still listed — nothing was blanked.
    expect(text()).toContain("Device s-new");
    expect(text()).toContain("Device s-cur");
  });

  it("the two sign-out controls say which one ends this device too", async () => {
    (global.fetch as Mock).mockResolvedValue(
      okList([session("s-new", false), session("s-cur", true)]),
    );

    await mount();

    const labels = Array.from(container.querySelectorAll("button")).map(
      (b) => b.textContent,
    );
    expect(labels).toContain("Sign out other devices");
    expect(labels).toContain("Sign out everywhere, this device too");
    expect(labels).not.toContain("Log out everywhere");
  });

  it("Sign out other devices asks first, then ends only the other sessions", async () => {
    (global.fetch as Mock).mockResolvedValue(
      okList([session("s-new", false), session("s-cur", true)]),
    );
    await mount();
    const revokeCalls = () =>
      (global.fetch as Mock).mock.calls.filter(
        ([url]) => url === "/api/user/sessions/revoke-others",
      );

    const trigger = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Sign out other devices",
    );
    expect(trigger?.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      trigger?.click();
    });
    await flush();
    expect(revokeCalls()).toHaveLength(0);
    expect(text()).toContain("Sign out of your other devices?");

    (global.fetch as Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ revoked: 1 }),
    });
    await act(async () => {
      lastButton("Sign out other devices")?.click();
    });
    await flush();
    expect(revokeCalls()).toHaveLength(1);
    const { signOutEverywhere } =
      (await import("../../lib/auth/sign-out")) as unknown as {
        signOutEverywhere: Mock;
      };
    expect(signOutEverywhere).not.toHaveBeenCalled();
  });
});

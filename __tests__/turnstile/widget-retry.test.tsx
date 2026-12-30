/**
 * @vitest-environment jsdom
 */
/** A check that cannot load, hangs or runs out of time says so and can be tried again. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ logger: { warn } }));

type Options = Record<string, (value?: string) => void>;
const widget = {
  render: vi.fn(() => "widget-1"),
  reset: vi.fn(),
  remove: vi.fn(),
};

let Form: () => JSX.Element;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-key");
  const { TurnstileWidget, useTurnstile } =
    await import("@/components/auth/Turnstile");
  Form = function Form() {
    const handle = useTurnstile();
    return (
      <>
        <TurnstileWidget handle={handle} />
        <output>{handle.token ?? "no token"}</output>
      </>
    );
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  delete window.turnstile;
  document.head.innerHTML = "";
});

const scripts = () => document.head.querySelectorAll("script");
const tryAgain = () =>
  fireEvent.click(screen.getByRole("button", { name: "Try the check again" }));
const settle = () => act(async () => vi.advanceTimersByTimeAsync(0));

async function scriptArrives() {
  window.turnstile = widget;
  fireEvent.load(scripts()[0]);
  await settle();
  return (widget.render.mock.lastCall as unknown[])[1] as Options;
}

it("asks Cloudflare again after a blocked script, and then issues a token", async () => {
  render(<Form />);
  fireEvent.error(scripts()[0]);
  await settle();
  expect(screen.getByText(/could not load/)).toBeTruthy();

  tryAgain();
  expect(screen.queryByRole("button")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("group"));
  const options = await scriptArrives();
  act(() => options.callback("issued"));

  expect(screen.getByText("issued")).toBeTruthy();
});

it("says so when the script never answers", async () => {
  render(<Form />);

  await act(async () => vi.advanceTimersByTimeAsync(15_000));

  expect(screen.getByText(/could not load/)).toBeTruthy();
  expect(scripts()).toHaveLength(0);
});

it("draws a new widget when the person ran out of time", async () => {
  render(<Form />);
  const options = await scriptArrives();
  act(() => options.callback("issued"));
  act(() => options["timeout-callback"]());
  expect(screen.getByText("no token")).toBeTruthy();
  expect(screen.getByText(/ran out of time/)).toBeTruthy();

  tryAgain();
  await settle();

  expect(widget.remove).toHaveBeenCalledTimes(1);
  expect(widget.render).toHaveBeenCalledTimes(2);
});

it("reports a check that fails again, once", async () => {
  render(<Form />);
  const options = await scriptArrives();
  act(() => options["error-callback"]("300030"));
  expect(warn).not.toHaveBeenCalled();

  act(() => options["error-callback"]("300030"));
  act(() => options["error-callback"]("300030"));

  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith("AUTH_CAPTCHA_WIDGET_FAILED", {
    reason: "widget-300030",
  });
});

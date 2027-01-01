/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ContactForm } from "@/app/(pages)/contactus/ContactForm";

const mockCaptcha = vi.hoisted(() => ({
  enabled: true,
  token: null as string | null,
  status: "ready" as const,
  theme: "light" as const,
  containerRef: () => undefined,
  reset: vi.fn(),
  retry: vi.fn(),
}));
vi.mock("@/components/auth/Turnstile", async () => ({
  ...(await vi.importActual<typeof import("@/components/auth/Turnstile")>(
    "@/components/auth/Turnstile",
  )),
  useTurnstile: () => mockCaptcha,
  TurnstileWidget: () => null,
}));
const nav = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  nav.query = "category=grievance";
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockCaptcha.token = null;
});

const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(new RegExp(label)), {
    target: { value },
  });

function submitMessage() {
  const { container } = render(<ContactForm />);
  fill("First name", "Outside");
  fill("Last name", "Customer");
  fill("^Email", "outside@example.com");
  fill("Subject", "Complaint");
  fill("Message", "Please investigate");
  fireEvent.submit(container.querySelector("form") as HTMLFormElement);
}

describe("ContactForm Turnstile", () => {
  it("sends the token, resets the widget and shows the reference with the receipt limit", async () => {
    mockCaptcha.token = "contact-token";
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, referenceNumber: "FAM-2026-000042" }),
    });
    submitMessage();

    await screen.findByText(/FAM-2026-000042/);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      "x-captcha-response": "contact-token",
    });
    expect(mockCaptcha.reset).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/at most 5 receipt\s+emails a day to one address/),
    ).toBeInTheDocument();
  });

  it("resets the widget after a refused submit too", async () => {
    mockCaptcha.token = "spent-token";
    fetchMock.mockResolvedValue({
      ok: false,
      json: async () => ({ error: "The security check didn't pass." }),
    });
    submitMessage();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The security check didn't pass.",
    );
    expect(mockCaptcha.reset).toHaveBeenCalledTimes(1);
  });

  it("sends nothing until the check has a token", async () => {
    submitMessage();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Wait for the security check",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a message's reference without promising a receipt", async () => {
    nav.query = "";
    mockCaptcha.token = "contact-token";
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, referenceNumber: "MSG-0A1B2C3D" }),
    });
    submitMessage();

    await screen.findByText(/MSG-0A1B2C3D/);
    expect(screen.getByText(/Keep this reference/)).toBeInTheDocument();
    expect(screen.queryByText(/receipt/)).toBeNull();
  });
});

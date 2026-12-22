/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { ContactForm } from "@/app/(pages)/contactus/ContactForm";

const mockCaptcha = {
  enabled: true,
  token: null as string | null,
  status: "ready" as const,
  theme: "light" as const,
  containerRef: () => undefined,
  reset: jest.fn(),
};
jest.mock("@/components/auth/Turnstile", () => ({
  ...jest.requireActual("@/components/auth/Turnstile"),
  useTurnstile: () => mockCaptcha,
  TurnstileWidget: () => null,
}));
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("category=grievance"),
}));

const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockCaptcha.token = null;
});

const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(new RegExp(label)), {
    target: { value },
  });

function submitGrievance() {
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
    submitGrievance();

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
    submitGrievance();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The security check didn't pass.",
    );
    expect(mockCaptcha.reset).toHaveBeenCalledTimes(1);
  });

  it("sends nothing until the check has a token", async () => {
    submitGrievance();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Wait for the security check",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

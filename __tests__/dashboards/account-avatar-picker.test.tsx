/** A refused photo clears the earlier pick, so Upload never sends a file other than the one the error names. */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("next/image", () => ({
  __esModule: true,
  default: ({ src }: { src: string }) => (
    <span role="img" aria-label="photo preview" data-src={src} />
  ),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { name: "Asha", image: null, timezone: "Asia/Kolkata" } },
  }),
}));

import { AccountDetailsSection } from "@/components/dashboard/account/AccountDetailsSection";

beforeEach(() => {
  URL.createObjectURL = vi.fn((file: Blob) => `blob:${(file as File).name}`);
  URL.revokeObjectURL = vi.fn();
});

const pick = (file: File) =>
  fireEvent.change(screen.getByLabelText("Choose a photo"), {
    target: { files: [file] },
  });
const uploadButton = () => screen.getByRole("button", { name: "Upload" });

it("clears the earlier pick and its preview when a new pick is refused", () => {
  render(<AccountDetailsSection />);
  fireEvent.click(screen.getByRole("button", { name: /change photo/i }));
  pick(new File([new Uint8Array(4)], "a.png", { type: "image/png" }));
  expect(uploadButton()).toBeEnabled();
  expect(screen.getByRole("img", { name: "photo preview" })).toHaveAttribute(
    "data-src",
    "blob:a.png",
  );

  pick(new File(["x"], "b.txt", { type: "text/plain" }));
  expect(uploadButton()).toBeDisabled();
  expect(screen.queryByRole("img", { name: "photo preview" })).toBeNull();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:a.png");
});

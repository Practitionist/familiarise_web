/** The cover picker shows the staged file its parent holds, so a change the parent refuses never shows. */
import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({ src, alt }: { src: string; alt: string }) => (
    <span role="img" aria-label={alt} data-src={src} />
  ),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

import {
  PlanImageUploader,
  type StagedPlanImage,
} from "@/components/plans/PlanImageUploader";

const png = (name: string) =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: "image/png",
  });

beforeEach(() => {
  URL.createObjectURL = jest.fn((file: Blob) => `blob:${(file as File).name}`);
  URL.revokeObjectURL = jest.fn();
});

const input = () => screen.getByLabelText("Upload plan cover image");
const pick = (file: File) =>
  fireEvent.change(input(), { target: { files: [file] } });
const shown = () =>
  screen
    .getByRole("img", { name: "Plan cover image" })
    .getAttribute("data-src");

/** Stages a.png, then refuses every change, as the editors do while a save runs. */
function stageThenRefuse() {
  const onStage = jest.fn();
  const props = { currentImageUrl: "https://cdn.test/saved.png", onStage };
  const { rerender } = render(<PlanImageUploader {...props} staged={null} />);
  pick(png("a.png"));
  const staged: StagedPlanImage = onStage.mock.calls[0][0];
  rerender(<PlanImageUploader {...props} staged={staged} />);
  onStage.mockClear();
  return onStage;
}

it("keeps showing the staged file when the parent refuses a new pick", () => {
  const onStage = stageThenRefuse();
  expect(shown()).toBe("blob:a.png");
  pick(png("b.png"));
  expect(onStage).toHaveBeenCalledWith({
    kind: "upload",
    file: expect.objectContaining({ name: "b.png" }),
  });
  expect(shown()).toBe("blob:a.png");
});

it("keeps showing the staged file when the parent refuses a removal", () => {
  const onStage = stageThenRefuse();
  fireEvent.click(screen.getByRole("button", { name: /remove/i }));
  expect(onStage).toHaveBeenCalled();
  expect(shown()).toBe("blob:a.png");
});

it("shows a staged file the picker did not pick itself", () => {
  render(
    <PlanImageUploader
      currentImageUrl={null}
      staged={{ kind: "upload", file: png("a.png") }}
      onStage={jest.fn()}
    />,
  );
  expect(shown()).toBe("blob:a.png");
});

import { expect, it } from "vitest";

import { AUTH_PRIMARY } from "@/components/auth/auth-styles";
import { cn } from "@/utils/tailwind";

it("keeps the outline's style next to its width, so the focus outline is drawn", () => {
  expect(cn("focus-visible:outline focus-visible:outline-[3px]")).toBe(
    "focus-visible:outline focus-visible:outline-[3px]",
  );
  expect(AUTH_PRIMARY.split(" ")).toEqual(
    expect.arrayContaining([
      "focus-visible:outline",
      "focus-visible:outline-[3px]",
      "focus-visible:outline-offset-2",
    ]),
  );
});

it("still lets the later of two styles or widths win", () => {
  expect(cn("outline", "outline-none")).toBe("outline-none");
  expect(cn("outline-none", "outline")).toBe("outline");
  expect(cn("outline-2", "outline-[3px]")).toBe("outline-[3px]");
});

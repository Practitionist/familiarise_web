import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge, validators } from "tailwind-merge";

// The library reads Tailwind 4, where a bare `outline` is a width. In our Tailwind 3 it is the
// solid style, so it has to stay next to a width, or a focus outline is not drawn.
const twMerge = extendTailwindMerge({
  override: {
    classGroups: {
      "outline-style": [
        "outline",
        { outline: ["none", "dashed", "dotted", "double"] },
      ],
      "outline-w": [
        {
          outline: [
            validators.isNumber,
            validators.isArbitraryVariableLength,
            validators.isArbitraryLength,
          ],
        },
      ],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

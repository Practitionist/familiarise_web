import "@testing-library/jest-dom/vitest";

import { vi } from "vitest";

// Testing Library's `waitFor` advances fake timers only when it finds a `jest` global.
Object.assign(globalThis, {
  jest: { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) },
});

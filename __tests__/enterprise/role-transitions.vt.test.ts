import { describe, expect, it } from "vitest";
import { isBlockedPersonaTransition } from "@/lib/enterprise/role-transitions";

describe("isBlockedPersonaTransition", () => {
  it("blocks a switch between LEARNER and EXPERT in either direction", () => {
    expect(isBlockedPersonaTransition("LEARNER", "EXPERT")).toBe(true);
    expect(isBlockedPersonaTransition("EXPERT", "LEARNER")).toBe(true);
  });

  it("allows keeping a persona", () => {
    expect(isBlockedPersonaTransition("LEARNER", "LEARNER")).toBe(false);
    expect(isBlockedPersonaTransition("EXPERT", "EXPERT")).toBe(false);
  });

  it("allows adding or removing a persona (history is the guard's question)", () => {
    expect(isBlockedPersonaTransition(null, "EXPERT")).toBe(false);
    expect(isBlockedPersonaTransition("LEARNER", null)).toBe(false);
    expect(isBlockedPersonaTransition(null, null)).toBe(false);
  });
});

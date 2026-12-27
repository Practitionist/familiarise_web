/**
 * The explore pages write their filters to the address a moment after a change. A link
 * clicked in between wins: rewriting the address then would drop Next's navigation.
 */
import { act, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const params = vi.hoisted(() => new URLSearchParams());
const replaceUrl = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useSearchParams: () => params }));
vi.mock("@/lib/navigation/history", () => ({ replaceUrl }));

import { useExpertsFilters } from "@/app/explore/experts/hooks/useExpertsFilters";
import { useProgramsFilters } from "@/app/explore/programs/hooks/useProgramsFilters";

const search = () => {
  const { result } = renderHook(() => useExpertsFilters());
  return (text: string) =>
    act(() => result.current.updateFilters({ search: text }));
};
const settle = () => act(() => vi.advanceTimersByTime(1_000));

function link(href: string, attributes: Record<string, string> = {}) {
  const a = document.createElement("a");
  a.href = href;
  for (const [name, value] of Object.entries(attributes))
    a.setAttribute(name, value);
  // As next/link does: the router navigates, not the browser.
  a.addEventListener("click", (event) => event.preventDefault());
  const label = a.appendChild(document.createElement("span"));
  document.body.append(a);
  return label;
}

beforeEach(() => {
  vi.useFakeTimers();
  replaceUrl.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("the experts directory", () => {
  it("writes the search to the address when nobody leaves", () => {
    search()("asha");
    settle();
    expect(replaceUrl).toHaveBeenCalledWith("/explore/experts?search=asha");
  });

  it("leaves the address alone once a link was clicked, before or after the search took effect", () => {
    const type = search();
    type("asha");
    fireEvent.click(link("/explore/experts/e-1"));
    type("asha r");
    settle();
    expect(replaceUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["a new tab by key", {}, { ctrlKey: true }],
    ["a new tab by target", { target: "_blank" }, {}],
    ["a download", { download: "" }, {}],
  ])("still writes it for %s", (_what, attributes, event) => {
    search()("asha");
    fireEvent.click(link("/explore/experts/e-1", attributes), event);
    settle();
    expect(replaceUrl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["types again", () => fireEvent.input(document.body)],
    ["clicks a control", () => fireEvent.click(document.body)],
    ["goes Back", () => fireEvent.popState(window)],
  ])("writes again when the visitor stays and %s", (_what, stay) => {
    const type = search();
    fireEvent.click(link("/explore/experts/e-1"));
    stay();
    type("asha");
    settle();
    expect(replaceUrl).toHaveBeenCalledTimes(1);
  });
});

it("the programs page leaves the address alone too", () => {
  const { result } = renderHook(() => useProgramsFilters());
  settle();
  replaceUrl.mockClear();
  act(() => result.current.updateFilters({ level: "BEGINNER" }));
  fireEvent.click(link("/explore/programs/plans/classes/c-1"));
  settle();
  expect(replaceUrl).not.toHaveBeenCalled();
});

/**
 * @vitest-environment jsdom
 */

/**
 * The entry dialogs sit inside settings forms in React's tree. Saving an entry
 * must not submit the page's form, which would send the list without it.
 */
import { expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { EducationSection } from "@/app/form/onboarding/components/experience/EducationSection";
import { WorkExperienceSection } from "@/app/form/onboarding/components/experience/WorkExperienceSection";

it.each([
  [
    "work experience",
    "Edit Product lead at Sample Company",
    <WorkExperienceSection
      key="work"
      experiences={[
        {
          id: "w1",
          company: "Sample Company",
          title: "Product lead",
          startDate: new Date("2021-01-01"),
          isCurrent: true,
        },
      ]}
      onUpdate={() => {}}
    />,
  ],
  [
    "education",
    "Edit Sample University",
    <EducationSection
      key="education"
      education={[
        {
          id: "e1",
          institution: "Sample University",
          degree: "B.Tech",
          startYear: 2011,
        },
      ]}
      onUpdate={() => {}}
    />,
  ],
])("saving %s in its dialog leaves the page form alone", (_, edit, section) => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const submit = vi.fn((event: React.FormEvent) => event.preventDefault());
  render(<form onSubmit={submit}>{section}</form>);
  fireEvent.click(screen.getByRole("button", { name: edit }));
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

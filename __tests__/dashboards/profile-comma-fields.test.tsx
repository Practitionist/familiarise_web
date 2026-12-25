/**
 * @vitest-environment jsdom
 */

/** A comma-separated field reaches the form as it is typed, so the save bar appears at once. */

import { expect, it, vi } from "vitest";
import React, { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/profile/ProfileMediaSection", () => ({
  ProfileMediaSection: () => null,
}));

import { ProfileSection } from "@/app/dashboard/expert/[expertId]/(features)/settings/sections/ProfileSection";
import type { FormData } from "@/app/dashboard/expert/[expertId]/(features)/settings/settings";

const noop = () => {};

function Harness() {
  const [formData, setFormData] = useState({
    languages: ["English"],
    toolsAndTechnologies: [],
  } as unknown as FormData);
  return (
    <>
      <ProfileSection
        formData={formData}
        setFormData={setFormData}
        domains={[]}
        subDomainOptions={[]}
        tagOptions={[]}
        onInputChange={noop}
        onDomainChange={noop}
        onSubDomainChange={noop}
        onTagChange={noop}
        media={{
          expertProfileId: "ep-1",
          name: "",
          avatar: null,
          displayImage: null,
          coverImage: null,
          introVideo: null,
        }}
        onMediaChange={noop}
      />
      <output>{formData.languages.join("|")}</output>
    </>
  );
}

it("keeps a typed comma and commits the list without waiting for blur", () => {
  render(<Harness />);
  const field = screen.getByLabelText("Languages spoken");
  fireEvent.change(field, { target: { value: "English," } });
  expect(field).toHaveValue("English,");
  fireEvent.change(field, { target: { value: "English, Hindi" } });
  expect(screen.getByText("English|Hindi")).toBeInTheDocument();
});

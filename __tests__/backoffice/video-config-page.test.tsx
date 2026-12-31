/** Call quality: Save is offered only for a real change, which is said in words and sent alone with its reason. */
import { beforeAll, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  renderConsole,
  reply,
  sent,
  serve,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import VideoConfigPageClient from "@/components/dashboard/backoffice/VideoConfigPageClient";
import { PATCH } from "@/app/api/admin/video-config/route";

const API = "/api/admin/video-config";
const LOADED = {
  config: {
    callTargetResolution: "720p",
    recordingQuality: "720p",
  },
};

/** Picks an option in a Radix select, by keyboard as jsdom has no pointer capture. */
async function choose(label: string, option: string) {
  fireEvent.keyDown(await screen.findByRole("combobox", { name: label }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}
beforeAll(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

it("sends only the changed setting with the reason, once it is said in words", async () => {
  serve({ [API]: LOADED, [`PATCH ${API}`]: {} });
  renderConsole(<VideoConfigPageClient />);
  await choose("Video in calls", "1080p");
  expect(screen.queryByRole("combobox", { name: "Screen sharing" })).toBeNull();
  expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  // Put back, there is nothing to save.
  await choose("Video in calls", "720p");
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  await choose("Recordings", "1080p");
  press("Save");
  expect(
    (await dialog()).getByText("Recordings: from 720p to 1080p"),
  ).toBeInTheDocument();
  type("Reason", "nobody could read the slides");
  await confirm("Save it");
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0].body).toEqual({
    recordingQuality: "1080p",
    reason: "nobody could read the slides",
  });
  expect(bodyOf(PATCH).safeParse(sent()[0].body).success).toBe(true);
});

it("offers nothing to change while the settings can't be read", async () => {
  serve({ [API]: reply(500, {}) });
  renderConsole(<VideoConfigPageClient />);
  expect(
    await screen.findByText("The settings could not be loaded"),
  ).toBeInTheDocument();
  expect(screen.queryByRole("combobox")).toBeNull();
});

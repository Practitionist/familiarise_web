/**
 * @jest-environment jsdom
 */

/**
 * The shared player: with no URL in hand it fetches one; when the source
 * fails it fetches a fresh link without unmounting the video, resumes where
 * the viewer was, and shows the error (with Retry only when retrying could
 * help) once a second failure follows.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";

import { MediaPlayer, PlaybackRefusal } from "@/components/media/MediaPlayer";

const link = (sig: string) => `https://r2/products/as_1.mp4?sig=${sig}`;

it("refreshes an expired link on error and restores the position", async () => {
  const fetchPlaybackUrl = jest
    .fn<Promise<string>, [AbortSignal]>()
    .mockResolvedValueOnce(link("first"))
    .mockResolvedValueOnce(link("fresh"));
  render(<MediaPlayer title="Lesson 1" fetchPlaybackUrl={fetchPlaybackUrl} />);
  const video = await screen.findByLabelText<HTMLVideoElement>("Lesson 1");
  expect(video.getAttribute("src")).toBe(link("first"));
  expect(fetchPlaybackUrl).toHaveBeenCalledTimes(1);

  Object.defineProperty(video, "currentTime", { writable: true, value: 1234 });
  await act(async () => {
    fireEvent.timeUpdate(video);
    fireEvent.error(video);
  });
  // The same element stays mounted while the fresh link arrives.
  expect(screen.getByLabelText("Lesson 1")).toBe(video);
  expect(video.getAttribute("src")).toBe(link("fresh"));

  video.currentTime = 0;
  await act(async () => {
    fireEvent.loadedMetadata(video);
  });
  expect(video.currentTime).toBe(1234);
});

it("shows the error after a second failure in a row, and no Retry for a refusal retrying cannot fix", async () => {
  const fetchPlaybackUrl = jest
    .fn<Promise<string>, [AbortSignal]>()
    .mockResolvedValueOnce(link("broken"));
  render(
    <MediaPlayer
      title="Lesson 2"
      initialUrl={link("old")}
      fetchPlaybackUrl={fetchPlaybackUrl}
    />,
  );
  const video = screen.getByLabelText<HTMLVideoElement>("Lesson 2");
  expect(fetchPlaybackUrl).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.error(video);
  });
  await act(async () => {
    fireEvent.error(video);
  });
  expect(
    screen.getByText(
      "The video couldn't load. Try again, or open it in a new tab.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("Retry")).toBeTruthy();

  fetchPlaybackUrl.mockRejectedValueOnce(
    new PlaybackRefusal("You don't own this product.", false),
  );
  await act(async () => {
    fireEvent.click(screen.getByText("Retry"));
  });
  expect(screen.getByText("You don't own this product.")).toBeTruthy();
  expect(screen.queryByText("Retry")).toBeNull();
});

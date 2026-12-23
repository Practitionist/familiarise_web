/**
 * @vitest-environment jsdom
 */

/**
 * The shared player: with no URL in hand it fetches one; when the source
 * fails it fetches a fresh link without unmounting the video, resumes where
 * the viewer was, and shows the error (with Retry only when retrying could
 * help) once a second failure follows, with the caller's note only then.
 */
import { expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

import { MediaPlayer, PlaybackRefusal } from "@/components/media/MediaPlayer";

const link = (sig: string) => `https://r2/products/as_1.mp4?sig=${sig}`;

it("refreshes an expired link on error and restores the position", async () => {
  const fetchPlaybackUrl = vi
    .fn<(signal: AbortSignal) => Promise<string>>()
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
  const fetchPlaybackUrl = vi
    .fn<(signal: AbortSignal) => Promise<string>>()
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

/** A playback-link fetch the test answers, rejecting as fetch does when its signal aborts. */
function heldFetches() {
  const answers: Array<(url: string) => void> = [];
  const fetchPlaybackUrl = vi.fn(
    (signal: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        answers.push(resolve);
        signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  return { fetchPlaybackUrl, answers };
}

it("keeps the viewer's position when a replacement link fails before its metadata", async () => {
  const fetchPlaybackUrl = vi
    .fn<(signal: AbortSignal) => Promise<string>>()
    .mockResolvedValueOnce(link("fresh"))
    .mockResolvedValueOnce(link("retry"));
  render(
    <MediaPlayer
      title="Lesson 3"
      initialUrl={link("old")}
      fetchPlaybackUrl={fetchPlaybackUrl}
    />,
  );
  const video = screen.getByLabelText<HTMLVideoElement>("Lesson 3");
  Object.defineProperty(video, "currentTime", { writable: true, value: 1234 });
  await act(async () => {
    fireEvent.timeUpdate(video);
    fireEvent.error(video);
  });
  // The replacement source starts at zero and fails before its metadata.
  video.currentTime = 0;
  await act(async () => {
    fireEvent.error(video);
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Retry"));
  });
  const retried = screen.getByLabelText<HTMLVideoElement>("Lesson 3");
  await act(async () => {
    fireEvent.loadedMetadata(retried);
  });
  expect(retried.currentTime).toBe(1234);
});

it("a Retry superseded by a newer link request does not reload the old source", async () => {
  const load = vi
    .spyOn(HTMLMediaElement.prototype, "load")
    .mockImplementation(() => undefined);
  try {
    const first = vi
      .fn<(signal: AbortSignal) => Promise<string>>()
      .mockResolvedValueOnce(link("broken"));
    const held = heldFetches();
    const fetchPlaybackUrl = vi.fn((signal: AbortSignal) =>
      first.mock.calls.length === 0
        ? first(signal)
        : held.fetchPlaybackUrl(signal),
    );
    render(
      <MediaPlayer
        title="Lesson 4"
        initialUrl={link("old")}
        fetchPlaybackUrl={fetchPlaybackUrl}
      />,
    );
    const video = screen.getByLabelText<HTMLVideoElement>("Lesson 4");
    await act(async () => {
      fireEvent.error(video);
    });
    await act(async () => {
      fireEvent.error(video);
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Retry"));
    });
    load.mockClear();
    // The old source fails while Retry's request is pending: a newer request replaces it.
    await act(async () => {
      fireEvent.error(screen.getByLabelText<HTMLVideoElement>("Lesson 4"));
    });
    expect(load).not.toHaveBeenCalled();
    await act(async () => {
      held.answers.at(-1)!(link("fresh"));
    });
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    load.mockRestore();
  }
});

it("shows the caller's note only once the video is unplayable, and none without one", async () => {
  const note = "Ask the seller about this video.";
  const twoFailures = async (title: string) => {
    const video = screen.getByLabelText<HTMLVideoElement>(title);
    await act(async () => {
      fireEvent.error(video);
    });
    await act(async () => {
      fireEvent.error(screen.getByLabelText<HTMLVideoElement>(title));
    });
  };
  const unplayable =
    "The video couldn't load. Try again, or open it in a new tab.";

  // A recording plays without a note: its unplayable state adds nothing.
  const plain = render(
    <MediaPlayer
      title="Session 1"
      initialUrl={link("old")}
      fetchPlaybackUrl={vi.fn().mockResolvedValue(link("broken"))}
    />,
  );
  await twoFailures("Session 1");
  expect(screen.getByText(unplayable)).toBeTruthy();
  expect(screen.queryByText(note)).toBeNull();
  plain.unmount();

  const fetchPlaybackUrl = vi
    .fn<(signal: AbortSignal) => Promise<string>>()
    .mockResolvedValueOnce(link("broken"));
  render(
    <MediaPlayer
      title="Lesson 5"
      initialUrl={link("old")}
      fetchPlaybackUrl={fetchPlaybackUrl}
      unplayableNote={<span>{note}</span>}
    />,
  );
  expect(screen.queryByText(note)).toBeNull();
  await twoFailures("Lesson 5");
  expect(screen.getByText(unplayable)).toBeTruthy();
  expect(screen.getByText(note)).toBeTruthy();

  // A refusal is not the unplayable state, so its error carries no note.
  fetchPlaybackUrl.mockRejectedValueOnce(
    new PlaybackRefusal("You don't own this product.", false),
  );
  await act(async () => {
    fireEvent.click(screen.getByText("Retry"));
  });
  expect(screen.getByText("You don't own this product.")).toBeTruthy();
  expect(screen.queryByText(note)).toBeNull();
});

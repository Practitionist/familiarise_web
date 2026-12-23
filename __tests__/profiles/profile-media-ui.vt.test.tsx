/**
 * The settings file controls: Retry is not offered while a removal is pending,
 * so an upload and a removal cannot race to set the shown file; a certificate
 * file change confirmed on the page survives a save response read before it;
 * and the certification dialog says its file changes save on their own. The
 * upload clients and `fetch` are mocked; no request leaves the process.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("next/image", () => ({
  __esModule: true,
  default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} />,
}));
vi.mock("@/components/dashboard/account/AccountDetailsSection", () => ({
  AvatarEditor: () => null,
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ consultantId: "cp1" }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { expertProfileId: "cp1" } },
    isPending: false,
  }),
}));
const mockUploadCertificate = vi.hoisted(() => vi.fn());
const mockRemoveCertificate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/profiles/certificate-file-client", () => ({
  uploadCertificateFile: (...a: unknown[]) => mockUploadCertificate(...a),
  removeCertificateFile: (...a: unknown[]) => mockRemoveCertificate(...a),
}));
const mockUploadImage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage/image-upload-client", () => ({
  uploadImage: (...a: unknown[]) => mockUploadImage(...a),
}));
const mockUploadVideo = vi.hoisted(() => vi.fn());
const mockRemoveVideo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/profiles/intro-video-client", async () => ({
  ...(await vi.importActual<object>("@/lib/profiles/intro-video-client")),
  uploadIntroVideo: (...a: unknown[]) => mockUploadVideo(...a),
  removeIntroVideo: (...a: unknown[]) => mockRemoveVideo(...a),
}));

import { CertificateFileRow } from "@/components/profile/CertificateFileRow";
import { ProfileMediaSection } from "@/components/profile/ProfileMediaSection";
import { AddCertificationModal } from "@/app/form/onboarding/components/experience/AddCertificationModal";
import { ExperienceForm } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/experience/ExperienceForm";

/** jsdom has no `Response`; the clients read only `ok`, `status`, `headers` and `json()`. */
const reply = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const FILE = {
  originalName: "aws.pdf",
  mimeType: "application/pdf",
  sizeBytes: 2048,
};
const pick = (label: RegExp, name: string, type: string) =>
  fireEvent.change(screen.getByLabelText(label), {
    target: { files: [new File([new Uint8Array(16)], name, { type })] },
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Retry while a removal is pending", () => {
  it("the certificate file row hides Retry until the removal answers", async () => {
    const removal = deferred<void>();
    mockUploadCertificate.mockRejectedValue(new Error("offline"));
    mockRemoveCertificate.mockReturnValue(removal.promise);
    render(
      <CertificateFileRow
        certificationId="c1"
        certificationName="AWS"
        file={FILE}
        onChange={vi.fn()}
      />,
    );
    pick(/Replace the certificate file/, "new.pdf", "application/pdf");
    await screen.findByRole("button", { name: "Retry new.pdf" });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove the certificate file for AWS",
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Retry new.pdf" }),
    ).not.toBeInTheDocument();
    await act(async () => removal.resolve());
  });

  it("the cover image and intro video uploaders hide Retry until the removal answers", async () => {
    const coverRemoval = deferred<Response>();
    const videoRemoval = deferred<void>();
    global.fetch = vi.fn(async () => coverRemoval.promise) as typeof fetch;
    mockUploadImage.mockRejectedValue(new Error("offline"));
    mockUploadVideo.mockRejectedValue(new Error("offline"));
    mockRemoveVideo.mockReturnValue(videoRemoval.promise);
    render(
      <ProfileMediaSection
        values={{
          expertProfileId: "cp1",
          name: "Asha",
          avatar: null,
          displayImage: null,
          coverImage: "https://cdn.test/covers/cp1/a.png",
          introVideo: {
            url: "https://cdn.test/intro/cp1/a.mp4",
            durationSeconds: 30,
          },
        }}
        onChange={vi.fn()}
      />,
    );

    pick(/Replace the cover image/, "cover.png", "image/png");
    await screen.findByRole("button", { name: "Retry cover.png" });
    fireEvent.click(
      screen.getByRole("button", { name: "Remove the cover image" }),
    );
    expect(
      screen.queryByRole("button", { name: "Retry cover.png" }),
    ).not.toBeInTheDocument();

    pick(/Replace the intro video/, "intro.mp4", "video/mp4");
    await screen.findByRole("button", { name: "Retry intro.mp4" });
    fireEvent.click(
      screen.getByRole("button", { name: "Remove the intro video" }),
    );
    expect(
      screen.queryByRole("button", { name: "Retry intro.mp4" }),
    ).not.toBeInTheDocument();

    await act(async () => {
      coverRemoval.resolve(reply(200, { removed: true }));
      videoRemoval.resolve();
    });
  });
});

describe("ExperienceForm", () => {
  const loaded = (file: typeof FILE | null) => ({
    data: {
      workExperiences: [],
      educationHistory: [],
      certificationsList: [
        {
          id: "c1",
          name: "AWS SA",
          issuingOrganization: "AWS",
          issueDate: "2024-01-01T00:00:00.000Z",
          file,
        },
      ],
      achievements: [],
    },
  });

  it("keeps a file removal confirmed while a save was pending over the save's older snapshot", async () => {
    const save = deferred<Response>();
    mockRemoveCertificate.mockResolvedValue(undefined);
    global.fetch = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const href = String(url);
        if (href === "/api/consultant/experience" && init?.method === "PUT") {
          return save.promise;
        }
        if (href === "/api/consultant/experience")
          return reply(200, loaded(FILE));
        return reply(404, {});
      },
    ) as typeof fetch;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ExperienceForm />
      </QueryClientProvider>,
    );
    const view = { name: "View the certificate file for AWS SA" };
    await screen.findByRole("link", view);

    fireEvent.submit(
      screen.getByRole("form", { name: "Experience and education" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove the certificate file for AWS SA",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("link", view)).not.toBeInTheDocument(),
    );

    // The PUT read the row before the removal committed.
    await act(async () => save.resolve(reply(200, loaded(FILE))));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Experience saved" }),
      ),
    );
    expect(screen.queryByRole("link", view)).not.toBeInTheDocument();
  });
});

describe("AddCertificationModal", () => {
  it("says file changes save at once and Cancel only discards the details", () => {
    render(
      <AddCertificationModal
        isOpen
        onClose={vi.fn()}
        onSave={vi.fn()}
        certification={{
          id: "c1",
          name: "AWS SA",
          issuingOrganization: "AWS",
          issueDate: new Date("2024-01-01"),
        }}
        certificateFiles={{ byId: { c1: FILE }, onChange: vi.fn() }}
      />,
    );
    expect(
      screen.getByText(
        "File changes save straight away. Cancel only undoes changes to the details above.",
      ),
    ).toBeInTheDocument();
  });
});

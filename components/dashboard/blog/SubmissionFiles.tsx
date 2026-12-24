import type { BlogFileView } from "@/lib/blog-submissions/contract";
import { formatFileSize } from "@/lib/documents/document-utils";

/** Download links grouped by version, newest first; a kept image is listed with the newest version that carries it. */
export function SubmissionFiles({
  files,
}: Readonly<{ files: BlogFileView[] }>) {
  const rounds = [...new Set(files.map((file) => file.round ?? 0))].sort(
    (a, b) => b - a,
  );
  return (
    <div className="space-y-2 text-sm">
      {rounds.map((round) => (
        <div key={round}>
          <p className="text-xs font-medium text-muted-foreground">
            Version {round} files
          </p>
          <ul>
            {files
              .filter((file) => (file.round ?? 0) === round)
              .map((file) => (
                <li key={file.id} className="break-words">
                  {/* The route redirects to an attachment; a new tab keeps this page when it refuses. */}
                  <a
                    href={file.downloadUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    {file.originalName}
                  </a>{" "}
                  <span className="text-xs text-muted-foreground">
                    {file.kind === "ARTICLE" ? "Article" : "Image"},{" "}
                    {formatFileSize(file.fileSize)}
                  </span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

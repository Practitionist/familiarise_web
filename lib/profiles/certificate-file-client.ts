import {
  FileActionError,
  friendlyErrorFromResponse,
  friendlyFileError,
  type FileErrorCode,
} from "@/lib/documents/file-errors";
import {
  asFileActionError,
  postCommit,
  putFileWithProgress,
} from "@/lib/documents/direct-upload";
import {
  CERTIFICATE_FILE_TYPES_LABEL,
  CertificateCommitResponseSchema,
  CertificateUploadUrlResponseSchema,
  certificateFileUrl,
  checkCertificateFile,
  type CertificateFileView,
} from "./certificate-file-contract";

/**
 * Browser side of a certificate file: check the file, presign, PUT the bytes
 * straight to the private bucket with progress, then commit so the server
 * checks them. Every refusal is thrown as a `FileActionError` with fixed copy.
 */

type CertificateUploadStage =
  { kind: "uploading"; percent: number } | { kind: "checking" };

/** The fixed copy for a refusal; the type refusal names the certificate types, not every document type. */
function certificateFileError(code: FileErrorCode): FileActionError {
  const friendly = friendlyFileError(code);
  return new FileActionError(
    code === "UNSUPPORTED_FILE_TYPE"
      ? {
          ...friendly,
          description: `Upload a ${CERTIFICATE_FILE_TYPES_LABEL} file.`,
        }
      : friendly,
  );
}

async function send(url: string, init: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw certificateFileError("NETWORK");
  }
  if (!res.ok) {
    const friendly = await friendlyErrorFromResponse(res, { isUploader: true });
    throw certificateFileError(friendly.code);
  }
  return res.json().catch(() => null);
}

const postJson = (url: string, body: unknown) =>
  send(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** Uploads and commits `file` onto the caller's certification; resolves to what settings show. */
export async function uploadCertificateFile(
  certificationId: string,
  file: File,
  onStage: (stage: CertificateUploadStage) => void,
): Promise<CertificateFileView> {
  const refused = checkCertificateFile(file);
  if (refused) throw certificateFileError(refused);
  const base = certificateFileUrl(certificationId);

  onStage({ kind: "uploading", percent: 0 });
  const presign = CertificateUploadUrlResponseSchema.safeParse(
    await postJson(`${base}/upload-url`, {
      originalName: file.name,
      mimeType: file.type,
      fileSize: file.size,
    }),
  );
  if (!presign.success) throw certificateFileError("SERVER_ERROR");

  try {
    await putFileWithProgress(
      presign.data.uploadUrl,
      file,
      presign.data.mimeType,
      (percent) => onStage({ kind: "uploading", percent }),
    );
  } catch (error) {
    throw certificateFileError(asFileActionError(error).code);
  }

  onStage({ kind: "checking" });
  let commitBody: unknown;
  try {
    const res = await postCommit(`${base}/commit`, {
      originalName: file.name,
      mimeType: file.type,
      storagePath: presign.data.storagePath,
    });
    commitBody = await res.json().catch(() => null);
  } catch (error) {
    throw certificateFileError(asFileActionError(error).code);
  }
  const committed = CertificateCommitResponseSchema.safeParse(commitBody);
  if (!committed.success) throw certificateFileError("SERVER_ERROR");
  return committed.data.file;
}

/** Removes the file from the caller's certification. */
export async function removeCertificateFile(
  certificationId: string,
): Promise<void> {
  await send(certificateFileUrl(certificationId), { method: "DELETE" });
}

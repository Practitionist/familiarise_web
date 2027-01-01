import { fetchWithReauth } from "@/lib/auth/reauth-client";

const FILENAME = /filename="([^"]+)"/;

/** Fetches a CSV in the browser and saves it under the server's name; throws, saving nothing, when the server refuses or the body breaks off. */
export async function downloadCsv(url: string): Promise<Response> {
  const response = await fetchWithReauth(url);
  if (!response.ok) throw new Error(`Export answered ${response.status}`);
  const filename = FILENAME.exec(
    response.headers.get("Content-Disposition") ?? "",
  )?.[1];
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = href;
  link.download = filename ?? "export.csv";
  link.click();
  URL.revokeObjectURL(href);
  return response;
}

import { IDP_PORT } from "./local-env";

/** Adds a TXT record, as whoever manages the domain would. */
export async function publishTxt(name: string, value: string): Promise<void> {
  const answer = await fetch(`http://127.0.0.1:${IDP_PORT}/dns/${name}`, {
    method: "PUT",
    body: value,
  });
  if (!answer.ok) throw new Error(`The DNS stand-in answered ${answer.status}`);
}

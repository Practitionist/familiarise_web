/** The go-live moment is a whole second. */
export const wholeSecond = (ms: number): Date =>
  new Date(Math.floor(ms / 1000) * 1000);

/** Waits for the next whole second and answers it: rows so far are from before it, later ones are not. */
export async function nextWholeSecond(): Promise<string> {
  const at = wholeSecond(Date.now() + 1_000);
  await new Promise((resolve) =>
    setTimeout(resolve, at.getTime() - Date.now() + 5),
  );
  return at.toISOString();
}

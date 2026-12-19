/** "Your review of Asha Rao": the words that tell the author which review a notice is about. */
export function reviewSubject(expertName: string | null | undefined): string {
  return expertName ? `Your review of ${expertName}` : "Your review";
}

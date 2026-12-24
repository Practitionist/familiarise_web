/** The one folder a user's blog files may live in, in the submissions bucket and, before the commit, in staging. */
export const blogSubmissionFolder = (userId: string) => `articles/${userId}`;

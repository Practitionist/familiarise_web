export interface ICollaboratorInfo {
  id: string;
  role: string;
  expertProfile: {
    id: string;
    /** Only a VERIFIED profile has a public expert page. */
    verificationStatus: string;
    user: { name: string | null; image: string | null };
    headline?: string | null;
    experience?: number | null;
    languages?: string[];
    /** The published score only; null below the reviewer gate. */
    publishedRating?: number | null;
    ratedReviewerCount?: number;
  };
}

/** The bookings whose session documents involve `userId`, as the learner and as the expert. */
export function sessionDocumentParties(userId: string) {
  return {
    asLearner: {
      OR: [
        { consultation: { requestedBy: { userId } } },
        { mentorship: { requestedBy: { userId } } },
        { trial: { learnerProfile: { userId } } },
      ],
    },
    asExpert: {
      OR: [
        {
          consultation: { consultationPlan: { expertProfile: { userId } } },
        },
        {
          mentorship: { mentorshipPlan: { expertProfile: { userId } } },
        },
        { trial: { expertProfile: { userId } } },
      ],
    },
  };
}

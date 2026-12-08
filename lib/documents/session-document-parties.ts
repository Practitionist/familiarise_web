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
          consultation: { consultationPlan: { consultantProfile: { userId } } },
        },
        {
          mentorship: { mentorshipPlan: { consultantProfile: { userId } } },
        },
        { trial: { consultantProfile: { userId } } },
      ],
    },
  };
}

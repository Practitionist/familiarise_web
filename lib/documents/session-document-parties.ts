/** The bookings whose session documents involve `userId`, as the learner and as the expert. */
export function sessionDocumentParties(userId: string) {
  return {
    asLearner: {
      OR: [
        { consultation: { requestedBy: { userId } } },
        { subscription: { requestedBy: { userId } } },
        { trial: { consulteeProfile: { userId } } },
      ],
    },
    asExpert: {
      OR: [
        {
          consultation: { consultationPlan: { consultantProfile: { userId } } },
        },
        {
          subscription: { subscriptionPlan: { consultantProfile: { userId } } },
        },
        { trial: { consultantProfile: { userId } } },
      ],
    },
  };
}

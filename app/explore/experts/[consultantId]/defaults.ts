export interface PricingOption {
  /** Backing plan id from ConsultationPlan / SubscriptionPlan. Required so
   *  tabs are uniquely keyed and booking handlers can route to the exact plan
   *  the user selected, even when multiple plans share the same duration. */
  id: string;
  /** The plan's own title: what tells two plans of the same length apart. */
  title: string;
  /** The plan's subtitle, empty when it has none. */
  description: string;
  pricePaise: number;
  duration: string;
  durationInHours?: number; // For consultation plans
  durationInMonths?: number; // For subscription plans
  durationInWeeks?: number | null; // Weeks plans, when set

  totalSessions?: number; // Total number of sessions
  sessionsPerWeek?: number; // Calls per week for subscriptions
  sessionDurationInHours?: number; // Duration of each session
}

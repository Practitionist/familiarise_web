import { mobileDoor, requireMobileUser } from "@/lib/mobile/v1/door";
import { finishOnboarding, submitBody } from "@/lib/mobile/v1/onboarding";
import { fieldRefusal, MobileRefusal } from "@/lib/mobile/v1/refusal";
import { addExpertIdentity } from "@/utils/onboarding-server";
import { canAddExpertIdentity } from "@/utils/onboarding-shared";

/** Adds the expert side to a person who has finished onboarding. */
export const POST = mobileDoor("onboarding.expert", async (req) => {
  const session = await requireMobileUser();
  const { user } = session;
  return finishOnboarding(
    req,
    session,
    "mobile.onboarding-expert",
    async (body, provenance) => {
      if (!canAddExpertIdentity(user)) {
        throw new MobileRefusal({
          code: "EXPERT_NOT_AVAILABLE",
          httpStatus: 409,
          userMessage:
            "Finish onboarding first. An account that already has an expert profile needs no second one.",
        });
      }
      const submit = submitBody(body, user.email);
      if (submit.path !== "EXPERT") {
        throw fieldRefusal("path", "Only an expert profile can be added.");
      }
      return addExpertIdentity(user.id, submit.body, provenance);
    },
  );
});

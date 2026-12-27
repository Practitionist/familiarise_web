import {
  handleReorderMaterials,
  type PlanMaterialsConfig,
} from "@/app/api/plans/shared/materials-handler";

const CONFIG: PlanMaterialsConfig = {
  planType: "mentorship",
  planIdField: "mentorshipPlanId",
  planModel: "mentorshipPlan",
};

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ mentorshipPlanId: string }> },
) {
  const { mentorshipPlanId } = await params;
  return handleReorderMaterials(request, mentorshipPlanId, CONFIG);
}

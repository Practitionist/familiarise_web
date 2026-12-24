import {
  handleGetMaterials,
  handleUploadMaterial,
  type PlanMaterialsConfig,
} from "@/app/api/plans/shared/materials-handler";

const CONFIG: PlanMaterialsConfig = {
  planType: "mentorship",
  planIdField: "mentorshipPlanId",
  planModel: "mentorshipPlan",
};

type RouteContext = { params: Promise<{ mentorshipPlanId: string }> };

export async function GET(request: Request, { params }: RouteContext) {
  const { mentorshipPlanId } = await params;
  return handleGetMaterials(request, mentorshipPlanId, CONFIG);
}

export async function POST(request: Request, { params }: RouteContext) {
  const { mentorshipPlanId } = await params;
  return handleUploadMaterial(request, mentorshipPlanId, CONFIG);
}

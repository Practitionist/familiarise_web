import { TExpertProfile } from "@/types/expert";
import { ApiResponse } from "../types";

export async function fetchExpertData(
  expertId: string,
): Promise<TExpertProfile> {
  try {
    const response = await fetch(`/api/user/consultants/${expertId}`, {
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch expert data: ${response.statusText}`);
    }
    const data: ApiResponse<TExpertProfile> = await response.json();
    return data.data;
  } catch (error) {
    console.error("Error fetching expert data:", error);
    throw error;
  }
}

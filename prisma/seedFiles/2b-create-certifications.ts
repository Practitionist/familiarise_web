import { faker } from "@faker-js/faker";
import prisma from "../../lib/prisma";
import { UserWithProfiles } from "./1a-create-users";
import {
  calendarDay,
  generateCertificationName,
  generateIssuingOrganization,
} from "./utils";

/**
 * Create certifications for experts
 * Should be called after users are created
 */
export async function createCertifications(
  experts: UserWithProfiles[],
): Promise<void> {
  console.log(`Creating certifications for ${experts.length} experts...`);

  for (const expert of experts) {
    if (!expert.expertProfile) continue;

    try {
      // Get domain for this expert
      const profile = await prisma.expertProfile.findUnique({
        where: { id: expert.expertProfile.id },
        include: { domain: true },
      });

      const domainName = profile?.domain?.name || "Technology";

      // Create 1-4 certifications per expert
      const numCerts = faker.number.int({ min: 1, max: 4 });

      for (let j = 0; j < numCerts; j++) {
        const certName = generateCertificationName(domainName);
        const issueDate = calendarDay(faker.date.past({ years: 5 }));
        const hasExpiry = faker.datatype.boolean({ probability: 0.4 });
        const expiryDate = hasExpiry
          ? new Date(
              Date.UTC(
                issueDate.getUTCFullYear() +
                  faker.number.int({ min: 2, max: 5 }),
                issueDate.getUTCMonth(),
                issueDate.getUTCDate(),
              ),
            )
          : null;

        await prisma.certification.create({
          data: {
            userId: expert.id,
            name: certName,
            issuingOrganization: generateIssuingOrganization(certName),
            issueDate,
            expiryDate,
            credentialId: faker.datatype.boolean({ probability: 0.7 })
              ? faker.string.alphanumeric(12).toUpperCase()
              : null,
            credentialUrl: faker.datatype.boolean({ probability: 0.5 })
              ? faker.internet.url()
              : null,
          },
        });
      }
    } catch (error) {
      console.error(
        `Failed to create certifications for expert ${expert.id}:`,
        error,
      );
    }
  }
  console.log("Finished creating certifications");
}

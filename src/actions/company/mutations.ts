"use server";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/db";
import { handleError } from "@/lib/utils";
import { canonicalizeEntityValue } from "@/lib/jobs/canonicalize";
import { AddCompanyFormSchema } from "@/models/addCompanyForm.schema";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "../shared";

const isValidImageUrl = (url: string): boolean => {
  if (!url) return true;
  if (url.startsWith("/")) return true;
  try {
    const urlObj = new URL(url);
    if (!["http:", "https:"].includes(urlObj.protocol)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

// Absolute http(s) only — an employer URL is never a bundled asset path.
const isValidHttpUrl = (url: string): boolean => {
  if (!url) return true;
  try {
    const urlObj = new URL(url);
    return ["http:", "https:"].includes(urlObj.protocol);
  } catch {
    return false;
  }
};

export const addCompany = async (
  data: z.infer<typeof AddCompanyFormSchema>,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    const { company, logoUrl, websiteUrl, careersUrl, industry } = data;

    // Validate image URL
    if (logoUrl && !isValidImageUrl(logoUrl)) {
      throw new Error(
        "Invalid logo URL. Only http and https protocols are allowed.",
      );
    }

    if (websiteUrl && !isValidHttpUrl(websiteUrl)) {
      throw new Error("Website must be a full http or https URL.");
    }
    if (careersUrl && !isValidHttpUrl(careersUrl)) {
      throw new Error("Careers page must be a full http or https URL.");
    }

    const value = canonicalizeEntityValue(company.trim(), { stripLegalSuffix: true });

    const companyExists = await prisma.company.findFirst({
      where: {
        value,
        createdBy: user.id,
      },
    });

    if (companyExists) {
      throw new Error("Company already exists!");
    }

    const res = await prisma.company.create({
      data: {
        createdBy: user.id,
        value,
        label: company,
        logoUrl,
        websiteUrl,
        careersUrl,
        industry,
      },
    });
    revalidatePath("/dashboard/myjobs", "page");
    return { success: true, data: res };
  } catch (error) {
    const msg = "Failed to create company.";
    return handleError(error, msg);
  }
};

export const updateCompany = async (
  data: z.infer<typeof AddCompanyFormSchema>,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    const { id, company, logoUrl, createdBy, websiteUrl, careersUrl, industry } =
      data;

    if (!id) {
      throw new Error("Company id is required");
    }

    // Validate image URL
    if (logoUrl && !isValidImageUrl(logoUrl)) {
      throw new Error(
        "Invalid logo URL. Only http and https protocols are allowed.",
      );
    }

    if (websiteUrl && !isValidHttpUrl(websiteUrl)) {
      throw new Error("Website must be a full http or https URL.");
    }
    if (careersUrl && !isValidHttpUrl(careersUrl)) {
      throw new Error("Careers page must be a full http or https URL.");
    }

    const existingCompany = await prisma.company.findFirst({
      where: {
        id,
        createdBy: user.id,
      },
    });

    if (!existingCompany) {
      throw new Error("Company not found");
    }

    const trimmedLabel = company.trim();

    // Only recompute the match key when the label actually changed. Some
    // rows (e.g. mock-seeded companies) intentionally hold a `value` that
    // isn't derivable from their label — recomputing on every save would
    // collide with an unrelated company sharing the same canonical label.
    let value = existingCompany.value;
    if (trimmedLabel !== existingCompany.label) {
      value = canonicalizeEntityValue(trimmedLabel, { stripLegalSuffix: true });

      const companyExists = await prisma.company.findFirst({
        where: {
          value,
          createdBy: user.id,
        },
      });

      if (companyExists && companyExists.id !== id) {
        throw new Error("Company already exists!");
      }
    }

    const res = await prisma.company.update({
      where: {
        id,
        createdBy: user.id,
      },
      data: {
        value,
        label: company,
        logoUrl,
        websiteUrl,
        careersUrl,
        industry,
      },
    });

    return { success: true, data: res };
  } catch (error) {
    const msg = "Failed to update company.";
    return handleError(error, msg);
  }
};

export const deleteCompanyById = async (
  companyId: string,
  confirmedCareerCount?: number,
): Promise<any | undefined> => {
  try {
    const user = await requireUser();

    if (!companyId || typeof companyId !== "string") throw new Error("Invalid company");
    return await prisma.$transaction((tx) =>
      deleteCompanyInTransaction(tx, user.id, companyId, confirmedCareerCount),
    );
  } catch (error) {
    const msg = "Failed to delete company.";
    return handleError(error, msg);
  }
};

async function deleteCompanyInTransaction(
  tx: Prisma.TransactionClient,
  userId: string,
  companyId: string,
  confirmedCareerCount?: number,
) {
  // WorkExperience has no userId, so ownership runs through the resume
  // chain. The null-section arm keeps unsectioned rows blocking deletion
  // rather than letting it fail later on the foreign key.
  const experiences = await tx.workExperience.count({
    where: {
      companyId,
      OR: [
        { ResumeSection: { Resume: { profile: { userId } } } },
        { resumeSectionId: null },
      ],
    },
  });
  if (experiences > 0) {
    throw new Error(
      `Company cannot be deleted due to its use in experience section of one of the resume! `,
    );
  }
  const jobs = await tx.job.count({
    where: {
      companyId,
      userId,
    },
  });
  if (jobs > 0) {
    throw new Error(
      `Company cannot be deleted due to ${jobs} number of associated jobs! `,
    );
  }
  // JobOpportunity.companyId and RecruitmentCampaign.companyId are
  // onDelete: Restrict — every surviving row blocks the delete, archived
  // ones included. These counts therefore ignore archivedAt and userId to
  // mirror the constraints, not the visible list.
  const [opportunities, campaigns] = await Promise.all([
    tx.jobOpportunity.count({ where: { companyId } }),
    tx.recruitmentCampaign.count({ where: { companyId } }),
  ]);
  if (opportunities > 0) {
    throw new Error(
      `Company cannot be deleted due to ${opportunities} associated job ${opportunities === 1 ? "opportunity" : "opportunities"}! `,
    );
  }
  if (campaigns > 0) {
    throw new Error(
      `Company cannot be deleted due to ${campaigns} associated recruitment ${campaigns === 1 ? "campaign" : "campaigns"}! `,
    );
  }
  // Contact.companyId and .workedAtCompanyId are optional relations, whose
  // Prisma default is SetNull — deleting would silently blank the employer
  // rather than fail. This guard is the only thing stopping it.
  const contacts = await tx.contact.count({
    where: {
      createdBy: userId,
      OR: [{ companyId }, { workedAtCompanyId: companyId }],
    },
  });
  if (contacts > 0) {
    throw new Error(
      `Company cannot be deleted due to ${contacts} associated contact${contacts === 1 ? "" : "s"}! `,
    );
  }
  // Include archived and foreign links in the guard. SetNull is safe
  // only after explicit confirmation of the current user's link count.
  const careerLinks =
    (await tx.careerInternshipDetail.count({ where: { companyId } })) +
    (await tx.careerEmploymentDetail.count({ where: { companyId } }));
  const blocked = {
    success: false,
    careerBlocked: true,
    message: "Review linked career records in the company list before deleting.",
  };
  if (careerLinks !== (confirmedCareerCount ?? 0)) return blocked;
  if (careerLinks > 0) {
    const owned = { companyId, materialItem: { userId } };
    const ownedCount =
      (await tx.careerInternshipDetail.count({ where: owned })) +
      (await tx.careerEmploymentDetail.count({ where: owned }));
    if (ownedCount !== careerLinks) return blocked;
    const company = await tx.company.findUniqueOrThrow({
      where: { id: companyId, createdBy: userId },
      select: { label: true },
    });
    const fillMissingName = {
      where: {
        ...owned,
        OR: [{ organizationName: null }, { organizationName: "" }],
      },
      data: { organizationName: company.label },
    };
    await tx.careerInternshipDetail.updateMany(fillMissingName);
    await tx.careerEmploymentDetail.updateMany(fillMissingName);
  }
  const res = await tx.company.delete({
    where: {
      id: companyId,
      createdBy: userId,
    },
  });
  return { res, success: true as const };
}

const companyRow = z.object({
  id: z.string().min(1),
  label: z.string(),
});
const batchSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("rename"),
    rows: z.array(companyRow.extend({ name: z.string().trim().min(1) })).min(1),
  }),
  z.object({
    action: z.literal("delete"),
    rows: z.array(companyRow.extend({ careerCount: z.number().int().nonnegative() })).min(1),
  }),
]);

export async function changeCompanies(input: z.input<typeof batchSchema>) {
  const user = await requireUser();
  const batch = batchSchema.parse(input);
  let failedId = "";
  try {
    await prisma.$transaction(async (tx) => {
      for (const row of batch.rows) {
        failedId = row.id;
        const where = { id: row.id, createdBy: user.id, label: row.label };
        if ("name" in row) {
          // Match the single-company rename key. The database enforces
          // uniqueness per owner, including collisions within this batch.
          if (row.name === row.label) continue;
          await tx.company.update({
            where,
            data: {
              label: row.name,
              value: canonicalizeEntityValue(row.name, { stripLegalSuffix: true }),
            },
          });
        } else {
          await tx.company.findUniqueOrThrow({ where, select: { id: true } });
          const result = await deleteCompanyInTransaction(tx, user.id, row.id, row.careerCount);
          if (!result.success) throw new Error("Company links changed");
        }
      }
    });
    return { success: true as const };
  } catch (error) {
    return {
      success: false as const,
      failedId,
      duplicate: error instanceof Error && "code" in error && error.code === "P2002",
    };
  }
}

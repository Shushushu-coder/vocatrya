import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { sha256Utf8 } from "./hash";
import { defaultResumeLayoutConfig, mergeResumeLayoutConfig, serializeResumeLayoutConfig } from "./resumeLayoutConfig";
import {
  buildResumeItemMetaFromMaterial,
  parseResumeItemMetaSnapshot,
  resumeItemMetaMirrorTitle,
  serializeResumeItemMetaSnapshot,
  splitMaterialNotesIntoBullets,
  type ResumeItemMetaSnapshot,
} from "./resumeItemMeta";
import type { Prisma, PrismaClient } from "@prisma/client";
import { CareerRuntimeError } from "./errors";
import { EVIDENCE_STATUS, RESUME_VERSION_STATUS } from "./identities";
import {
  RESUME_EXPRESSION_KIND,
  RESUME_EXPRESSION_KINDS,
  RESUME_SECTION_ITEM_KIND,
  RESUME_SECTION_ITEM_KINDS,
  RESUME_SECTION_SYSTEM_KINDS,
  VERSION_NUMBER_UNIQUE_RETRY,
} from "./resumeVariantConstants";
import { parseResumeHeaderSnapshot, sanitizeResumeHeaderSnapshot, serializeResumeHeaderSnapshot } from "./resumeHeaderSnapshot";
import { assertResumeV1Writable } from "./capabilities";
import { removeResumeArtifactBytesAfterCommit } from "./resumeArtifactService";
import { diffResumeVersions } from "./resumeVersionDiff";

const artifactCleanupStorage = new AsyncLocalStorage<string[]>();

/**
 * Wraps an outer transaction (e.g. checkpointConversationTool) so any orphaned
 * resume artifact keys recorded by ResumeVariantService inside that transaction
 * are deleted from disk only after the outer transaction commits.
 */
export async function runWithResumeArtifactCleanupAfterCommit<T>(
  operation: () => Promise<T>,
  uploadsRoot?: string,
): Promise<T> {
  const storageKeys: string[] = [];
  const result = await artifactCleanupStorage.run(storageKeys, operation);
  await removeResumeArtifactBytesAfterCommit(storageKeys, uploadsRoot);
  return result;
}

const IMMUTABLE = new Set<string>([
  RESUME_VERSION_STATUS.FROZEN,
  RESUME_VERSION_STATUS.SUBMITTED,
  RESUME_VERSION_STATUS.ARCHIVED,
]);

const SUBMITTABLE_STATUSES = new Set<string>([
  RESUME_VERSION_STATUS.DRAFT,
  RESUME_VERSION_STATUS.FROZEN,
  RESUME_VERSION_STATUS.SUBMITTED,
]);

const MATERIAL_DETAIL_INCLUDE = {
  internshipDetail: true,
  employmentDetail: true,
  projectDetail: true,
  researchDetail: true,
  publicationDetail: true,
  competitionDetail: true,
  campusActivityDetail: true,
  educationDetail: true,
  awardDetail: true,
  skillDetail: { include: { tag: { select: { label: true } } } },
  certificationDetail: true,
  customDetail: true,
  languageDetail: true,
} satisfies Prisma.CareerMaterialItemInclude;

type CareerMaterialWithDetails = Prisma.CareerMaterialItemGetPayload<{
  include: typeof MATERIAL_DETAIL_INCLUDE;
}>;

function newVersionLayoutConfig(): string {
  return serializeResumeLayoutConfig(null, defaultResumeLayoutConfig());
}

type HeaderFields = {
  locale?: string | null;
  headerSnapshot?: string | null;
  layoutConfig?: string | null;
};

/** Prisma `@@unique([resumeVariantId, versionNumber])` on ResumeVariantVersion. */
const VERSION_NUMBER_UNIQUE_FIELDS = ["resumeVariantId", "versionNumber"] as const;
const VERSION_NUMBER_UNIQUE_INDEX =
  "ResumeVariantVersion_resumeVariantId_versionNumber_key";

function isVersionNumberUniqueTarget(target: unknown): boolean {
  if (typeof target === "string") {
    return target === VERSION_NUMBER_UNIQUE_INDEX;
  }
  if (!Array.isArray(target) || target.length === 0) {
    return false;
  }
  if (target.some((part) => typeof part !== "string")) {
    return false;
  }
  if (target.length === 1) {
    return target[0] === VERSION_NUMBER_UNIQUE_INDEX;
  }
  if (target.length !== VERSION_NUMBER_UNIQUE_FIELDS.length) {
    return false;
  }
  const fields = new Set(target);
  if (fields.size !== VERSION_NUMBER_UNIQUE_FIELDS.length) {
    return false;
  }
  return VERSION_NUMBER_UNIQUE_FIELDS.every((field) => fields.has(field));
}

export function isResumeVersionNumberConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (!("code" in error) || (error as { code?: unknown }).code !== "P2002") {
    return false;
  }
  const meta = "meta" in error ? (error as { meta?: unknown }).meta : undefined;
  if (!meta || typeof meta !== "object") return false;
  return isVersionNumberUniqueTarget((meta as { target?: unknown }).target);
}

function optionalTrimmed(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export class ResumeVariantService {
  constructor(
    private readonly db: PrismaClient,
    private readonly userId: string,
    private readonly env?: NodeJS.ProcessEnv,
    private readonly uploadsRoot?: string,
  ) {}

  private async gate(): Promise<void> {
    await assertResumeV1Writable(this.db, this.env);
  }

  /**
   * Executes inside a new Prisma transaction when backed by a full PrismaClient,
   * or reuses the current transaction client when callers already own an outer
   * transaction (e.g. agent checkpointConversationTool).
   */
  private runTransaction<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { timeout?: number },
  ): Promise<T> {
    const maybeClient = this.db as Partial<PrismaClient>;
    if (typeof maybeClient.$transaction === "function") {
      return options
        ? maybeClient.$transaction(operation, options)
        : maybeClient.$transaction(operation);
    }
    return operation(this.db as unknown as Prisma.TransactionClient);
  }

  async createVariant(input: {
    name: string;
    targetJobOpportunityId?: string | null;
    headerSnapshot?: string | null;
    seedDefaultSections?: boolean;
    createdVia?: "USER" | "AGENT";
  }) {
    await this.gate();
    const name = input.name.trim();
    if (!name) {
      throw new CareerRuntimeError(
        "VARIANT_NAME_REQUIRED",
        "Resume variant name is required",
      );
    }
    const targetJobOpportunityId = await this.requireOwnedTargetJob(
      input.targetJobOpportunityId,
    );
    const headerSnapshot = sanitizeResumeHeaderSnapshot(input.headerSnapshot);

    return this.runTransaction(async (tx) => {
      const variant = await tx.resumeVariant.create({
        data: {
          userId: this.userId,
          name,
          targetJobOpportunityId,
        },
      });
      const version = await tx.resumeVariantVersion.create({
        data: {
          resumeVariantId: variant.id,
          versionNumber: 1,
          status: RESUME_VERSION_STATUS.DRAFT,
          createdVia: input.createdVia ?? "USER",
          headerSnapshot,
          layoutConfig: newVersionLayoutConfig(),
        },
      });
      if (input.seedDefaultSections === true) {
        const defaults = [
          ["教育经历", "EDUCATION"],
          ["实习经历", "EXPERIENCE"],
          ["项目经历", "PROJECTS"],
          ["专业技能", "SKILLS"],
        ] as const;
        let educationSectionId: string | null = null;
        for (const [index, [title, systemKind]] of defaults.entries()) {
          const section = await tx.resumeVariantSection.create({
            data: {
              resumeVariantVersionId: version.id,
              originRefId: randomUUID(),
              title,
              systemKind,
              sortOrder: index,
            },
          });
          if (systemKind === "EDUCATION") educationSectionId = section.id;
        }
        if (educationSectionId) await this.seedEducationItemsInTransaction(tx, educationSectionId);
      }
      return tx.resumeVariant.update({
        where: { id: variant.id },
        data: { currentVersionId: version.id },
        include: { currentVersion: true, versions: true },
      });
    });
  }

  /** Import owns facts/sections through populate; all version writes remain here. */
  async createImportedDraft(input: {
    id: string; name: string; resolvedConnectionId: string; resolvedModel: string;
    managedAiProvenance?: string | null;
  }, populate: (tx: Prisma.TransactionClient, versionId: string) => Promise<string | null>) {
    await this.gate();
    const name = input.name.trim();
    if (!name) throw new CareerRuntimeError("VARIANT_NAME_REQUIRED", "Resume variant name is required");
    return this.runTransaction(async (tx) => {
      const variant = await tx.resumeVariant.create({ data: { id: input.id, userId: this.userId, name } });
      const version = await tx.resumeVariantVersion.create({ data: {
        resumeVariantId: variant.id, versionNumber: 1, status: RESUME_VERSION_STATUS.DRAFT,
        createdVia: "IMPORT", resolvedConnectionId: input.resolvedConnectionId, resolvedModel: input.resolvedModel,
        managedAiProvenance: input.managedAiProvenance ?? null,
        layoutConfig: newVersionLayoutConfig(),
      } });
      const headerSnapshot = sanitizeResumeHeaderSnapshot(await populate(tx, version.id));
      await tx.resumeVariantVersion.update({ where: { id: version.id }, data: { headerSnapshot } });
      return tx.resumeVariant.update({ where: { id: variant.id }, data: { currentVersionId: version.id } });
    }, { timeout: 30000 });
  }

  async listVariants(options: { includeArchived?: boolean } = {}) {
    await this.gate();
    const user = await this.db.user.findUnique({
      where: { id: this.userId },
      select: { defaultResumeVariantId: true },
    });
    const rows = await this.db.resumeVariant.findMany({
      where: { userId: this.userId, ...(options.includeArchived ? {} : { archivedAt: null }) },
      orderBy: [{ updatedAt: "desc" }, { name: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        targetJobOpportunityId: true,
        archivedAt: true,
        updatedAt: true,
        targetJobOpportunity: { select: { id: true, title: true } },
        currentVersion: {
          select: {
            id: true,
            versionNumber: true,
            status: true,
            frozenAt: true,
          },
        },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      targetJobOpportunityId: row.targetJobOpportunityId,
      targetJobTitle: row.targetJobOpportunity?.title ?? null,
      archivedAt: row.archivedAt,
      isDefault: row.id === user?.defaultResumeVariantId,
      updatedAt: row.updatedAt,
      currentVersion: row.currentVersion,
    }));
  }

  async getVariant(variantId: string) {
    await this.gate();
    const variant = await this.db.resumeVariant.findFirst({
      where: { id: variantId, userId: this.userId },
      select: {
        id: true,
        name: true,
        targetJobOpportunityId: true,
        archivedAt: true,
        updatedAt: true,
        currentVersionId: true,
        targetJobOpportunity: { select: { id: true, title: true } },
        currentVersion: {
          select: {
            id: true,
            versionNumber: true,
            status: true,
            frozenAt: true,
          },
        },
      },
    });
    if (!variant) {
      throw new CareerRuntimeError("VARIANT_NOT_FOUND", "Resume variant not found");
    }
    return {
      id: variant.id,
      name: variant.name,
      targetJobOpportunityId: variant.targetJobOpportunityId,
      targetJobTitle: variant.targetJobOpportunity?.title ?? null,
      archivedAt: variant.archivedAt,
      updatedAt: variant.updatedAt,
      currentVersionId: variant.currentVersionId,
      currentVersion: variant.currentVersion,
    };
  }

  async renameVariant(variantId: string, name: string) {
    await this.gate();
    const variant = await this.requireOwnedVariant(variantId);
    this.assertNotArchived(variant.archivedAt);
    const trimmed = name.trim();
    if (!trimmed) {
      throw new CareerRuntimeError(
        "VARIANT_NAME_REQUIRED",
        "Resume variant name is required",
      );
    }
    return this.db.resumeVariant.update({
      where: { id: variant.id },
      data: { name: trimmed },
    });
  }

  async archiveVariant(variantId: string) {
    await this.gate();
    const variant = await this.requireOwnedVariant(variantId);
    if (variant.archivedAt) {
      return variant;
    }
    return this.runTransaction(async (tx) => {
      const archived = await tx.resumeVariant.update({
        where: { id: variant.id },
        data: { archivedAt: new Date() },
      });
      await tx.user.updateMany({
        where: { id: this.userId, defaultResumeVariantId: variant.id },
        data: { defaultResumeVariantId: null },
      });
      return archived;
    });
  }

  async unarchiveVariant(variantId: string) {
    await this.gate();
    const variant = await this.requireOwnedVariant(variantId);
    if (!variant.archivedAt) return variant;
    return this.db.resumeVariant.update({
      where: { id: variant.id },
      data: { archivedAt: null },
    });
  }

  async setDefaultVariant(variantId: string) {
    await this.gate();
    const variant = await this.requireOwnedVariant(variantId);
    this.assertNotArchived(variant.archivedAt);
    await this.db.user.update({
      where: { id: this.userId },
      data: { defaultResumeVariantId: variant.id },
    });
    return { id: variant.id, isDefault: true };
  }

  async clearDefaultVariant() {
    await this.gate();
    await this.db.user.update({
      where: { id: this.userId },
      data: { defaultResumeVariantId: null },
    });
    return { id: null, isDefault: false };
  }

  async listVariantVersions(variantId: string) {
    await this.gate();
    const variant = await this.requireOwnedVariant(variantId);
    const versions = await this.db.resumeVariantVersion.findMany({
      where: { resumeVariantId: variant.id },
      orderBy: [{ versionNumber: "asc" }, { id: "asc" }],
      select: {
        id: true,
        versionNumber: true,
        status: true,
        frozenAt: true,
        label: true,
        createdAt: true,
        parentVersionId: true,
      },
    });
    return versions.map((version) => ({
      ...version,
      currentVersion: version.id === variant.currentVersionId,
    }));
  }

  async listSubmittableVersions(input: { jobOpportunityId?: string | null } = {}) {
    await this.gate();
    const user = await this.db.user.findUnique({
      where: { id: this.userId },
      select: { defaultResumeVariantId: true },
    });
    const variants = await this.db.resumeVariant.findMany({
      where: { userId: this.userId, archivedAt: null },
      orderBy: [{ updatedAt: "desc" }, { name: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        targetJobOpportunityId: true,
        currentVersionId: true,
        updatedAt: true,
        versions: {
          where: {
            status: {
              in: [
                RESUME_VERSION_STATUS.DRAFT,
                RESUME_VERSION_STATUS.FROZEN,
                RESUME_VERSION_STATUS.SUBMITTED,
              ],
            },
          },
          orderBy: [{ versionNumber: "desc" }, { id: "asc" }],
          select: {
            id: true,
            versionNumber: true,
            status: true,
            frozenAt: true,
            createdAt: true,
            label: true,
            _count: { select: { sections: true } },
          },
        },
      },
    });
    const jobOpportunityId = input.jobOpportunityId ?? null;
    return variants
      .filter((variant) => variant.versions.length > 0)
      .map((variant) => ({
        id: variant.id,
        name: variant.name,
        targetJobOpportunityId: variant.targetJobOpportunityId,
        currentVersionId: variant.currentVersionId,
        updatedAt: variant.updatedAt,
        isDefault: variant.id === user?.defaultResumeVariantId,
        versions: variant.versions.map(({ _count, ...version }) => ({
          ...version,
          sectionCount: _count.sections,
          currentVersion: version.id === variant.currentVersionId,
        })),
      }))
      .sort((a, b) => {
        const rank = (variant: typeof a) =>
          jobOpportunityId && variant.targetJobOpportunityId === jobOpportunityId
            ? 0
            : variant.isDefault
              ? 1
              : 2;
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff;
        const timeDiff = new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
        if (timeDiff !== 0) return timeDiff;
        const nameDiff = a.name.localeCompare(b.name);
        return nameDiff !== 0 ? nameDiff : a.id.localeCompare(b.id);
      });
  }

  async getVersion(versionId: string) {
    await this.gate();
    const version = await this.db.resumeVariantVersion.findFirst({
      where: {
        id: versionId,
        resumeVariant: { userId: this.userId },
      },
      include: {
        resumeVariant: {
          select: {
            id: true,
            name: true,
            archivedAt: true,
            currentVersionId: true,
          },
        },
        submittedAttempts: { select: { id: true }, take: 1 },
        sections: {
          orderBy: { sortOrder: "asc" },
          include: {
            items: {
              orderBy: { sortOrder: "asc" },
              include: {
                careerMaterialItem: {
                  select: {
                    id: true,
                    title: true,
                    type: true,
                    archivedAt: true,
                  },
                },
                expressions: {
                  orderBy: { sortOrder: "asc" },
                  include: {
                    evidenceLinks: { orderBy: { createdAt: "asc" } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!version) {
      throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
    }
    return version;
  }

  async resolveWorkspaceVersion(variantId: string, versionId: string) {
    await this.gate();
    const variant = await this.requireOwnedVariant(variantId);
    const version = await this.requireOwnedVersion(versionId);
    if (version.resumeVariant.id !== variant.id) {
      throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
    }
    return { variantId: variant.id, versionId: version.id };
  }

  async updateDraft(versionId: string, fields: HeaderFields) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: versionId });
      await this.requireOwnedEditableVersion(versionId, tx);
      return tx.resumeVariantVersion.update({
        where: { id: versionId },
        data: this.sanitizeDraftFields(fields),
      });
    });
  }

  async updateHeaderSnapshot(
    versionId: string,
    header: {
      fullName?: string | null;
      headline?: string | null;
      email?: string | null;
      phone?: string | null;
      address?: string | null;
      links?: unknown;
      targetRole?: string | null;
      wechatId?: string | null;
      currentCity?: string | null;
      graduationCohort?: string | null;
    },
  ) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: versionId });
      await this.requireOwnedEditableVersion(versionId, tx);
      const headerSnapshot = sanitizeResumeHeaderSnapshot(
        JSON.stringify({
          fullName: header.fullName ?? null,
          headline: header.headline ?? null,
          email: header.email ?? null,
          phone: header.phone ?? null,
          address: header.address ?? null,
          links: header.links ?? [],
          targetRole: header.targetRole ?? null,
          wechatId: header.wechatId ?? null,
          currentCity: header.currentCity ?? null,
          graduationCohort: header.graduationCohort ?? null,
        }),
      );
      return tx.resumeVariantVersion.update({
        where: { id: versionId },
        data: { headerSnapshot },
      });
    });
  }

  /** Copy only non-sensitive profile/preference fields into the resume header; blank source values never erase manual edits. */
  async syncHeaderSnapshotFromProfile(versionId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: versionId });
      const version = await this.requireOwnedEditableVersion(versionId, tx);
      const [profile, preference] = await Promise.all([
        tx.candidateProfile.findUnique({ where: { userId: this.userId } }),
        tx.jobSearchPreference.findUnique({ where: { userId: this.userId } }),
      ]);
      const current = parseResumeHeaderSnapshot(version.headerSnapshot);
      const incoming = parseResumeHeaderSnapshot(JSON.stringify({
        fullName: profile?.fullName ?? null,
        headline: profile?.headline ?? null,
        email: profile?.email ?? null,
        phone: profile?.phone ?? null,
        address: profile?.address ?? null,
        links: profile?.linksData ?? null,
        targetRole: preference?.targetRoles ?? null,
        wechatId: profile?.wechatId ?? null,
        currentCity: profile?.currentCity ?? null,
        graduationCohort: profile?.graduationCohort ?? null,
      }));
      const merged = {
        fullName: incoming.fullName ?? current.fullName,
        headline: incoming.headline ?? current.headline,
        email: incoming.email ?? current.email,
        phone: incoming.phone ?? current.phone,
        address: incoming.address ?? current.address,
        links: incoming.links.length ? incoming.links : current.links,
        targetRole: incoming.targetRole ?? current.targetRole,
        wechatId: incoming.wechatId ?? current.wechatId,
        currentCity: incoming.currentCity ?? current.currentCity,
        graduationCohort: incoming.graduationCohort ?? current.graduationCohort,
      };
      return tx.resumeVariantVersion.update({
        where: { id: versionId },
        data: { headerSnapshot: serializeResumeHeaderSnapshot(merged) },
      });
    });
  }

  async setHidden(kind: "section" | "item" | "expression", id: string, hidden: boolean) {
    await this.gate();
    if (typeof hidden !== "boolean" || !["section", "item", "expression"].includes(kind)) {
      throw new CareerRuntimeError("INVALID_INPUT", "Invalid visibility input");
    }
    return this.withArtifactCleanup(async (tx) => {
      const target = kind === "section" ? { sections: { some: { id } } }
        : kind === "item" ? { sections: { some: { items: { some: { id } } } } }
        : { sections: { some: { items: { some: { expressions: { some: { id } } } } } } };
      await this.guardDraftMutationInTransaction(tx, target);
      const data = { hiddenAt: hidden ? new Date() : null };
      if (kind === "section") return tx.resumeVariantSection.update({ where: { id }, data });
      if (kind === "item") return tx.resumeVariantSectionItem.update({ where: { id }, data });
      return tx.resumeExpression.update({ where: { id }, data });
    });
  }

  async updateLayout(versionId: string, input: unknown) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: versionId });
      const version = await this.requireOwnedEditableVersion(versionId, tx);
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new CareerRuntimeError("INVALID_INPUT", "Invalid layout config");
      }
      const merged = mergeResumeLayoutConfig(version.layoutConfig, input as Parameters<typeof mergeResumeLayoutConfig>[1]);
      return tx.resumeVariantVersion.update({ where: { id: versionId },
        data: { layoutConfig: merged.raw } });
    });
  }

  async updateTargetJob(versionId: string, jobId: string | null) {
    await this.gate();
    return this.runTransaction(async (tx) => {
      const version = await this.requireOwnedVersion(versionId, tx);
      this.assertNotArchived(version.resumeVariant.archivedAt);
      // Target belongs to the variant; changing it never mutates frozen version content.
      if (jobId) {
        const job = await tx.jobOpportunity.findFirst({ where: { id: jobId, userId: this.userId, archivedAt: null }, select: { id: true } });
        if (!job) throw new CareerRuntimeError("TARGET_JOB_NOT_FOUND", "Target job not found");
      }
      const changed = await tx.resumeVariant.updateMany({ where: { id: version.resumeVariant.id, userId: this.userId, archivedAt: null }, data: { targetJobOpportunityId: jobId } });
      if (changed.count !== 1) throw new CareerRuntimeError("VARIANT_ARCHIVED", "Resume variant changed concurrently");
      return tx.resumeVariant.findUniqueOrThrow({ where: { id: version.resumeVariant.id } });
    });
  }

  async syncMaterialTitle(itemId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: itemId } } } } });
      const item = await this.requireOwnedEditableItem(itemId, tx);
      if (!item.careerMaterialItemId) throw new CareerRuntimeError("MATERIAL_NOT_FOUND", "No linked material");
      const material = await this.requireOwnedActiveMaterial(item.careerMaterialItemId, tx);
      const meta = buildResumeItemMetaFromMaterial(material);
      return tx.resumeVariantSectionItem.update({ where: { id: item.id }, data: {
        materialTitleSnapshot: resumeItemMetaMirrorTitle(meta) ?? material.title,
        itemMetaSnapshot: serializeResumeItemMetaSnapshot(meta),
      } });
    });
  }

  /** Attach material and seed evidence snapshots atomically under the draft write lock. */
  async attachMaterialToSection(sectionId: string, materialId: string, evidenceId?: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { id: sectionId } } });
      const section = await this.requireOwnedEditableSection(sectionId, tx);
      const material = await this.requireOwnedActiveMaterial(materialId, tx);
      const existing = await tx.resumeVariantSectionItem.findFirst({ where: { resumeVariantSectionId: section.id, careerMaterialItemId: material.id } });
      if (existing && !evidenceId) throw new CareerRuntimeError("MATERIAL_ALREADY_IN_SECTION", "Material already in section");
      const evidence = await tx.careerEvidence.findMany({ where: { materialItemId: material.id, archivedAt: null, ...(evidenceId ? { id: evidenceId } : {}) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      if (evidenceId && evidence.length !== 1) throw new CareerRuntimeError("EVIDENCE_NOT_FOUND", "Evidence not found");
      const item = existing ?? await this.createMaterialBackedItemInTransaction(tx, section.id, material);
      if (evidence.length) {
        for (const row of evidence) await this.seedEvidence(tx, item.id, row);
      } else {
        await this.seedNotesFallbackInTransaction(tx, item.id, material);
      }
      return item;
    });
  }

  async addEvidenceAsExpression(itemId: string, evidenceId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: itemId } } } } });
      const item = await this.requireOwnedEditableItem(itemId, tx);
      if (!item.careerMaterialItemId) throw new CareerRuntimeError("MATERIAL_NOT_FOUND", "No linked material");
      await this.requireOwnedActiveMaterial(item.careerMaterialItemId, tx);
      const evidence = await tx.careerEvidence.findFirst({ where: { id: evidenceId, materialItemId: item.careerMaterialItemId, archivedAt: null } });
      if (!evidence) throw new CareerRuntimeError("EVIDENCE_NOT_FOUND", "Evidence not found");
      return this.seedEvidence(tx, item.id, evidence);
    });
  }

  private async seedEvidence(tx: Prisma.TransactionClient, itemId: string, evidence: { id: string; content: string; updatedAt: Date }) {
    const duplicate = await tx.resumeExpression.findFirst({ where: { resumeVariantSectionItemId: itemId, evidenceLinks: { some: { careerEvidenceId: evidence.id } } } });
    if (duplicate) return duplicate;
    return tx.resumeExpression.create({ data: {
      resumeVariantSectionItemId: itemId, originRefId: randomUUID(), kind: "BULLET", content: evidence.content,
      evidenceStatus: EVIDENCE_STATUS.LINKED, sortOrder: await this.nextSortOrder("resumeExpression", { resumeVariantSectionItemId: itemId }, tx),
      evidenceLinks: { create: { careerEvidenceId: evidence.id, evidenceContentSnapshot: evidence.content,
        evidenceHashSnapshot: sha256Utf8(evidence.content), evidenceUpdatedAtSnapshot: evidence.updatedAt } },
    } });
  }

  private async seedNotesFallbackInTransaction(tx: Prisma.TransactionClient, itemId: string, material: { notes?: string | null }) {
    for (const content of splitMaterialNotesIntoBullets(material.notes)) {
      await tx.resumeExpression.create({ data: {
        resumeVariantSectionItemId: itemId,
        originRefId: randomUUID(),
        kind: RESUME_EXPRESSION_KIND.BULLET,
        content,
        evidenceStatus: EVIDENCE_STATUS.UNLINKED,
        sortOrder: await this.nextSortOrder("resumeExpression", { resumeVariantSectionItemId: itemId }, tx),
      } });
    }
  }

  private async createMaterialBackedItemInTransaction(
    tx: Prisma.TransactionClient,
    sectionId: string,
    material: CareerMaterialWithDetails,
  ) {
    const meta = buildResumeItemMetaFromMaterial(material);
    return tx.resumeVariantSectionItem.create({ data: {
      resumeVariantSectionId: sectionId,
      careerMaterialItemId: material.id,
      materialTitleSnapshot: resumeItemMetaMirrorTitle(meta) ?? material.title,
      itemMetaSnapshot: serializeResumeItemMetaSnapshot(meta),
      originRefId: randomUUID(),
      itemKind: RESUME_SECTION_ITEM_KINDS.has(material.type) ? material.type : RESUME_SECTION_ITEM_KIND.CUSTOM,
      sortOrder: await this.nextSortOrder("resumeVariantSectionItem", { resumeVariantSectionId: sectionId }, tx),
    } });
  }

  private async seedEducationItemsInTransaction(tx: Prisma.TransactionClient, sectionId: string) {
    const materials = await tx.careerMaterialItem.findMany({
      where: { userId: this.userId, type: "EDUCATION", archivedAt: null },
      include: MATERIAL_DETAIL_INCLUDE,
      orderBy: [{ startDate: "desc" }, { title: "asc" }, { id: "asc" }],
    });
    for (const material of materials) {
      await this.createMaterialBackedItemInTransaction(tx, sectionId, material);
    }
  }

  /** Manual education-library sync: update rows by material id and append missing education entries; manual rows and bullets are untouched. */
  async syncEducationSection(sectionId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { id: sectionId } } }, "SECTION_NOT_FOUND");
      const section = await this.requireOwnedEditableSection(sectionId, tx);
      if (section.systemKind !== "EDUCATION") {
        throw new CareerRuntimeError("SECTION_NOT_EDUCATION", "Only an education section can sync education materials");
      }
      const materials = await tx.careerMaterialItem.findMany({
        where: { userId: this.userId, type: "EDUCATION", archivedAt: null },
        include: MATERIAL_DETAIL_INCLUDE,
        orderBy: [{ startDate: "desc" }, { title: "asc" }, { id: "asc" }],
      });
      const linked = await tx.resumeVariantSectionItem.findMany({
        where: { resumeVariantSectionId: section.id, careerMaterialItemId: { not: null } },
      });
      const byMaterialId = new Map(linked.map((item) => [item.careerMaterialItemId, item]));
      for (const material of materials) {
        const meta = buildResumeItemMetaFromMaterial(material);
        const data = {
          materialTitleSnapshot: resumeItemMetaMirrorTitle(meta) ?? material.title,
          itemMetaSnapshot: serializeResumeItemMetaSnapshot(meta),
          itemKind: RESUME_SECTION_ITEM_KIND.EDUCATION,
        };
        const existing = byMaterialId.get(material.id);
        if (existing) {
          await tx.resumeVariantSectionItem.update({ where: { id: existing.id }, data });
        } else {
          await this.createMaterialBackedItemInTransaction(tx, section.id, material);
        }
      }
      return tx.resumeVariantSectionItem.findMany({
        where: { resumeVariantSectionId: section.id },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      });
    });
  }

  async freeze(versionId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: versionId });
      const changed = await tx.resumeVariantVersion.updateMany({
        where: { id: versionId, status: RESUME_VERSION_STATUS.DRAFT },
        data: { status: RESUME_VERSION_STATUS.FROZEN },
      });
      if (changed.count !== 1) throw new CareerRuntimeError("VERSION_IMMUTABLE", "Only a draft can be frozen");
      await tx.resumeVariantVersion.updateMany({ where: { id: versionId, frozenAt: null }, data: { frozenAt: new Date() } });
      return this.requireOwnedVersion(versionId, tx);
    });
  }

  /**
   * Status is adjustable for DRAFT, FROZEN, and SUBMITTED. Returning to DRAFT
   * does not rewrite content and keeps frozenAt. Content writes stay blocked
   * until the version is a draft again. A version cited by an application cannot
   * change status.
   */
  async setStatus(versionId: string, status: "DRAFT" | "FROZEN" | "SUBMITTED") {
    await this.gate();
    return this.runTransaction(async (tx) => {
      const version = await this.requireOwnedVersion(versionId, tx);
      this.assertNotArchived(version.resumeVariant.archivedAt);
      if (version.status === status) return version;
      if (version.status === RESUME_VERSION_STATUS.ARCHIVED) {
        throw new CareerRuntimeError("VERSION_IMMUTABLE", "Archived version status cannot change");
      }
      if (await this.isSubmittedReference(versionId, tx)) {
        throw new CareerRuntimeError("SUBMITTED_RESUME_PROVENANCE", "Versions referenced by an application cannot change status");
      }
      if (status === RESUME_VERSION_STATUS.DRAFT) {
        throw new CareerRuntimeError("VERSION_IMMUTABLE", "Frozen snapshots cannot become drafts in place");
      }
      if (status === RESUME_VERSION_STATUS.SUBMITTED) return this.markSubmittedInTransaction(tx, versionId);
      const changed = await tx.resumeVariantVersion.updateMany({
        where: { id: versionId, status: version.status },
        data: {
          status,
          ...(status === RESUME_VERSION_STATUS.FROZEN && version.status === RESUME_VERSION_STATUS.DRAFT && version.frozenAt === null
            ? { frozenAt: new Date() }
            : {}),
        },
      });
      if (changed.count !== 1) throw new CareerRuntimeError("VERSION_IMMUTABLE", "Resume version changed concurrently");
      return this.requireOwnedVersion(versionId, tx);
    });
  }

  /** Deletes a version with no submission provenance or deep-match references. */
  async deleteVersion(versionId: string) {
    await this.gate();
    return this.runTransaction(async (tx) => {
      const version = await this.requireOwnedVersion(versionId, tx);
      this.assertNotArchived(version.resumeVariant.archivedAt);
      if (await this.isSubmittedReference(versionId, tx)) {
        throw new CareerRuntimeError("SUBMITTED_RESUME_PROVENANCE", "Versions referenced by an application cannot be deleted");
      }
      const deepMatch = await tx.matchAnalysis.findFirst({
        where: { resumeVariantVersionId: versionId },
        select: { id: true },
      });
      if (deepMatch) {
        throw new CareerRuntimeError("VERSION_REFERENCED", "This version is referenced by a match analysis and cannot be deleted");
      }
      const children = await tx.resumeVariantVersion.findMany({
        where: { parentVersionId: versionId },
        select: { id: true },
      });
      for (const child of children) {
        await tx.resumeVariantVersion.update({
          where: { id: child.id },
          data: { parentVersionId: child.id === version.parentVersionId ? null : version.parentVersionId },
        });
      }
      await tx.matchEvidenceLink.updateMany({
        where: { resumeExpression: { sectionItem: { section: { resumeVariantVersionId: versionId } } } },
        data: { resumeExpressionId: null },
      });
      let nextVersionId = version.resumeVariant.currentVersionId === versionId ? null : version.resumeVariant.currentVersionId;
      if (version.resumeVariant.currentVersionId === versionId) {
        const sibling = await tx.resumeVariantVersion.findFirst({
          where: { resumeVariantId: version.resumeVariant.id, id: { not: versionId } },
          orderBy: [{ versionNumber: "desc" }, { id: "asc" }],
          select: { id: true },
        });
        nextVersionId = sibling?.id ?? null;
        await tx.resumeVariant.update({
          where: { id: version.resumeVariant.id },
          data: { currentVersionId: nextVersionId },
        });
      }
      // Artifact rows cascade with the version; their storage keys are returned
      // so the caller can remove the orphaned export bytes after commit.
      const artifacts = await tx.resumeArtifact.findMany({
        where: { resumeVariantVersionId: versionId },
        select: { storageKey: true },
      });
      await tx.resumeVariantVersion.delete({ where: { id: versionId } });
      return {
        id: versionId,
        resumeVariantId: version.resumeVariant.id,
        nextVersionId,
        artifactStorageKeys: artifacts.map((artifact) => artifact.storageKey),
      };
    });
  }

  async markSubmitted(versionId: string) {
    await this.gate();
    return this.runTransaction((tx) => this.markSubmittedInTransaction(tx, versionId));
  }

  async markSubmittedInTransaction(tx: Prisma.TransactionClient, versionId: string) {
    const locked = await tx.resumeVariantVersion.updateMany({
      where: { id: versionId, status: { in: ["DRAFT", "FROZEN", "SUBMITTED"] },
        resumeVariant: { userId: this.userId, archivedAt: null } },
      data: { id: versionId },
    });
    if (locked.count !== 1) throw new CareerRuntimeError("VERSION_IMMUTABLE", "Resume version cannot be submitted");
    const version = await this.requireOwnedVersion(versionId, tx);
    if (version.status === RESUME_VERSION_STATUS.SUBMITTED) return version;
    const changed = await tx.resumeVariantVersion.updateMany({
      where: { id: versionId, status: version.status },
      data: {
        status: RESUME_VERSION_STATUS.SUBMITTED,
        // Only a new DRAFT transition establishes a freeze timestamp. Even a
        // historical null on FROZEN must be preserved rather than invented.
        ...(version.status === RESUME_VERSION_STATUS.DRAFT && version.frozenAt === null ? { frozenAt: new Date() } : {}),
      },
    });
    if (changed.count !== 1) throw new CareerRuntimeError("VERSION_IMMUTABLE", "Resume version changed concurrently");
    return this.requireOwnedVersion(versionId, tx);
  }

  /** The conditional write acquires SQLite's writer before any content reads/writes. */
  async guardDraftMutationInTransaction(tx: Prisma.TransactionClient, target: Prisma.ResumeVariantVersionWhereInput, notFoundCode = "VERSION_NOT_FOUND") {
    const guarded = await tx.resumeVariantVersion.updateMany({
      where: { AND: [target, { status: RESUME_VERSION_STATUS.DRAFT,
        resumeVariant: { userId: this.userId, archivedAt: null }, submittedAttempts: { none: {} } }] },
      data: { status: RESUME_VERSION_STATUS.DRAFT },
    });
    if (guarded.count !== 1) {
      const version = await tx.resumeVariantVersion.findFirst({
        where: { AND: [target, { resumeVariant: { userId: this.userId } }] },
        include: { resumeVariant: { select: { archivedAt: true } } },
      });
      if (!version) throw new CareerRuntimeError(notFoundCode, "Resume content not found");
      this.assertNotArchived(version.resumeVariant.archivedAt);
      this.assertDraft(version.status);
      await this.assertNotSubmittedReference(version.id, tx);
      throw new CareerRuntimeError("VERSION_IMMUTABLE", "Resume version changed concurrently");
    }
    const version = await tx.resumeVariantVersion.findFirst({
      where: { AND: [target, { resumeVariant: { userId: this.userId } }] },
      select: { id: true, resumeVariant: { select: { currentVersionId: true } } },
    });
    if (version && version.resumeVariant.currentVersionId !== version.id) {
      throw new CareerRuntimeError("VERSION_IMMUTABLE", "Only the current working draft can be edited");
    }
    if (version) {
      await this.deleteUnreferencedArtifactsInTransaction(tx, version.id);
    }
  }

  private async deleteUnreferencedArtifactsInTransaction(
    tx: Prisma.TransactionClient,
    versionId: string,
    preserveArtifactId?: string | null,
  ) {
    const artifacts = await tx.resumeArtifact.findMany({
      where: {
        resumeVariantVersionId: versionId,
        submittedAttempts: { none: {} },
        ...(preserveArtifactId ? { id: { not: preserveArtifactId } } : {}),
      },
      select: { id: true, storageKey: true },
    });
    if (artifacts.length > 0) {
      await tx.resumeArtifact.deleteMany({
        where: { id: { in: artifacts.map((artifact) => artifact.id) } },
      });
      const collector = artifactCleanupStorage.getStore();
      if (collector) {
        collector.push(...artifacts.map((artifact) => artifact.storageKey));
      }
    }
  }

  /** Runs a draft mutation transaction and deletes orphaned export bytes only after commit. */
  async withArtifactCleanup<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if (artifactCleanupStorage.getStore()) {
      // An outer caller (e.g. runWithResumeArtifactCleanupAfterCommit around
      // checkpointConversationTool) owns the commit boundary and cleanup.
      return this.runTransaction(operation);
    }
    const storageKeys: string[] = [];
    const result = await artifactCleanupStorage.run(storageKeys, () =>
      this.runTransaction(operation),
    );
    await removeResumeArtifactBytesAfterCommit(storageKeys, this.uploadsRoot);
    return result;
  }

  /**
   * DRAFT updates in place. FROZEN/SUBMITTED create a new DRAFT version.
   * Versions referenced by ApplicationAttempt.submittedResumeVersionId are
   * never overwritten.
   */
  async editVersion(versionId: string, fields: HeaderFields) {
    await this.gate();
    const version = await this.requireOwnedVersion(versionId);
    this.assertNotArchived(version.resumeVariant.archivedAt);
    const referenced = await this.isSubmittedReference(versionId);
    const sanitized = this.sanitizeDraftFields(fields);
    if (version.status === RESUME_VERSION_STATUS.DRAFT && !referenced) {
      return this.updateDraft(versionId, sanitized);
    }
    if (!IMMUTABLE.has(version.status) && !referenced) {
      throw new CareerRuntimeError(
        "VERSION_IMMUTABLE",
        `Cannot edit version in status ${version.status}`,
      );
    }
    return this.cloneAsDraft(version.id, sanitized);
  }

  async createBlankDraft(variantId: string) {
    await this.gate();
    for (let attempt = 0; attempt <= VERSION_NUMBER_UNIQUE_RETRY; attempt += 1) {
      const variant = await this.requireOwnedVariant(variantId);
      this.assertNotArchived(variant.archivedAt);
      const current = variant.currentVersionId
        ? await this.db.resumeVariantVersion.findFirst({
            where: { id: variant.currentVersionId, resumeVariantId: variant.id },
            select: { id: true, status: true },
          })
        : null;
      if (current && (await this.isEditableDraft(current.id, current.status))) {
        throw new CareerRuntimeError(
          "DRAFT_ALREADY_EXISTS",
          "An editable draft already exists for this variant",
        );
      }

      const latest = await this.db.resumeVariantVersion.findFirst({
        where: { resumeVariantId: variant.id },
        orderBy: { versionNumber: "desc" },
        select: { versionNumber: true },
      });
      const versionNumber = (latest?.versionNumber ?? 0) + 1;

      try {
        return await this.runTransaction(async (tx) => {
          const version = await tx.resumeVariantVersion.create({
            data: {
              resumeVariantId: variant.id,
              versionNumber,
              parentVersionId: null,
              status: RESUME_VERSION_STATUS.DRAFT,
              createdVia: "USER",
              layoutConfig: newVersionLayoutConfig(),
            },
          });
          await tx.resumeVariant.update({
            where: { id: variant.id },
            data: { currentVersionId: version.id },
          });
          return version;
        });
      } catch (error) {
        if (
          attempt < VERSION_NUMBER_UNIQUE_RETRY &&
          isResumeVersionNumberConflict(error)
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new CareerRuntimeError(
      "VERSION_NUMBER_CONFLICT",
      "Could not allocate a resume version number",
    );
  }

  async cloneAsDraft(sourceVersionId: string, fields: HeaderFields = {}) {
    await this.gate();
    const sourceOwned = await this.requireOwnedVersion(sourceVersionId);
    this.assertNotArchived(sourceOwned.resumeVariant.archivedAt);
    const sanitized = this.sanitizeDraftFields(fields);

    for (let attempt = 0; attempt <= VERSION_NUMBER_UNIQUE_RETRY; attempt += 1) {
      try {
        return await this.copyVersionGraph(sourceVersionId, sanitized);
      } catch (error) {
        if (
          attempt < VERSION_NUMBER_UNIQUE_RETRY &&
          isResumeVersionNumberConflict(error)
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new CareerRuntimeError(
      "VERSION_NUMBER_CONFLICT",
      "Could not allocate a resume version number",
    );
  }

  /** Returns the variant's single editable working draft, cloning the latest snapshot when legacy data lacks one. */
  async ensureWorkingDraft(variantId: string) {
    await this.gate();
    for (let attempt = 0; attempt <= VERSION_NUMBER_UNIQUE_RETRY; attempt += 1) {
      try {
        return await this.runTransaction(async (tx) => {
          const variant = await tx.resumeVariant.findFirst({
            where: { id: variantId, userId: this.userId },
            include: { currentVersion: { select: { id: true, status: true } } },
          });
          if (!variant) throw new CareerRuntimeError("VARIANT_NOT_FOUND", "Resume variant not found");
          this.assertNotArchived(variant.archivedAt);
          if (variant.currentVersion && (await this.isEditableDraft(variant.currentVersion.id, variant.currentVersion.status, tx))) {
            return tx.resumeVariantVersion.findUniqueOrThrow({ where: { id: variant.currentVersion.id } });
          }
          const sourceId = variant.currentVersion?.id ?? (await tx.resumeVariantVersion.findFirst({
            where: { resumeVariantId: variant.id },
            orderBy: [{ versionNumber: "desc" }, { id: "asc" }],
            select: { id: true },
          }))?.id;
          if (!sourceId) {
            const version = await tx.resumeVariantVersion.create({
              data: { resumeVariantId: variant.id, versionNumber: 1, status: RESUME_VERSION_STATUS.DRAFT, createdVia: "USER", layoutConfig: newVersionLayoutConfig() },
            });
            await tx.resumeVariant.update({ where: { id: variant.id }, data: { currentVersionId: version.id } });
            return version;
          }
          return this.copyVersionGraphInTransaction(tx, sourceId, {}, {});
        });
      } catch (error) {
        if (attempt < VERSION_NUMBER_UNIQUE_RETRY && isResumeVersionNumberConflict(error)) continue;
        throw error;
      }
    }
    throw new CareerRuntimeError("VERSION_NUMBER_CONFLICT", "Could not allocate a resume version number");
  }

  /** Freezes the current draft as a labelled snapshot and immediately continues a fresh editable draft. */
  async saveVersionCheckpoint(versionId: string, label?: string | null) {
    await this.gate();
    const trimmed = optionalTrimmed(label);
    if (trimmed && trimmed.length > 120) {
      throw new CareerRuntimeError("SNAPSHOT_LABEL_TOO_LONG", "Snapshot label must be at most 120 characters");
    }
    for (let attempt = 0; attempt <= VERSION_NUMBER_UNIQUE_RETRY; attempt += 1) {
      try {
        return await this.runTransaction(async (tx) => {
          const version = await this.requireOwnedVersion(versionId, tx);
          this.assertNotArchived(version.resumeVariant.archivedAt);
          this.assertDraft(version.status);
          await this.assertNotSubmittedReference(versionId, tx);
          if (version.resumeVariant.currentVersionId !== versionId) {
            throw new CareerRuntimeError("VERSION_IMMUTABLE", "Only the current working draft can be checkpointed");
          }
          if (version.parentVersionId) {
            const before = await this.loadVersionGraphInTransaction(tx, version.parentVersionId);
            const after = await this.loadVersionGraphInTransaction(tx, versionId);
            if (before && after && diffResumeVersions(before, after, "audit").length === 0) {
              throw new CareerRuntimeError("VERSION_SNAPSHOT_EMPTY", "No content changed since the previous snapshot");
            }
          }
          const changed = await tx.resumeVariantVersion.updateMany({
            where: { id: versionId, status: RESUME_VERSION_STATUS.DRAFT },
            data: { status: RESUME_VERSION_STATUS.FROZEN, frozenAt: new Date(), label: trimmed },
          });
          if (changed.count !== 1) throw new CareerRuntimeError("VERSION_IMMUTABLE", "Resume version changed concurrently");
          const draft = await this.copyVersionGraphInTransaction(tx, versionId, {}, {});
          return { snapshotId: versionId, workingDraftId: draft.id, workingDraftVersionNumber: draft.versionNumber };
        });
      } catch (error) {
        if (attempt < VERSION_NUMBER_UNIQUE_RETRY && isResumeVersionNumberConflict(error)) continue;
        throw error;
      }
    }
    throw new CareerRuntimeError("VERSION_NUMBER_CONFLICT", "Could not allocate a resume version number");
  }

  /** Copies an immutable snapshot into the current working draft without mutating the snapshot itself. */
  async restoreSnapshotToWorkingDraft(snapshotVersionId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      const snapshotMeta = await this.requireOwnedVersion(snapshotVersionId, tx);
      this.assertNotArchived(snapshotMeta.resumeVariant.archivedAt);
      if (snapshotMeta.status !== RESUME_VERSION_STATUS.FROZEN && snapshotMeta.status !== RESUME_VERSION_STATUS.SUBMITTED) {
        throw new CareerRuntimeError("VERSION_NOT_SNAPSHOT", "Only a frozen or submitted snapshot can be restored");
      }
      let workingId = snapshotMeta.resumeVariant.currentVersionId;
      const current = workingId ? await tx.resumeVariantVersion.findUnique({ where: { id: workingId }, select: { id: true, status: true } }) : null;
      if (!current || !(await this.isEditableDraft(current.id, current.status, tx))) {
        const sourceId = current?.id ?? (await tx.resumeVariantVersion.findFirst({
          where: { resumeVariantId: snapshotMeta.resumeVariantId },
          orderBy: [{ versionNumber: "desc" }, { id: "asc" }],
          select: { id: true },
        }))?.id;
        if (!sourceId) throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
        workingId = (await this.copyVersionGraphInTransaction(tx, sourceId, {}, {})).id;
      }
      if (!workingId) throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
      const targetWorkingId = workingId;

      await this.guardDraftMutationInTransaction(tx, { id: targetWorkingId });
      const snapshot = await this.loadVersionGraphInTransaction(tx, snapshotVersionId);
      if (!snapshot) throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
      await tx.matchEvidenceLink.updateMany({
        where: { resumeExpression: { sectionItem: { section: { resumeVariantVersionId: targetWorkingId } } } },
        data: { resumeExpressionId: null },
      });
      await tx.resumeVariantSection.deleteMany({ where: { resumeVariantVersionId: targetWorkingId } });
      await tx.resumeVariantVersion.update({
        where: { id: targetWorkingId },
        data: {
          locale: snapshot.locale,
          headerSnapshot: snapshot.headerSnapshot,
          layoutConfig: snapshot.layoutConfig,
        },
      });
      for (const section of snapshot.sections) {
        const createdSection = await tx.resumeVariantSection.create({
          data: {
            resumeVariantVersionId: targetWorkingId,
            title: section.title,
            systemKind: section.systemKind,
            sortOrder: section.sortOrder,
            hiddenAt: section.hiddenAt,
            originRefId: section.originRefId ?? section.id,
          },
        });
        for (const item of section.items) {
          const createdItem = await tx.resumeVariantSectionItem.create({
            data: {
              resumeVariantSectionId: createdSection.id,
              careerMaterialItemId: item.careerMaterialItemId,
              materialTitleSnapshot: item.materialTitleSnapshot,
              itemMetaSnapshot: item.itemMetaSnapshot,
              itemKind: item.itemKind,
              sortOrder: item.sortOrder,
              hiddenAt: item.hiddenAt,
              originRefId: item.originRefId ?? item.id,
            },
          });
          for (const expression of item.expressions) {
            const createdExpression = await tx.resumeExpression.create({
              data: {
                resumeVariantSectionItemId: createdItem.id,
                kind: expression.kind,
                content: expression.content,
                sortOrder: expression.sortOrder,
                hiddenAt: expression.hiddenAt,
                originRefId: expression.originRefId ?? expression.id,
                evidenceStatus: expression.evidenceStatus,
              },
            });
            for (const link of expression.evidenceLinks) {
              await tx.resumeExpressionEvidence.create({
                data: {
                  resumeExpressionId: createdExpression.id,
                  careerEvidenceId: link.careerEvidenceId,
                  evidenceContentSnapshot: link.evidenceContentSnapshot,
                  evidenceHashSnapshot: link.evidenceHashSnapshot,
                  evidenceUpdatedAtSnapshot: link.evidenceUpdatedAtSnapshot,
                },
              });
            }
          }
        }
      }
      return {
        workingDraftId: targetWorkingId,
        restoredFromVersionId: snapshotVersionId,
        resumeVariantId: snapshotMeta.resumeVariantId,
      };
    });
  }

  /** Duplicates a complete resume variant as a new v1 working draft. */
  async duplicateVariant(input: {
    sourceVariantId: string;
    name: string;
    targetJobOpportunityId?: string | null;
    sourceMatchAnalysisId?: string | null;
    targetJdVersionId?: string | null;
  }) {
    await this.gate();
    const name = input.name.trim();
    if (!name) throw new CareerRuntimeError("VARIANT_NAME_REQUIRED", "Resume variant name is required");
    const sourceVariant = await this.requireOwnedVariant(input.sourceVariantId);
    this.assertNotArchived(sourceVariant.archivedAt);
    const targetJobOpportunityId = await this.requireOwnedTargetJob(
      input.targetJobOpportunityId === undefined ? sourceVariant.targetJobOpportunityId : input.targetJobOpportunityId,
    );
    const provenance = await this.resolveDuplicationProvenance(input, targetJobOpportunityId);
    const sourceVersionId = sourceVariant.currentVersionId ?? (await this.db.resumeVariantVersion.findFirst({
      where: { resumeVariantId: sourceVariant.id },
      orderBy: [{ versionNumber: "desc" }, { id: "asc" }],
      select: { id: true },
    }))?.id;
    if (!sourceVersionId) throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
    return this.runTransaction(async (tx) => {
      const variant = await tx.resumeVariant.create({
        data: { userId: this.userId, name, targetJobOpportunityId },
      });
      await this.copyVersionGraphInTransaction(tx, sourceVersionId, {}, {
        resumeVariantId: variant.id,
        parentVersionId: null,
        sourceMatchAnalysisId: provenance.sourceMatchAnalysisId,
        targetJdVersionId: provenance.targetJdVersionId,
      });
      return tx.resumeVariant.findUniqueOrThrow({
        where: { id: variant.id },
        include: { currentVersion: true, versions: true },
      });
    });
  }

  /** Submission binding freezes the draft and immediately derives the next working draft. */
  async markSubmittedWithAutoSnapshotInTransaction(
    tx: Prisma.TransactionClient,
    versionId: string,
    submissionLabel?: string | null,
    preserveArtifactId?: string | null,
  ) {
    const version = await this.requireOwnedVersion(versionId, tx);
    this.assertNotArchived(version.resumeVariant.archivedAt);
    if (version.status !== RESUME_VERSION_STATUS.DRAFT) {
      return this.markSubmittedInTransaction(tx, versionId);
    }
    await this.deleteUnreferencedArtifactsInTransaction(tx, versionId, preserveArtifactId);
    const trimmed = optionalTrimmed(submissionLabel);
    // Acquires SQLite's RESERVED write lock before copyVersionGraphInTransaction allocates versionNumber.
    const changed = await tx.resumeVariantVersion.updateMany({
      where: {
        id: versionId,
        status: RESUME_VERSION_STATUS.DRAFT,
        resumeVariant: { userId: this.userId, archivedAt: null },
      },
      data: {
        status: RESUME_VERSION_STATUS.SUBMITTED,
        frozenAt: new Date(),
        ...(trimmed && !version.label ? { label: trimmed.slice(0, 120) } : {}),
      },
    });
    if (changed.count !== 1) throw new CareerRuntimeError("VERSION_IMMUTABLE", "Resume version changed concurrently");
    if (version.resumeVariant.currentVersionId === versionId) {
      await this.copyVersionGraphInTransaction(tx, versionId, {}, {});
    }
    return this.requireOwnedVersion(versionId, tx);
  }

  async createSection(input: {
    versionId: string;
    title: string;
    systemKind?: string | null;
    sortOrder?: number;
  }) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: input.versionId });
      const version = await this.requireOwnedEditableVersion(input.versionId, tx);
      const title = input.title.trim();
      if (!title) {
        throw new CareerRuntimeError(
          "SECTION_TITLE_REQUIRED",
          "Section title is required",
        );
      }
      const systemKind = this.assertSystemKind(input.systemKind);
      const sortOrder =
        input.sortOrder ??
        (await this.nextSortOrder("resumeVariantSection", {
          resumeVariantVersionId: version.id,
        }, tx));
      return tx.resumeVariantSection.create({
        data: {
          resumeVariantVersionId: version.id,
          originRefId: randomUUID(),
          title,
          systemKind,
          sortOrder,
        },
      });
    });
  }

  async updateSection(input: {
    sectionId: string;
    title?: string;
    systemKind?: string | null;
  }) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { id: input.sectionId } } }, "SECTION_NOT_FOUND");
      const section = await this.requireOwnedEditableSection(input.sectionId, tx);
      const data: Prisma.ResumeVariantSectionUpdateInput = {};
      if (input.title !== undefined) {
        const title = input.title.trim();
        if (!title) {
          throw new CareerRuntimeError(
            "SECTION_TITLE_REQUIRED",
            "Section title is required",
          );
        }
        data.title = title;
      }
      if (input.systemKind !== undefined) {
        data.systemKind = this.assertSystemKind(input.systemKind);
      }
      return tx.resumeVariantSection.update({
        where: { id: section.id },
        data,
      });
    });
  }

  async deleteSection(sectionId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { id: sectionId } } }, "SECTION_NOT_FOUND");
      const section = await this.requireOwnedEditableSection(sectionId, tx);
      return tx.resumeVariantSection.delete({
        where: { id: section.id },
      });
    });
  }

  async reorderSections(versionId: string, orderedIds: string[]) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { id: versionId });
      const version = await this.requireOwnedEditableVersion(versionId, tx);
      const sections = await tx.resumeVariantSection.findMany({
        where: { resumeVariantVersionId: version.id },
        select: { id: true },
      });
      this.assertCompleteReorder(sections.map((row) => row.id), orderedIds);
      for (const [index, id] of orderedIds.entries()) {
        await tx.resumeVariantSection.update({
            where: { id },
            data: { sortOrder: index },
          });
      }
      return tx.resumeVariantSection.findMany({
        where: { resumeVariantVersionId: version.id },
        orderBy: { sortOrder: "asc" },
      });
    });
  }

  async createSectionItem(input: {
    sectionId: string;
    careerMaterialItemId?: string | null;
    itemKind?: string | null;
  }) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { id: input.sectionId } } }, "SECTION_NOT_FOUND");
      const section = await this.requireOwnedEditableSection(input.sectionId, tx);
      const careerMaterialItemId = optionalTrimmed(input.careerMaterialItemId ?? null);
      let itemKind = input.itemKind?.trim() || null;
      let materialTitleSnapshot: string | null = null;
      let itemMetaSnapshot: string | null = null;
      let material: CareerMaterialWithDetails | null = null;
      if (careerMaterialItemId) {
        material = await this.requireOwnedActiveMaterial(careerMaterialItemId, tx);
        const meta = buildResumeItemMetaFromMaterial(material);
        materialTitleSnapshot = resumeItemMetaMirrorTitle(meta) ?? material.title;
        itemMetaSnapshot = serializeResumeItemMetaSnapshot(meta);
        const duplicate = await tx.resumeVariantSectionItem.findFirst({
          where: {
            resumeVariantSectionId: section.id,
            careerMaterialItemId: material.id,
          },
          select: { id: true },
        });
        if (duplicate) {
          throw new CareerRuntimeError(
            "MATERIAL_ALREADY_IN_SECTION",
            "This career material is already in the section",
          );
        }
        if (!itemKind) {
          itemKind = RESUME_SECTION_ITEM_KINDS.has(material.type)
            ? material.type
            : RESUME_SECTION_ITEM_KIND.CUSTOM;
        }
      } else if (!itemKind) {
        itemKind = RESUME_SECTION_ITEM_KIND.MANUAL;
      }
      const kind = this.assertItemKind(itemKind);
      const sortOrder = await this.nextSortOrder("resumeVariantSectionItem", {
        resumeVariantSectionId: section.id,
      }, tx);
      const item = await tx.resumeVariantSectionItem.create({
        data: {
          resumeVariantSectionId: section.id,
          originRefId: randomUUID(),
          careerMaterialItemId,
          materialTitleSnapshot,
          itemMetaSnapshot,
          itemKind: kind,
          sortOrder,
        },
      });
      if (material) {
        const evidence = await tx.careerEvidence.findMany({
          where: { materialItemId: material.id, archivedAt: null },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        if (evidence.length) {
          for (const row of evidence) await this.seedEvidence(tx, item.id, row);
        } else {
          await this.seedNotesFallbackInTransaction(tx, item.id, material);
        }
      }
      return item;
    });
  }

  async updateSectionItemMeta(itemId: string, meta: Partial<ResumeItemMetaSnapshot>) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: itemId } } } } }, "ITEM_NOT_FOUND");
      const item = await this.requireOwnedEditableItem(itemId, tx);
      const itemMetaSnapshot = serializeResumeItemMetaSnapshot(meta);
      return tx.resumeVariantSectionItem.update({
        where: { id: item.id },
        data: {
          itemMetaSnapshot,
          materialTitleSnapshot: resumeItemMetaMirrorTitle(parseResumeItemMetaSnapshot(itemMetaSnapshot)),
        },
      });
    });
  }

  async updateSectionItem(input: {
    itemId: string;
    itemKind?: string;
  }) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: input.itemId } } } } }, "ITEM_NOT_FOUND");
      const item = await this.requireOwnedEditableItem(input.itemId, tx);
      const data: Prisma.ResumeVariantSectionItemUpdateInput = {};
      if (input.itemKind !== undefined) {
        data.itemKind = this.assertItemKind(input.itemKind);
      }
      return tx.resumeVariantSectionItem.update({
        where: { id: item.id },
        data,
      });
    });
  }

  async deleteSectionItem(itemId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: itemId } } } } }, "ITEM_NOT_FOUND");
      const item = await this.requireOwnedEditableItem(itemId, tx);
      return tx.resumeVariantSectionItem.delete({
        where: { id: item.id },
      });
    });
  }

  async reorderSectionItems(sectionId: string, orderedIds: string[]) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { id: sectionId } } }, "SECTION_NOT_FOUND");
      const section = await this.requireOwnedEditableSection(sectionId, tx);
      const items = await tx.resumeVariantSectionItem.findMany({
        where: { resumeVariantSectionId: section.id },
        select: { id: true },
      });
      this.assertCompleteReorder(items.map((row) => row.id), orderedIds);
      for (const [index, id] of orderedIds.entries()) {
        await tx.resumeVariantSectionItem.update({
            where: { id },
            data: { sortOrder: index },
          });
      }
      return tx.resumeVariantSectionItem.findMany({
        where: { resumeVariantSectionId: section.id },
        orderBy: { sortOrder: "asc" },
      });
    });
  }

  async moveSectionItem(itemId: string, targetSectionId: string, beforeItemId?: string | null) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: itemId } } } } }, "ITEM_NOT_FOUND");
      const item = await this.requireOwnedEditableItem(itemId, tx);
      const target = await this.requireOwnedEditableSection(targetSectionId, tx);
      if (item.section.version.id !== target.version.id) {
        throw new CareerRuntimeError("SECTION_NOT_FOUND", "Target section is not in this version");
      }
      if (item.resumeVariantSectionId !== target.id && item.careerMaterialItemId) {
        const duplicate = await tx.resumeVariantSectionItem.findFirst({
          where: {
            resumeVariantSectionId: target.id,
            careerMaterialItemId: item.careerMaterialItemId,
            id: { not: item.id },
          },
          select: { id: true },
        });
        if (duplicate) {
          throw new CareerRuntimeError("MATERIAL_ALREADY_IN_SECTION", "This career material is already in the section");
        }
      }
      const sourceSectionId = item.resumeVariantSectionId;
      const orderedIds = async (sectionId: string) => (await tx.resumeVariantSectionItem.findMany({
        where: { resumeVariantSectionId: sectionId },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        select: { id: true },
      })).map((row) => row.id).filter((id) => id !== item.id);
      const sourceIds = await orderedIds(sourceSectionId);
      const targetIds = sourceSectionId === target.id ? sourceIds : await orderedIds(target.id);
      const insertAt = beforeItemId ? targetIds.indexOf(beforeItemId) : targetIds.length;
      if (beforeItemId && insertAt < 0) throw new CareerRuntimeError("ITEM_NOT_FOUND", "Insert position not found");
      targetIds.splice(insertAt, 0, item.id);
      const write = async (sectionId: string, ids: string[]) => {
        for (const [index, id] of ids.entries()) {
          await tx.resumeVariantSectionItem.update({
            where: { id },
            data: { sortOrder: index, ...(id === item.id ? { resumeVariantSectionId: sectionId } : {}) },
          });
        }
      };
      if (sourceSectionId !== target.id) await write(sourceSectionId, sourceIds);
      await write(target.id, targetIds);
      return tx.resumeVariantSectionItem.findUniqueOrThrow({ where: { id: item.id } });
    });
  }

  async createExpression(input: {
    itemId: string;
    content: string;
    kind?: string | null;
  }) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: input.itemId } } } } }, "ITEM_NOT_FOUND");
      const item = await this.requireOwnedEditableItem(input.itemId, tx);
      const content = input.content.trim();
      if (!content) {
        throw new CareerRuntimeError(
          "EXPRESSION_CONTENT_REQUIRED",
          "Expression content is required",
        );
      }
      const kind = this.assertExpressionKind(
        input.kind?.trim() || RESUME_EXPRESSION_KIND.BULLET,
      );
      const sortOrder = await this.nextSortOrder("resumeExpression", {
        resumeVariantSectionItemId: item.id,
      }, tx);
      return tx.resumeExpression.create({
        data: {
          resumeVariantSectionItemId: item.id,
          originRefId: randomUUID(),
          content,
          kind,
          sortOrder,
          evidenceStatus: EVIDENCE_STATUS.UNLINKED,
        },
      });
    });
  }

  async updateExpression(input: {
    expressionId: string;
    content?: string;
    kind?: string;
  }) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { expressions: { some: { id: input.expressionId } } } } } } }, "EXPRESSION_NOT_FOUND");
      const expression = await this.requireOwnedEditableExpression(input.expressionId, tx);
      const data: Prisma.ResumeExpressionUpdateInput = {};
      if (input.content !== undefined) {
        const content = input.content.trim();
        if (!content) {
          throw new CareerRuntimeError(
            "EXPRESSION_CONTENT_REQUIRED",
            "Expression content is required",
          );
        }
        data.content = content;
      }
      if (input.kind !== undefined) {
        data.kind = this.assertExpressionKind(input.kind);
      }
      return tx.resumeExpression.update({
        where: { id: expression.id },
        data,
      });
    });
  }

  async deleteExpression(expressionId: string) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { expressions: { some: { id: expressionId } } } } } } }, "EXPRESSION_NOT_FOUND");
      const expression = await this.requireOwnedEditableExpression(expressionId, tx);
      return tx.resumeExpression.delete({
        where: { id: expression.id },
      });
    });
  }

  async reorderExpressions(itemId: string, orderedIds: string[]) {
    await this.gate();
    return this.withArtifactCleanup(async (tx) => {
      await this.guardDraftMutationInTransaction(tx, { sections: { some: { items: { some: { id: itemId } } } } }, "ITEM_NOT_FOUND");
      const item = await this.requireOwnedEditableItem(itemId, tx);
      const expressions = await tx.resumeExpression.findMany({
        where: { resumeVariantSectionItemId: item.id },
        select: { id: true },
      });
      this.assertCompleteReorder(expressions.map((row) => row.id), orderedIds);
      for (const [index, id] of orderedIds.entries()) {
        await tx.resumeExpression.update({
            where: { id },
            data: { sortOrder: index },
          });
      }
      return tx.resumeExpression.findMany({
        where: { resumeVariantSectionItemId: item.id },
        orderBy: { sortOrder: "asc" },
      });
    });
  }

  private sanitizeDraftFields(fields: HeaderFields): HeaderFields {
    const data: HeaderFields = {};
    if (fields.locale !== undefined) {
      data.locale = optionalTrimmed(fields.locale);
    }
    if (fields.layoutConfig !== undefined) {
      data.layoutConfig = optionalTrimmed(fields.layoutConfig);
    }
    if (fields.headerSnapshot !== undefined) {
      data.headerSnapshot = fields.headerSnapshot;
    }
    return data;
  }

  private assertDraft(status: string): void {
    if (status !== RESUME_VERSION_STATUS.DRAFT) {
      throw new CareerRuntimeError(
        "VERSION_IMMUTABLE",
        `Version status ${status} is immutable`,
      );
    }
  }

  private assertNotArchived(archivedAt: Date | null | undefined): void {
    if (archivedAt) {
      throw new CareerRuntimeError(
        "VARIANT_ARCHIVED",
        "Archived resume variants cannot be edited",
      );
    }
  }

  private async isSubmittedReference(versionId: string, tx: Prisma.TransactionClient = this.db): Promise<boolean> {
    const attempt = await tx.applicationAttempt.findFirst({
      where: {
        OR: [
          { submittedResumeVersionId: versionId },
          { submittedResumeArtifact: { resumeVariantVersionId: versionId } },
        ],
      },
      select: { id: true },
    });
    return attempt != null;
  }

  private async isEditableDraft(versionId: string, status: string, tx: Prisma.TransactionClient = this.db): Promise<boolean> {
    if (status !== RESUME_VERSION_STATUS.DRAFT) return false;
    return !(await this.isSubmittedReference(versionId, tx));
  }

  private async assertNotSubmittedReference(versionId: string, tx: Prisma.TransactionClient = this.db): Promise<void> {
    if (await this.isSubmittedReference(versionId, tx)) {
      throw new CareerRuntimeError(
        "SUBMITTED_RESUME_PROVENANCE",
        "Versions referenced by ApplicationAttempt.submittedResumeVersionId cannot be overwritten",
      );
    }
  }

  private async requireOwnedVariant(variantId: string) {
    const variant = await this.db.resumeVariant.findFirst({
      where: { id: variantId, userId: this.userId },
    });
    if (!variant) {
      throw new CareerRuntimeError("VARIANT_NOT_FOUND", "Resume variant not found");
    }
    return variant;
  }

  private async requireOwnedVersion(versionId: string, tx: Prisma.TransactionClient = this.db) {
    const version = await tx.resumeVariantVersion.findFirst({
      where: {
        id: versionId,
        resumeVariant: { userId: this.userId },
      },
      include: {
        resumeVariant: {
          select: { id: true, archivedAt: true, currentVersionId: true },
        },
      },
    });
    if (!version) {
      throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
    }
    return version;
  }

  private async requireOwnedEditableVersion(versionId: string, tx: Prisma.TransactionClient = this.db) {
    const version = await this.requireOwnedVersion(versionId, tx);
    this.assertNotArchived(version.resumeVariant.archivedAt);
    this.assertDraft(version.status);
    await this.assertNotSubmittedReference(versionId, tx);
    return version;
  }

  private async requireOwnedEditableSection(sectionId: string, tx: Prisma.TransactionClient = this.db) {
    const section = await tx.resumeVariantSection.findFirst({
      where: {
        id: sectionId,
        version: { resumeVariant: { userId: this.userId } },
      },
      include: {
        version: { select: { id: true } },
      },
    });
    if (!section) {
      throw new CareerRuntimeError("SECTION_NOT_FOUND", "Resume section not found");
    }
    await this.requireOwnedEditableVersion(section.version.id, tx);
    return section;
  }

  private async requireOwnedEditableItem(itemId: string, tx: Prisma.TransactionClient = this.db) {
    const item = await tx.resumeVariantSectionItem.findFirst({
      where: {
        id: itemId,
        section: { version: { resumeVariant: { userId: this.userId } } },
      },
      include: {
        section: { select: { id: true, version: { select: { id: true } } } },
      },
    });
    if (!item) {
      throw new CareerRuntimeError("ITEM_NOT_FOUND", "Resume section item not found");
    }
    await this.requireOwnedEditableVersion(item.section.version.id, tx);
    return item;
  }

  private async requireOwnedEditableExpression(expressionId: string, tx: Prisma.TransactionClient = this.db) {
    const expression = await tx.resumeExpression.findFirst({
      where: {
        id: expressionId,
        sectionItem: {
          section: { version: { resumeVariant: { userId: this.userId } } },
        },
      },
      include: {
        sectionItem: {
          select: {
            id: true,
            section: { select: { version: { select: { id: true } } } },
          },
        },
      },
    });
    if (!expression) {
      throw new CareerRuntimeError(
        "EXPRESSION_NOT_FOUND",
        "Resume expression not found",
      );
    }
    await this.requireOwnedEditableVersion(expression.sectionItem.section.version.id, tx);
    return expression;
  }

  private async requireOwnedActiveMaterial(materialId: string, tx: Prisma.TransactionClient = this.db) {
    const material = await tx.careerMaterialItem.findFirst({
      where: { id: materialId, userId: this.userId },
      include: MATERIAL_DETAIL_INCLUDE,
    });
    if (!material) {
      throw new CareerRuntimeError("MATERIAL_NOT_FOUND", "Career material not found");
    }
    if (material.archivedAt) {
      throw new CareerRuntimeError(
        "MATERIAL_ARCHIVED",
        "Archived career material cannot be added to a resume",
      );
    }
    return material;
  }

  private async requireOwnedTargetJob(jobId: string | null | undefined) {
    if (jobId == null || jobId === "") return null;
    const job = await this.db.jobOpportunity.findFirst({
      where: { id: jobId, userId: this.userId },
      select: { id: true },
    });
    if (!job) {
      throw new CareerRuntimeError(
        "TARGET_JOB_NOT_FOUND",
        "Target job opportunity not found",
      );
    }
    return job.id;
  }

  private async requireOwnedTargetJdVersion(jobOpportunityId: string, jdVersionId: string) {
    const row = await this.db.jobDescriptionVersion.findFirst({
      where: {
        id: jdVersionId,
        jobOpportunityId,
        jobOpportunity: { userId: this.userId },
      },
      select: { id: true },
    });
    if (!row) {
      throw new CareerRuntimeError(
        "TARGET_JD_NOT_FOUND",
        "Target job description version not found",
      );
    }
    return row.id;
  }

  private async resolveDuplicationProvenance(
    input: {
      sourceMatchAnalysisId?: string | null;
      targetJdVersionId?: string | null;
    },
    targetJobOpportunityId: string | null,
  ): Promise<{ sourceMatchAnalysisId?: string | null; targetJdVersionId?: string | null }> {
    if (input.sourceMatchAnalysisId === undefined && input.targetJdVersionId === undefined) {
      return {};
    }
    const requestedAnalysisId = input.sourceMatchAnalysisId ?? null;
    const requestedJdVersionId = input.targetJdVersionId ?? null;
    if (!requestedAnalysisId) {
      if (requestedJdVersionId) {
        if (!targetJobOpportunityId) {
          throw new CareerRuntimeError("TARGET_JOB_NOT_FOUND", "Target job opportunity not found");
        }
        await this.requireOwnedTargetJdVersion(targetJobOpportunityId, requestedJdVersionId);
      }
      return { sourceMatchAnalysisId: null, targetJdVersionId: requestedJdVersionId };
    }

    const analysis = await this.db.matchAnalysis.findFirst({
      where: { id: requestedAnalysisId, userId: this.userId },
      select: {
        id: true,
        jobOpportunityId: true,
        jobDescriptionParse: { select: { jobDescriptionVersionId: true } },
      },
    });
    if (!analysis) {
      throw new CareerRuntimeError("MATCH_ANALYSIS_NOT_FOUND", "Match analysis not found");
    }
    if (!targetJobOpportunityId || analysis.jobOpportunityId !== targetJobOpportunityId) {
      throw new CareerRuntimeError(
        "MATCH_ANALYSIS_TARGET_MISMATCH",
        "Match analysis does not belong to the target job",
      );
    }
    const analysisJdVersionId = analysis.jobDescriptionParse.jobDescriptionVersionId;
    if (requestedJdVersionId && requestedJdVersionId !== analysisJdVersionId) {
      throw new CareerRuntimeError(
        "TARGET_JD_MISMATCH",
        "Target JD version does not match the source analysis",
      );
    }
    return {
      sourceMatchAnalysisId: analysis.id,
      targetJdVersionId: analysisJdVersionId,
    };
  }

  private assertSystemKind(value: string | null | undefined): string | null {
    if (value == null || value === "") return null;
    if (!RESUME_SECTION_SYSTEM_KINDS.has(value)) {
      throw new CareerRuntimeError(
        "INVALID_SYSTEM_KIND",
        `Unsupported section systemKind: ${value}`,
      );
    }
    return value;
  }

  private assertItemKind(value: string | null | undefined): string {
    const kind = value?.trim() ?? "";
    if (!RESUME_SECTION_ITEM_KINDS.has(kind)) {
      throw new CareerRuntimeError(
        "INVALID_ITEM_KIND",
        `Unsupported resume itemKind: ${kind}`,
      );
    }
    return kind;
  }

  private assertExpressionKind(value: string): string {
    const kind = value.trim();
    if (!RESUME_EXPRESSION_KINDS.has(kind)) {
      throw new CareerRuntimeError(
        "INVALID_EXPRESSION_KIND",
        `Unsupported resume expression kind: ${kind}`,
      );
    }
    return kind;
  }

  private assertCompleteReorder(existingIds: string[], orderedIds: string[]): void {
    if (new Set(orderedIds).size !== orderedIds.length) {
      throw new CareerRuntimeError(
        "REORDER_INVALID",
        "Reorder id list contains duplicates",
      );
    }
    if (orderedIds.length !== existingIds.length) {
      throw new CareerRuntimeError(
        "REORDER_INVALID",
        "Reorder id list must include every item exactly once",
      );
    }
    const existing = new Set(existingIds);
    for (const id of orderedIds) {
      if (!existing.has(id)) {
        throw new CareerRuntimeError(
          "REORDER_INVALID",
          "Reorder id list contains an id that does not belong to this parent",
        );
      }
    }
  }

  private async nextSortOrder(
    model: "resumeVariantSection" | "resumeVariantSectionItem" | "resumeExpression",
    where: Record<string, string>,
    tx: Prisma.TransactionClient = this.db,
  ): Promise<number> {
    const delegate = tx[model] as unknown as {
      aggregate: (args: {
        where: Record<string, string>;
        _max: { sortOrder: true };
      }) => Promise<{ _max: { sortOrder: number | null } }>;
    };
    const agg = await delegate.aggregate({
      where,
      _max: { sortOrder: true },
    });
    return (agg._max.sortOrder ?? -1) + 1;
  }

  private async copyVersionGraph(sourceVersionId: string, fields: HeaderFields) {
    return this.runTransaction((tx) => this.copyVersionGraphInTransaction(tx, sourceVersionId, fields, {}));
  }

  private async copyVersionGraphInTransaction(
    tx: Prisma.TransactionClient,
    sourceVersionId: string,
    fields: HeaderFields,
    options: {
      resumeVariantId?: string;
      parentVersionId?: string | null;
      targetJdVersionId?: string | null;
      sourceMatchAnalysisId?: string | null;
    },
  ) {
      const locked = await tx.resumeVariantVersion.updateMany({
        where: { id: sourceVersionId, resumeVariant: { userId: this.userId, archivedAt: null } },
        data: { id: sourceVersionId },
      });
      if (locked.count !== 1) throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found or variant archived");
      const source = await tx.resumeVariantVersion.findFirst({
        where: {
          id: sourceVersionId,
          resumeVariant: { userId: this.userId },
        },
        include: {
          sections: {
            include: {
              items: {
                include: {
                  expressions: {
                    include: { evidenceLinks: true },
                    orderBy: { sortOrder: "asc" },
                  },
                },
                orderBy: { sortOrder: "asc" },
              },
            },
            orderBy: { sortOrder: "asc" },
          },
        },
      });
      if (!source) {
        throw new CareerRuntimeError("VERSION_NOT_FOUND", "Resume version not found");
      }

      const targetVariantId = options.resumeVariantId ?? source.resumeVariantId;
      const latest = await tx.resumeVariantVersion.findFirst({
        where: { resumeVariantId: targetVariantId },
        orderBy: { versionNumber: "desc" },
        select: { versionNumber: true },
      });

      const version = await tx.resumeVariantVersion.create({
        data: {
          resumeVariantId: targetVariantId,
          versionNumber: options.resumeVariantId ? 1 : (latest?.versionNumber ?? source.versionNumber) + 1,
          parentVersionId: options.parentVersionId === undefined ? source.id : options.parentVersionId,
          status: RESUME_VERSION_STATUS.DRAFT,
          targetJdVersionId:
            options.targetJdVersionId !== undefined
              ? options.targetJdVersionId
              : source.targetJdVersionId,
          sourceMatchAnalysisId:
            options.sourceMatchAnalysisId !== undefined
              ? options.sourceMatchAnalysisId
              : source.sourceMatchAnalysisId,
          locale: fields.locale !== undefined ? fields.locale : source.locale,
          headerSnapshot:
            fields.headerSnapshot !== undefined
              ? fields.headerSnapshot
              : source.headerSnapshot,
          layoutConfig:
            fields.layoutConfig !== undefined
              ? fields.layoutConfig
              : source.layoutConfig,
          createdVia: "USER",
        },
      });

      for (const section of source.sections) {
        const createdSection = await tx.resumeVariantSection.create({
          data: {
            resumeVariantVersionId: version.id,
            title: section.title,
            systemKind: section.systemKind,
            sortOrder: section.sortOrder,
            hiddenAt: section.hiddenAt,
            originRefId: section.originRefId ?? section.id,
          },
        });
        for (const item of section.items) {
          const createdItem = await tx.resumeVariantSectionItem.create({
            data: {
              resumeVariantSectionId: createdSection.id,
              careerMaterialItemId: item.careerMaterialItemId,
              materialTitleSnapshot: item.materialTitleSnapshot,
              itemMetaSnapshot: item.itemMetaSnapshot,
              itemKind: item.itemKind,
              sortOrder: item.sortOrder,
              hiddenAt: item.hiddenAt,
              originRefId: item.originRefId ?? item.id,
            },
          });
          for (const expression of item.expressions) {
            const createdExpression = await tx.resumeExpression.create({
              data: {
                resumeVariantSectionItemId: createdItem.id,
                kind: expression.kind,
                content: expression.content,
                sortOrder: expression.sortOrder,
                hiddenAt: expression.hiddenAt,
                originRefId: expression.originRefId ?? expression.id,
                evidenceStatus: expression.evidenceStatus,
              },
            });
            for (const link of expression.evidenceLinks) {
              await tx.resumeExpressionEvidence.create({
                data: {
                  resumeExpressionId: createdExpression.id,
                  careerEvidenceId: link.careerEvidenceId,
                  evidenceContentSnapshot: link.evidenceContentSnapshot,
                  evidenceHashSnapshot: link.evidenceHashSnapshot,
                  evidenceUpdatedAtSnapshot: link.evidenceUpdatedAtSnapshot,
                },
              });
            }
          }
        }
      }

      await tx.resumeVariant.update({
        where: { id: targetVariantId },
        data: { currentVersionId: version.id },
      });

      return version;
  }

  private async loadVersionGraphInTransaction(tx: Prisma.TransactionClient, versionId: string) {
    return tx.resumeVariantVersion.findFirst({
      where: { id: versionId, resumeVariant: { userId: this.userId } },
      include: {
        sections: {
          orderBy: { sortOrder: "asc" },
          include: {
            items: {
              orderBy: { sortOrder: "asc" },
              include: {
                expressions: {
                  orderBy: { sortOrder: "asc" },
                  include: { evidenceLinks: { orderBy: { createdAt: "asc" } } },
                },
              },
            },
          },
        },
      },
    });
  }
}

export function isSubmittableResumeVersionStatus(status: string): boolean {
  return SUBMITTABLE_STATUSES.has(status);
}

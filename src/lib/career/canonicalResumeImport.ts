import type { Prisma, PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { managedLockFromRow } from "@/lib/ai/managed-provenance";
import { assertResumeV1Writable } from "./capabilities";
import { hashEvidenceContent } from "./resumeProvenanceService";
import { buildResumeHeaderSnapshot } from "./resumeHeaderSnapshot";
import { buildResumeItemMetaFromImport, resumeItemMetaMirrorTitle, serializeResumeItemMetaSnapshot, type ResumeItemMetaSnapshot } from "./resumeItemMeta";
import { resolveCompany } from "@/lib/jobs/resolve";
import { ResumeVariantService } from "./resumeVariantService";
import { importDate, importProfileFields, normalizeImportMatchText, validateResumeImport, type ParsedResumeImport, type ResumeImportItem } from "./resumeImportContract";
import {
  canonicalImportSelection,
  isDefaultImportSelection,
  resolveImportSelection,
  selectImportSubset,
  type ImportSelectionPayload,
  type ResolvedImportSelection,
} from "./resumeImportSelection";
import {
  readConfirmedImportSelectionSha,
} from "./resumeImportAttempt";

type ImportDb = PrismaClient | Prisma.TransactionClient;
const detailKeys = {
  EDUCATION: "educationDetail", INTERNSHIP: "internshipDetail", EMPLOYMENT: "employmentDetail",
  PROJECT: "projectDetail", RESEARCH: "researchDetail", PUBLICATION: "publicationDetail",
  AWARD: "awardDetail", SKILL: "skillDetail", CUSTOM: "customDetail",
} as const;

function structuredData(item: ResumeImportItem) {
  // Preserve date precision and source even when the typed DateTime is null.
  return JSON.stringify({ source: "RESUME_IMPORT", sourceText: item.sourceText, fields: item.structuredFields, uncertainty: item.uncertainty });
}

function importSectionSystemKind(section: { title: string; items: Pick<ResumeImportItem, "type">[] }): string {
  const types = new Set(section.items.map((item) => item.type));
  if (types.size === 1 && types.has("EDUCATION")) return "EDUCATION";
  if ([...types].every((type) => type === "INTERNSHIP" || type === "EMPLOYMENT")) return "EXPERIENCE";
  if (types.size === 1 && types.has("PROJECT")) return "PROJECTS";
  if (types.size === 1 && types.has("SKILL")) return "SKILLS";
  if (/教育|education/i.test(section.title)) return "EDUCATION";
  if (/实习|工作|经历|experience|employment|internship/i.test(section.title)) return "EXPERIENCE";
  if (/项目|project/i.test(section.title)) return "PROJECTS";
  if (/技能|skill/i.test(section.title)) return "SKILLS";
  return "CUSTOM";
}

async function existingMaterial(db: ImportDb, userId: string, item: ResumeImportItem) {
  const candidates = await db.careerMaterialItem.findMany({
    where: { userId, type: item.type, title: item.title, notes: item.sourceText, archivedAt: null },
    include: { educationDetail: true, internshipDetail: true, employmentDetail: true, projectDetail: true,
      researchDetail: true, publicationDetail: true, awardDetail: true, skillDetail: true, customDetail: true },
  });
  // All source fields must match, including dates. Company+role alone never merges.
  return candidates.find((row) => {
    try {
      const stored = JSON.parse(row[detailKeys[item.type]]?.structuredData ?? "{}") as { fields?: Record<string, unknown> };
      return stored.fields && Object.entries(item.structuredFields).every(([key, value]) => stored.fields?.[key] === value);
    } catch { return false; }
  });
}

function comparableImportPhone(value: string) {
  const compact = value.normalize("NFKC").replace(/[\s().\-\u2010-\u2013]/g, "");
  // Only fold the China country code for mainland mobile numbers.
  return compact.replace(/^(?:\+86|0086)(1[3-9]\d{9})$/, "$1");
}

function comparableImportHeading(value: string | null) {
  return normalizeImportMatchText(value ?? "")
    .replace(/(\d{4})[./年-](\d{1,2})月?(?!\d)/g, (_, year, month) => `${year}.${month.padStart(2, "0")}`)
    .replace(/至(?=\d{4})/g, "-")
    .replace(/[/,()]/g, "");
}

function importedBody(content: string, type: ResumeImportItem["type"], meta: ResumeItemMetaSnapshot) {
  const firstLine = content.split(/\r?\n/, 1)[0];
  const primary = comparableImportHeading(meta.primaryTitle);
  if (!primary) return content;
  const title = primary + comparableImportHeading(meta.secondaryTitle);
  const datedTitle = title + comparableImportHeading(meta.dateRangeText);
  const heading = comparableImportHeading(firstLine);
  if ([primary, title, datedTitle, datedTitle + comparableImportHeading(meta.locationText)].includes(heading)) {
    return content.slice(firstLine.length).trimStart();
  }
  if (type === "SKILL") {
    const colon = firstLine.search(/[:：]/);
    if (colon >= 0 && normalizeImportMatchText(firstLine.slice(0, colon)) === normalizeImportMatchText(meta.primaryTitle ?? "")) {
      return content.slice(colon + 1).trimStart();
    }
  }
  return content;
}

export async function inspectResumeImport(db: ImportDb, userId: string, parsed: ParsedResumeImport) {
  const existing = await db.candidateProfile.findUnique({ where: { userId } });
  const conflicts = importProfileFields.filter((field) => {
    const saved = existing?.[field];
    const incoming = parsed.profile[field];
    if (!saved || !incoming) return false;
    return field === "phone"
      ? comparableImportPhone(saved) !== comparableImportPhone(incoming)
      : saved !== incoming;
  });
  let reused = 0;
  for (const section of parsed.sections) for (const item of section.items) {
    if (await existingMaterial(db, userId, item)) reused++;
  }
  const total = parsed.sections.reduce((sum, section) => sum + section.items.length, 0);
  return { conflicts, reused, created: total - reused };
}

async function createMaterial(tx: Prisma.TransactionClient, userId: string, item: ResumeImportItem) {
  const f = item.structuredFields;
  const common = { structuredData: structuredData(item) };
  const companyId = (item.type === "INTERNSHIP" || item.type === "EMPLOYMENT") && f.organization
    ? (await resolveCompany(f.organization, userId, tx)).id : null;
  const details = {
    EDUCATION: { ...common, institution: f.institution, degree: f.degree, fieldOfStudy: f.fieldOfStudy, locationText: f.location },
    INTERNSHIP: { ...common, companyId, organizationName: f.organization, roleTitle: f.role, locationText: f.location },
    EMPLOYMENT: { ...common, companyId, organizationName: f.organization, roleTitle: f.role, locationText: f.location },
    PROJECT: { ...common, roleTitle: f.role, projectUrl: f.url, organizationName: f.organization },
    RESEARCH: { ...common, institution: f.institution, roleTitle: f.role, field: f.fieldOfStudy },
    PUBLICATION: { ...common, venue: f.venue, authors: f.authors, url: f.url },
    AWARD: { ...common, issuer: f.issuer },
    SKILL: { ...common, skillName: f.skillName ?? item.title, proficiency: f.proficiency },
    CUSTOM: common,
  };
  return tx.careerMaterialItem.create({ data: {
    user: { connect: { id: userId } }, type: item.type, title: item.title,
    notes: item.sourceText, startDate: importDate(f.startDate), endDate: importDate(f.endDate),
    isCurrent: /^(至今|现在|Present|Current)$/i.test(f.endDate ?? ""),
    origin: "IMPORT", verificationStatus: "USER_CONFIRMED",
    [detailKeys[item.type]]: { create: details[item.type] },
  } });
}

/** sha256 over the canonical selection — the I6 replay signature. */
const confirmedSelectionSha = (selection: ResolvedImportSelection) =>
  createHash("sha256").update(canonicalImportSelection(selection)).digest("hex");

export async function persistResumeImport(db: PrismaClient, userId: string, input: {
  requestId: string; name: string; rawText: string; parsed: ParsedResumeImport;
  resolvedConnectionId: string; resolvedModel: string;
  /** Signed Managed provenance from preview execution — persisted verbatim. */
  managedAiProvenance?: string | null;
  /** Raw confirm selection payload — validated against the signed parse. */
  selection?: ImportSelectionPayload;
}, env?: NodeJS.ProcessEnv) {
  await assertResumeV1Writable(db, env);
  // I5 step 1: the COMPLETE signed result must validate verbatim — an
  // exclusion can never launder a malformed item out of the check.
  const parsed = validateResumeImport(input.parsed, input.rawText);
  // I5 step 2: only then validate the selection and derive the subset.
  const selection = resolveImportSelection(parsed, input.selection);
  const kept = selectImportSubset(parsed, selection);
  const selectionSha = confirmedSelectionSha(selection);
  if (input.managedAiProvenance) {
    // Confirm must never persist a binding whose provenance contradicts
    // the locked pair — decode order is identical to every other lock.
    managedLockFromRow({
      managedAiProvenance: input.managedAiProvenance,
      resolvedConnectionId: input.resolvedConnectionId,
      resolvedModel: input.resolvedModel,
    });
  }
  const replay = () => db.resumeVariant.findFirst({ where: { id: input.requestId, userId } });
  // I6: an existing variant is the committed selection. Same signature (or
  // the legacy default-only case) replays; a different one refuses rather
  // than quietly swapping the confirmed result.
  const assertReplayable = async () => {
    const stored = await readConfirmedImportSelectionSha(db, userId, input.requestId);
    if (stored === selectionSha || (stored === null && isDefaultImportSelection(selection))) return;
    throw new Error("IMPORT_CONFIRMATION_IMMUTABLE");
  };
  const previous = await replay();
  if (previous) {
    await assertReplayable();
    return previous;
  }
  try {
    return await new ResumeVariantService(db, userId, env).createImportedDraft({
      id: input.requestId, name: input.name, resolvedConnectionId: input.resolvedConnectionId, resolvedModel: input.resolvedModel,
      managedAiProvenance: input.managedAiProvenance ?? null,
    }, async (tx, versionId) => {
      const existingProfile = await tx.candidateProfile.findUnique({ where: { userId } });
      let profile = existingProfile;
      if (!selection.excludeProfileImport) {
        const fill: Record<string, string> = {};
        for (const field of importProfileFields) {
          if (!existingProfile?.[field] && parsed.profile[field]) fill[field] = parsed.profile[field];
        }
        profile = await tx.candidateProfile.upsert({ where: { userId },
          create: { userId, ...fill }, update: fill });
      }
      for (const [sectionOrder, section] of kept.sections.entries()) {
        const createdSection = await tx.resumeVariantSection.create({ data: {
          resumeVariantVersionId: versionId, title: section.title, sortOrder: sectionOrder,
          systemKind: importSectionSystemKind(section),
        } });
        for (const [itemOrder, item] of section.items.entries()) {
          const material = await existingMaterial(tx, userId, item) ?? await createMaterial(tx, userId, item);
          const meta = buildResumeItemMetaFromImport(item);
          const sectionItem = await tx.resumeVariantSectionItem.create({ data: {
            resumeVariantSectionId: createdSection.id, careerMaterialItemId: material.id,
            materialTitleSnapshot: resumeItemMetaMirrorTitle(meta) ?? material.title,
            itemMetaSnapshot: serializeResumeItemMetaSnapshot(meta),
            itemKind: item.type, sortOrder: itemOrder,
          } });
          let sortOrder = 0;
          for (const [expressionOrder, original] of item.expressions.entries()) {
            // Validate and retain original source and evidence; only the draft body omits a duplicated heading.
            const content = expressionOrder === 0 ? importedBody(original, item.type, meta) : original;
            const candidates = item.evidenceCandidates.filter((candidate) => candidate.expressionIndex === expressionOrder);
            const expression = content ? await tx.resumeExpression.create({ data: {
              resumeVariantSectionItemId: sectionItem.id, content, kind: expressionOrder === 0 ? "BODY" : "BULLET", sortOrder: sortOrder++,
              evidenceStatus: candidates.length ? "LINKED" : "UNLINKED",
            } }) : null;
            for (const candidate of candidates) {
              const evidence = await tx.careerEvidence.findFirst({ where: {
                materialItemId: material.id, content: candidate.content, kind: candidate.kind, archivedAt: null,
              } }) ?? await tx.careerEvidence.create({ data: {
                materialItemId: material.id, content: candidate.content, kind: candidate.kind,
                metricText: candidate.kind === "METRIC" ? candidate.content : null,
                origin: "IMPORT", verificationStatus: "USER_CONFIRMED", sortOrder: expressionOrder,
              } });
              if (!expression) continue;
              await tx.resumeExpressionEvidence.upsert({
                where: { resumeExpressionId_careerEvidenceId: { resumeExpressionId: expression.id, careerEvidenceId: evidence.id } },
                update: {}, create: {
                  resumeExpressionId: expression.id, careerEvidenceId: evidence.id,
                  evidenceContentSnapshot: evidence.content, evidenceHashSnapshot: hashEvidenceContent(evidence.content),
                  evidenceUpdatedAtSnapshot: evidence.updatedAt,
                },
              });
            }
          }
        }
      }
      // The selection and version commit together. The cached model output
      // stays untouched, and an existing signature can never be overwritten.
      const recorded = await tx.resumeImportAttempt.updateMany({
        where: {
          id: input.requestId, userId,
          OR: [{ confirmedSelectionSha: null }, { confirmedSelectionSha: selectionSha }],
        },
        data: { confirmedSelectionSha: selectionSha },
      });
      if (recorded.count !== 1) {
        const attempt = await tx.resumeImportAttempt.findFirst({
          where: { id: input.requestId, userId }, select: { id: true },
        });
        throw new Error(attempt ? "IMPORT_CONFIRMATION_IMMUTABLE" : "IMPORT_ATTEMPT_REQUIRED");
      }
      return buildResumeHeaderSnapshot(profile);
    });
  } catch (error) {
    // A competing confirm can win the primary-key race. No staging table needed.
    const winner = await replay();
    if (winner) {
      await assertReplayable();
      return winner;
    }
    throw error;
  }
}

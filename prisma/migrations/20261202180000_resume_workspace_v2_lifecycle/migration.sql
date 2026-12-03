-- RESUME-WORKSPACE-V2 Phase 1 additive lifecycle schema.
ALTER TABLE "User" ADD COLUMN "defaultResumeVariantId" TEXT REFERENCES "ResumeVariant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ResumeVariantVersion" ADD COLUMN "label" TEXT;
ALTER TABLE "ResumeVariantSectionItem" ADD COLUMN "itemMetaSnapshot" TEXT;

import { auth } from "@/auth";
import prisma from "@/lib/db";
import { notFound } from "next/navigation";
import { assertResumeV1Readable } from "@/lib/career/capabilities";
import { ResumeVariantService } from "@/lib/career/resumeVariantService";
import { ResumePreview } from "@/components/career/resume-variant/ResumePreview";
import { ResumePrintReady } from "@/components/career/resume-variant/ResumePrintReady";
import { parseResumeLayoutConfig } from "@/lib/career/resumeLayoutConfig";
import "./print.css";

export const dynamic = "force-dynamic";

export default async function ResumePrintPage({ params }: { params: Promise<{ versionId: string }> }) {
  const session = await auth();
  if (!session?.user?.id) notFound();
  const { versionId } = await params;
  let version;
  try {
    await assertResumeV1Readable(prisma);
    version = await new ResumeVariantService(prisma, session.user.id).getVersion(versionId);
    if (version.status !== "DRAFT" && version.status !== "FROZEN" && version.status !== "SUBMITTED") notFound();
  } catch { notFound(); }
  const layout = parseResumeLayoutConfig(version.layoutConfig);
  return (
    <main>
      <ResumePreview print headerSnapshot={version.headerSnapshot} sections={version.sections} layoutConfig={version.layoutConfig} />
      <ResumePrintReady versionId={version.id} />
      <style>{`@page { size: A4 portrait; margin: ${layout.marginMm}mm; }`}</style>
    </main>
  );
}

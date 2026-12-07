import prisma from "@/lib/db";
import { getServerI18n } from "@/i18n/server";
import { getCurrentUser } from "@/utils/user.utils";
import { canMutateJobsSurface } from "@/lib/career/freshSurfacePolicy";
import { resolveCareerRuntimeMode } from "@/lib/career/runtimeMode";
import { listPatrolDashboard } from "@/lib/patrol/service";
import { PatrolDashboardClient } from "@/components/patrol/PatrolDashboardClient";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: t("patrol.title") };
}

export default async function PatrolPage() {
  const user = await getCurrentUser();
  if (!user) return null;
  const [initialData, runtime] = await Promise.all([
    listPatrolDashboard(user.id),
    resolveCareerRuntimeMode(prisma),
  ]);
  return (
    <div className="col-span-3 min-w-0">
      <PatrolDashboardClient
        initialData={initialData}
        jobMutationsEnabled={canMutateJobsSurface(runtime)}
      />
    </div>
  );
}

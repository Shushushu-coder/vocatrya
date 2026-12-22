import { getServerI18n } from "@/i18n/server";
import { getCurrentUser } from "@/utils/user.utils";
import {
  listCareerConsultingAdvisorSuggestions,
  listCareerConsultingNotes,
} from "@/lib/consultingNotes/service";
import { ConsultingNotesClient } from "@/components/consulting-notes/ConsultingNotesClient";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: t("consultingNotes.title") };
}

export default async function ConsultingNotesPage() {
  const user = await getCurrentUser();
  if (!user) return null;
  const [notes, advisorSuggestions] = await Promise.all([
    listCareerConsultingNotes(user.id, { includeArchived: true }),
    listCareerConsultingAdvisorSuggestions(user.id),
  ]);

  return (
    <div className="col-span-3 min-w-0">
      <ConsultingNotesClient
        initialNotes={notes}
        advisorSuggestions={advisorSuggestions}
      />
    </div>
  );
}

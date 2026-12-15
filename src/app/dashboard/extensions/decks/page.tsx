import { getServerI18n } from "@/i18n/server";
import { getCurrentUser } from "@/utils/user.utils";
import { listPresentationDecks } from "@/lib/decks/service";
import { DecksListClient } from "@/components/decks/DecksListClient";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: t("decks.title") };
}

export default async function DecksPage() {
  const user = await getCurrentUser();
  if (!user) return null;
  const initialDecks = await listPresentationDecks(user.id, { includeArchived: true });
  return (
    <div className="col-span-3 min-w-0">
      <DecksListClient initialDecks={initialDecks} />
    </div>
  );
}

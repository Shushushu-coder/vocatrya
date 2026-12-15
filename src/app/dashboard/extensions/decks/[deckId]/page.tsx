import { notFound } from "next/navigation";
import { getServerI18n } from "@/i18n/server";
import { getCurrentUser } from "@/utils/user.utils";
import { getPresentationDeck } from "@/lib/decks/service";
import { resolveDeckSourceLink } from "@/lib/decks/source";
import { DeckEditorClient } from "@/components/decks/DeckEditorClient";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: t("decks.title") };
}

export default async function DeckEditorPage({
  params,
}: {
  params: Promise<{ deckId: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) return null;
  const { deckId } = await params;
  let deck;
  try {
    deck = await getPresentationDeck(user.id, deckId);
  } catch {
    notFound();
  }
  const sourceLink = await resolveDeckSourceLink(user.id, deck.sourceType, deck.sourceId);
  return (
    <div className="col-span-3 min-w-0">
      <DeckEditorClient initialDeck={deck} sourceLink={sourceLink} />
    </div>
  );
}

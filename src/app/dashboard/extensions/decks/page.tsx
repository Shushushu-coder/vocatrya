import { getServerI18n } from "@/i18n/server";
import { getCurrentUser } from "@/utils/user.utils";
import { listPresentationDecks } from "@/lib/decks/service";
import { listDeckAiSourceOptions } from "@/lib/decks/source";
import { DECK_SOURCE_TYPES, type DeckSourceType } from "@/lib/decks/types";
import { DecksListClient } from "@/components/decks/DecksListClient";

export async function generateMetadata() {
  const { t } = await getServerI18n();
  return { title: t("decks.title") };
}

function firstParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() ? first.trim() : null;
}

export default async function DecksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getCurrentUser();
  if (!user) return null;
  const query = await searchParams;
  const createFrom = firstParam(query.createFrom);
  const sourceId = firstParam(query.sourceId);
  const requestedType: DeckSourceType | null =
    createFrom && (DECK_SOURCE_TYPES as readonly string[]).includes(createFrom)
      ? (createFrom as DeckSourceType)
      : null;
  const [initialDecks, aiSourceOptions] = await Promise.all([
    listPresentationDecks(user.id, { includeArchived: true }),
    listDeckAiSourceOptions(
      user.id,
      undefined,
      requestedType && sourceId ? { type: requestedType, sourceId } : null,
    ),
  ]);

  const sourceExists = Boolean(
    requestedType &&
      sourceId &&
      (requestedType === "CAREER_MATERIAL"
        ? aiSourceOptions.careerMaterials.some((item) => item.id === sourceId)
        : aiSourceOptions.interviewDebriefs.some((item) => item.id === sourceId)),
  );

  return (
    <div className="col-span-3 min-w-0">
      <DecksListClient
        initialDecks={initialDecks}
        aiSourceOptions={aiSourceOptions}
        aiInitialOpen={requestedType !== null}
        aiInitialSourceType={requestedType}
        aiInitialSourceId={sourceExists ? sourceId : null}
        aiInitialSourceMissing={Boolean(requestedType && sourceId && !sourceExists)}
      />
    </div>
  );
}

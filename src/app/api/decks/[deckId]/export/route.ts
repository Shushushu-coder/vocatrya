import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { getServerI18n } from "@/i18n/server";
import { createDeckSceneCopy } from "@/lib/decks/layout";
import { DeckServiceError, getPresentationDeck } from "@/lib/decks/service";
import { getDeckTheme } from "@/lib/decks/themes";
import { log } from "@/lib/telemetry";

function contentDisposition(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

// A route handler rather than a server action: server actions cannot stream a
// binary PPTX/PDF response. Auth middleware covers /api/*; auth() here is
// defense in depth and ownership is enforced again by the service query.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ deckId: string }> },
) {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { deckId } = await params;
  const format = request.nextUrl.searchParams.get("format");
  if (format !== "pptx" && format !== "pdf") {
    return NextResponse.json({ error: "Unsupported export format" }, { status: 400 });
  }

  try {
    const deck = await getPresentationDeck(userId, deckId);
    const { t } = await getServerI18n();
    const theme = getDeckTheme(deck.themeId);
    const copy = createDeckSceneCopy(t);
    const safeTitle = deck.title.trim().replace(/[\\/:*?"<>|]/g, "-").slice(0, 80) || "deck";
    const result =
      format === "pptx"
        ? {
            buffer: await (await import("@/lib/decks/pptx")).exportDeckToPptx({
              title: deck.title,
              slides: deck.slides,
              theme,
              copy,
              notesLabels: {
                speakerNotes: t("decks.editor.speakerNotes"),
                defenseNotes: t("decks.editor.defenseNotes"),
              },
            }),
            fileName: `${safeTitle}.pptx`,
            contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
          }
        : {
            buffer: await (await import("@/lib/decks/pdf")).exportDeckToPdf({
              title: deck.title,
              slides: deck.slides,
              theme,
              copy,
            }),
            fileName: `${safeTitle}.pdf`,
            contentType: "application/pdf",
          };

    return new NextResponse(new Uint8Array(result.buffer), {
      headers: {
        "Content-Type": result.contentType,
        "Content-Disposition": contentDisposition(result.fileName),
        "Content-Length": String(result.buffer.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof DeckServiceError && error.code === "DECK_NOT_FOUND") {
      return NextResponse.json({ error: "Presentation deck not found" }, { status: 404 });
    }
    log.error("[decks] export failed", {
      deckId,
      format,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: "Presentation deck export failed" }, { status: 500 });
  }
}

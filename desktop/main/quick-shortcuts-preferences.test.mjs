import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { registerQuickShortcutsPreferencesIpc } = createRequire(import.meta.url)(
  "./quick-shortcuts-preferences.js",
);

const snapshot = JSON.stringify({ items: ["addJob", "settings:data-privacy"] });
const emptySnapshot = JSON.stringify({ items: [] });

function bridge(filePath, fsImpl) {
  const handlers = new Map();
  const mainFrame = { url: "http://127.0.0.1:4321/dashboard" };
  const win = { isDestroyed: () => false, webContents: { mainFrame } };
  const controller = registerQuickShortcutsPreferencesIpc({
    ipcMain: { on: (name, fn) => handlers.set(name, fn) },
    filePath,
    fsImpl,
    getWindow: () => win,
    getOrigin: () => "http://127.0.0.1:4321",
  });
  const request = (operation, value, overrides = {}) => {
    const event = { sender: win.webContents, senderFrame: mainFrame, ...overrides };
    handlers.get(`quickShortcutsPreferences:${operation}`)(event, value);
    return event.returnValue;
  };
  request.flush = controller.flush;
  return request;
}

describe("quick shortcuts preferences", () => {
  it("persists pinned shortcut ids across sessions and rejects invalid snapshots", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-quick-shortcuts-"));
    try {
      const file = path.join(dir, "config", "quick-shortcuts-preferences.json");
      const first = bridge(file);
      expect(first("read")).toEqual({ ok: true, value: null });
      expect(first("write", emptySnapshot)).toEqual({ ok: true, value: emptySnapshot });
      await first.flush();
      expect(bridge(file)("read")).toEqual({ ok: true, value: emptySnapshot });
      expect(fs.readdirSync(path.dirname(file))).toEqual([
        "quick-shortcuts-preferences.json",
      ]);

      // Deduplicates valid ids and rejects unknown keys or malformed ids.
      expect(
        first("write", JSON.stringify({ items: ["addJob", "addJob", "skill:deck-builder"] })),
      ).toEqual({
        ok: true,
        value: JSON.stringify({ items: ["addJob", "skill:deck-builder"] }),
      });
      expect(first("write", JSON.stringify({ items: [""] }))).toEqual({ ok: false });
      expect(first("write", JSON.stringify({ items: [], extra: true }))).toEqual({
        ok: false,
      });
      expect(first("write", JSON.stringify({ items: "addJob" }))).toEqual({ ok: false });
      expect(first("read").value).toBe(
        JSON.stringify({ items: ["addJob", "skill:deck-builder"] }),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects foreign contents, subframes, and foreign origins before touching storage", () => {
    const request = bridge("unused", {
      readFileSync: () => {
        throw new Error("must not read");
      },
    });
    expect(request("read", null, { sender: {} })).toEqual({ ok: false });
    expect(
      request("write", snapshot, { senderFrame: { url: "https://foreign.test" } }),
    ).toEqual({ ok: false });
    expect(
      request("write", snapshot, {
        senderFrame: { url: "http://127.0.0.1:4321/dashboard" },
      }),
    ).toEqual({ ok: false });
  });
});

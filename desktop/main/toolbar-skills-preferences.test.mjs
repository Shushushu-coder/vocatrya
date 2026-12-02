import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { registerToolbarSkillsPreferencesIpc } = createRequire(import.meta.url)(
  "./toolbar-skills-preferences.js",
);

const snapshot = JSON.stringify({ enabled: ["resume-evidence"] });
const emptySnapshot = JSON.stringify({ enabled: [] });

function bridge(filePath, fsImpl) {
  const handlers = new Map();
  const mainFrame = { url: "http://127.0.0.1:4321/dashboard/extensions" };
  const win = { isDestroyed: () => false, webContents: { mainFrame } };
  const controller = registerToolbarSkillsPreferencesIpc({
    ipcMain: { on: (name, fn) => handlers.set(name, fn) },
    filePath,
    fsImpl,
    getWindow: () => win,
    getOrigin: () => "http://127.0.0.1:4321",
  });
  const request = (operation, value, overrides = {}) => {
    const event = { sender: win.webContents, senderFrame: mainFrame, ...overrides };
    handlers.get(`toolbarSkillsPreferences:${operation}`)(event, value);
    return event.returnValue;
  };
  request.flush = controller.flush;
  return request;
}

describe("toolbar skills preferences", () => {
  it("persists enabled skill toggles across sessions and rejects invalid snapshots", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vocatrya-toolbar-skills-"));
    try {
      const file = path.join(dir, "config", "toolbar-skills-preferences.json");
      const first = bridge(file);
      expect(first("read")).toEqual({ ok: true, value: null });
      expect(first("write", emptySnapshot)).toEqual({ ok: true, value: emptySnapshot });
      await first.flush();
      expect(bridge(file)("read")).toEqual({ ok: true, value: emptySnapshot });
      expect(fs.readdirSync(path.dirname(file))).toEqual([
        "toolbar-skills-preferences.json",
      ]);

      // Deduplicates valid ids and rejects unknown keys or malformed ids.
      expect(
        first("write", JSON.stringify({ enabled: ["resume-evidence", "resume-evidence"] })),
      ).toEqual({ ok: true, value: snapshot });
      expect(first("write", JSON.stringify({ enabled: ["../bad"] }))).toEqual({
        ok: false,
      });
      expect(first("write", JSON.stringify({ enabled: [], extra: true }))).toEqual({
        ok: false,
      });
      expect(first("read").value).toBe(snapshot);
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
        senderFrame: { url: "http://127.0.0.1:4321/dashboard/extensions" },
      }),
    ).toEqual({ ok: false });
  });
});

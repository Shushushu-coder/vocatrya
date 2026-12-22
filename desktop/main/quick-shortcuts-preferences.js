// Dashboard quick-launch shortcut pins must outlive the backend's ephemeral
// loopback port — localStorage is partitioned per origin (port included), so
// a new port would silently restore the defaults. The snapshot lives in the
// app-owned device config file instead.
const { registerSnapshotPreferenceIpc } = require("./snapshot-preference");

const MAX_ITEMS = 16;
const MAX_ID_LENGTH = 128;

function validateSnapshot(raw) {
  if (typeof raw !== "string" || raw.length > 8192) {
    throw new Error("Invalid quick shortcuts preferences");
  }
  const value = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.items) ||
    value.items.length > MAX_ITEMS
  ) {
    throw new Error("Invalid quick shortcuts preferences");
  }
  const items = [];
  const seen = new Set();
  for (const id of value.items) {
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID_LENGTH) {
      throw new Error("Invalid quick shortcuts preferences");
    }
    if (!seen.has(id)) {
      seen.add(id);
      items.push(id);
    }
  }
  return JSON.stringify({ items });
}

function registerQuickShortcutsPreferencesIpc(options) {
  return registerSnapshotPreferenceIpc({
    ...options,
    validate: validateSnapshot,
    channels: {
      read: "quickShortcutsPreferences:read",
      write: "quickShortcutsPreferences:write",
    },
  });
}

module.exports = { registerQuickShortcutsPreferencesIpc };

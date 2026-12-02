// Agent toolbar skill toggles must outlive the backend's ephemeral loopback port.
const { registerSnapshotPreferenceIpc } = require("./snapshot-preference");

const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function validateSnapshot(raw) {
  if (typeof raw !== "string" || raw.length > 4096) {
    throw new Error("Invalid toolbar skills preferences");
  }
  const value = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.enabled) ||
    value.enabled.length > 64
  ) {
    throw new Error("Invalid toolbar skills preferences");
  }
  const deduped = [];
  const seen = new Set();
  for (const id of value.enabled) {
    if (typeof id !== "string" || !SKILL_ID_RE.test(id)) {
      throw new Error("Invalid toolbar skills preferences");
    }
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }
  return JSON.stringify({ enabled: deduped });
}

function registerToolbarSkillsPreferencesIpc(options) {
  return registerSnapshotPreferenceIpc({
    ...options,
    validate: validateSnapshot,
    channels: {
      read: "toolbarSkillsPreferences:read",
      write: "toolbarSkillsPreferences:write",
    },
  });
}

module.exports = { registerToolbarSkillsPreferencesIpc };

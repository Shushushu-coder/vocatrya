// Validated device preference snapshot — the app-owned config file that a
// device-local renderer preference lives in so it outlives the backend's
// ephemeral loopback port. Callers supply the domain validator and the
// channel names; this module owns caching, atomic writes and sender checks.
const fs = require("node:fs");
const path = require("node:path");

function registerSnapshotPreferenceIpc({ ipcMain, filePath, getWindow, getOrigin, channels, validate, fsImpl = fs }) {
  let loaded = false;
  let snapshot = null;
  let persistQueued = false;
  let persistChain = Promise.resolve();
  let lastPersistError = null;

  const promises = fsImpl.promises || null;
  const callAsync = async (method, args) => {
    if (promises?.[method]) return promises[method](...args);
    if (typeof fsImpl[method] === "function") return fsImpl[method](...args);
    return fsImpl[`${method}Sync`](...args);
  };

  async function persistSnapshot(value) {
    await callAsync("mkdir", [path.dirname(filePath), { recursive: true }]);
    const temporary = `${filePath}.${process.pid}.tmp`;
    try {
      await callAsync("writeFile", [temporary, value, "utf8"]);
      await callAsync("rename", [temporary, filePath]);
    } catch (error) {
      try { await callAsync("rm", [temporary, { force: true }]); } catch { /* Preserve the write failure. */ }
      throw error;
    }
  }

  function schedulePersist() {
    persistQueued = true;
    persistChain = persistChain.then(async () => {
      while (persistQueued) {
        persistQueued = false;
        const value = snapshot;
        try {
          await persistSnapshot(value);
          lastPersistError = null;
        } catch (error) {
          // The synchronous IPC contract already acknowledged the in-memory
          // write. Keep the newer snapshot resident and retry with the next
          // write rather than blocking the window message loop on disk I/O.
          lastPersistError = error;
        }
      }
    });
    return persistChain;
  }

  function read() {
    if (!loaded) {
      try { snapshot = validate(fsImpl.readFileSync(filePath, "utf8")); }
      catch (error) {
        // Missing/corrupt snapshots use defaults. I/O failures remain failures.
        if (error.code && error.code !== "ENOENT") throw error;
      }
      loaded = true;
    }
    return snapshot;
  }
  function write(raw) {
    const next = validate(raw);
    snapshot = next;
    loaded = true;
    schedulePersist();
    return next;
  }
  function flush() {
    return persistChain.then(() => {
      if (lastPersistError) throw lastPersistError;
    });
  }
  const handlers = {
    [channels.read]: () => read(),
    [channels.write]: (_event, raw) => write(raw),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.on(channel, (event, raw) => {
      try {
        const win = getWindow();
        if (!win || win.isDestroyed() || event.sender !== win.webContents ||
            event.senderFrame !== win.webContents.mainFrame ||
            new URL(event.senderFrame.url).origin !== getOrigin()) throw new Error("Untrusted sender");
        event.returnValue = { ok: true, value: handler(event, raw) };
      } catch {
        event.returnValue = { ok: false };
      }
    });
  }
  return { read, write, flush };
}

module.exports = { registerSnapshotPreferenceIpc };

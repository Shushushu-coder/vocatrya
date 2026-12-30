const path = require("node:path");

// ICO 16/24px entries are explicit Optical symbols. All larger entries are
// byte-identical to static icon.ico, so Electron's ICON_BIG stays app identity.
function registerWindowThemeIpc({ ipcMain, nativeTheme, window, origin, assetsRoot, platform = process.platform, titleBarOverlay }) {
  const channel = "window:setTheme";
  ipcMain.handle(channel, (event, theme, preference = theme) => {
    if (window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        new URL(event.senderFrame.url).origin !== origin) {
      throw new Error("Untrusted window theme sender");
    }
    if (theme !== "light" && theme !== "dark") throw new Error("Invalid resolved theme");
    if (preference !== "system" && preference !== theme) throw new Error("Invalid theme preference");
    if (platform !== "win32" && platform !== "darwin") return;
    // Match native chrome for explicit overrides, but leave the OS media query
    // live in System mode so next-themes can keep following system changes.
    nativeTheme.themeSource = preference;
    if (platform === "darwin") return;
    window.setIcon(path.join(assetsRoot, theme === "dark"
      ? "native-window-light-symbol.ico" : "native-window-dark-symbol.ico"));
    // The caption-button overlay must match the renderer-drawn titlebar,
    // which uses --background/--foreground (globals.css).
    try {
      window.setTitleBarOverlay(typeof titleBarOverlay === "function"
        ? titleBarOverlay(theme)
        : theme === "dark"
          ? { height: 36, color: "#09090b", symbolColor: "#e4e4e7" }
          : { height: 36, color: "#ffffff", symbolColor: "#020817" });
    } catch {
      // Pre-overlay Electron builds: icon swap above still applies.
    }
  });
  return () => ipcMain.removeHandler(channel);
}

module.exports = { registerWindowThemeIpc };

// Git-discovery boundary for managed per-turn working directories.
//
// Several agent CLIs walk up the filesystem from cwd looking for a git
// root and then treat <gitroot> level configuration as project scope —
// Grok reads <gitroot>/.grok/config.toml plus vendor plugin trees
// (.claude/plugins marketplaces), gemini-lineage CLIs discover GEMINI.md
// context files on the way up. The Vocatrya temp cwd always lives under
// the real user home, so when any ancestor is a git repository (verified
// on the dev machine: ~ itself is a dotfiles repo) host configuration
// silently becomes the "project" config of every managed turn — leaking
// host permission_mode (e.g. always-approve), marketplace sources,
// plugins, MCP servers and instructions past the profile-env redirection.
//
// Verified with `grok inspect` on grok 1.0.106: a minimal hand-written
// .git skeleton inside the workdir bounds the walk at the Vocatrya-owned
// directory — inspect then reports Git root=<workdir>, Config Sources
// Project: (none), Plugins: (none), Marketplaces: (none). An empty .git
// directory does NOT stop discovery (the repo must parse); this skeleton
// does, and it needs no git CLI on the machine.
//
// Idempotent within one workdir; write failure throws so the turn fails
// closed rather than running with an unproven isolation boundary.
const fs = require("node:fs");
const path = require("node:path");

function writeGitDiscoveryBoundary(workingDirectory) {
  const gitDir = path.join(workingDirectory, ".git");
  if (fs.existsSync(path.join(gitDir, "HEAD"))) return;
  fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true });
  fs.mkdirSync(path.join(gitDir, "refs"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(
    path.join(gitDir, "config"),
    "[core]\n\trepositoryformatversion = 0\n\tbare = false\n",
    "utf8",
  );
}

module.exports = { writeGitDiscoveryBoundary };

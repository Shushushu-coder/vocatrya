# 在 Mac 上使用 Vocatrya

已发布 [v1.6.8 Apple 芯片预览版](https://github.com/Shushushu-coder/vocatrya/releases/tag/v1.6.8)，适用于 M 系列 Mac。Intel 构建路径已配置，尚未在 Intel Mac 上构建和验收。预览版使用本地临时签名（ad hoc），没有 Developer ID 签名或 Apple 公证。

## 打开应用

下载 `Vocatrya-1.6.8-mac-arm64.zip` 并解压。把 `Vocatrya.app` 移到「应用程序」或个人目录下的 `~/Applications`，再双击打开。如果 macOS 提示无法验证开发者，请核实来源。仅在确信下载可信时，按照 [Apple 的说明](https://support.apple.com/zh-cn/102445) 在「系统设置 → 隐私与安全性」中选择「仍要打开」。更新后系统可能再次询问。

应用自带 Node、Prisma 和 SQLite 所需的原生组件，运行时无需安装 npm。首次启动会创建数据库，可以在注册页创建本机账号。关闭窗口后，在 Dock 中点击图标即可重新打开。按 ⌘Q 完全退出。

数据位于 `~/Library/Application Support/Vocatrya/`。其中 `data/` 保存数据库，`files/` 保存上传内容，`backups/` 保存迁移备份，`logs/` 保存启动和数据库日志。应用通过 Electron safeStorage 和 macOS 钥匙串保护本地密钥。单独复制数据库或密钥文件到另一台设备不能保证恢复已保存的凭据。

## 从源码构建

请使用 `main` 分支或 [Mac 预览版源码](https://github.com/Shushushu-coder/vocatrya/tree/3f7a3672c08352b73616fdb4bcf1d9cac34a59c3)。`v1.6.8` 标签早于 Mac 移植。使用与目标芯片匹配的 Node.js 22 和 npm。在 Apple Silicon 上使用 arm64，在 Intel 上使用 x64。两个架构应独立安装依赖和构建，不能复用另一架构的 node_modules 或 .next。在仓库根目录执行以下命令。

```sh
npm ci
npm run desktop:installer
npm run desktop:installer:verify
npm run test:e2e:mac
```

首次构建需要联网下载依赖、Electron 和官方 Node.js 22.24.0 归档。脚本会核对归档和可执行文件的 SHA-256。已有归档时可以设置 `DESKTOP_NODE_ARCHIVE` 指向它。Mac 打包命令会生成 Prisma Client，并在未设置 NODE_OPTIONS 时为 Next.js 分配 8 GB 堆上限。

产物在 `.codex-tmp/mac-installer/dist/`，包含 `mac-arm64/Vocatrya.app`（Intel 为 `mac/Vocatrya.app`）、架构对应的 ZIP、签名校验文件和 `SHA256SUMS.txt`。只需要 .app 时可以用 `npm run desktop:package`。再次打包前先退出该目录中的应用，打包脚本会重建输出目录。

## 用 CLI 登录 AI 账号

在「设置 → AI 服务 → Agent 账号登录」中选择连接。请先安装对应工具的官方 macOS 版本。应用检查用户的 `~/.local/bin`、`~/.npm-global/bin`、Homebrew、系统 PATH 和部分厂商安装目录。只安装在自定义 shell 环境中的命令可能无法被从 Finder 启动的应用发现。安装和升级 CLI 请使用厂商的工具。

| 工具 | 检测的命令 | 授权方式 |
| --- | --- | --- |
| OpenAI Codex | `codex` | 浏览器登录 ChatGPT |
| Claude Code | `claude` | 浏览器登录 Claude.ai |
| Grok | `grok` | OAuth 授权页 |
| Cursor | `cursor-agent` | 浏览器登录 |
| OpenCode | `opencode` | 在终端选择服务商支持的方式，例如 GitHub Copilot 或 OpenCode Go |
| Devin | `devin` | 在终端按官方提示登录 |
| Antigravity | `agy` | 终端和浏览器授权 |

应用在登录完成后调用 CLI 的状态命令或协议探针。每个连接都有独立的本地配置目录。Codex 使用该目录下的文件存储凭据，请保护好整个数据目录。部分 CLI 仍可能访问共用的系统钥匙串，不能保证任意两个同厂商账号可同时隔离登录。授权和切换账号时请核对身份。连接成功与当前版本是否支持推理、流式输出或原生会话分别判断。应用保留原有的版本和能力检查。

当前测试范围包括七种工具的命令、独立环境和模拟交互。真实厂商的授权、账号套餐与模型调用需逐项验收。也可以在 AI 服务中使用 API Key。

## 应用内更新

安装版会在启动时和运行期间检查 GitHub Releases，也能点击标题栏版本号手动检查。可选稳定或 RC 通道。只会提示有对应架构 ZIP 和签名校验文件的新版本。下载完成后选择「安装并重启」。请先保存工作，确保应用位于自己可写的目录（例如 `~/Applications`），不要在只读磁盘映像中更新。

首次构建默认生成独立的更新签名密钥。自行构建的应用只能验证对应密钥签发的更新，如需使用项目发布的自动更新，请安装 Releases 中的预览版。

构建时生成的更新签名私钥位于 `~/Library/Application Support/Vocatrya Build/update-signing.pem`，与用户数据目录分开。请将它安全备份，切勿放进代码库、应用包或 GitHub Releases。在另一台构建机上通过 `VOCATRYA_UPDATE_KEY_FILE` 指定同一把 Ed25519 私钥的绝对路径，文件权限设为 600。若丢失旧私钥，需要手动安装带新公钥的版本。

发布时提升 package.json 中的版本并准备对应的 release-notes 文件。在对应版本标签的 GitHub Release 中为每种架构同时上传下列两个文件。Windows 的 SHA256SUMS.txt 可以保留。

- `Vocatrya-<版本>-mac-<arm64 或 x64>.zip`
- 同名 ZIP 加上 `.sha256` 后缀，内含摘要和 Ed25519 签名

应用校验签名、下载摘要与暂存文件，再检查解压后的应用标识、架构、版本、更新公钥和代码签名。Developer ID 版本还检查团队身份。更新程序等待应用退出，在同一磁盘替换应用。若系统拒绝打开新应用，会尝试还原旧应用。此机制不能撤销新版启动后的数据库变更。发布前请在副本上验证升级。

## 可选的 Developer ID 签名与 Apple 公证

默认构建无需 Apple 开发者证书。更换构建后，macOS 可能会再次请求访问原应用的钥匙串项目。如需 Apple 公证，请准备 Apple Developer Program 会员资格、带私钥的 Developer ID Application 证书和 notarytool 钥匙串配置。请在本机管理这些凭据，勿写进代码或聊天。

```sh
export VOCATRYA_MAC_IDENTITY='Developer ID Application: 证书持有人 (团队ID)'
export VOCATRYA_NOTARY_PROFILE='已配置的钥匙串配置名'
npm run desktop:installer -- --notarize
```

脚本使用增强运行时，为后端原生组件签名，保留 Node.js Foundation 原签名。只有显式加入 `--notarize` 才会提交给 Apple，获批后装订并验证票据，再生成最终 ZIP 和更新签名。不会自动发布到 GitHub。这一流程还需在具备真实证书和公证凭据的机器上验证。参阅 [Apple Developer ID](https://developer.apple.com/help/glossary/developer-id-certificate/) 和 [Apple 公证指南](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)。

## 验证

`npm run test:e2e:mac` 使用独立临时目录，验证首次注册、职位和简历写入、重启、窗口恢复和应用签名。测试会模拟服务商的在线校验响应，使用临时字符串检查本机密钥存储和重启后的解密，不需要真实 API Key。该测试需要登录 macOS 图形会话。可用 `npm run test:e2e:mac -- /path/to/Vocatrya.app` 测试解压后的副本。

设置 `VOCATRYA_E2E_MOCK_KEYCHAIN=1` 只在独立测试目录模拟钥匙串，无法验证真实钥匙串授权。设置 `VOCATRYA_E2E_CHECK_RELEASE=1` 可在测试中检查 GitHub 版本信息。运行 `node desktop/e2e/mac-update.mjs` 可以在临时目录编译两个测试应用，验证解压、校验、替换和重启，不会替换实际安装的应用。

使用实际打包的引擎验证数据库新建、升级和备份恢复时，运行以下命令。

```sh
VOCATRYA_PACKAGED_TEST_APP_DIR="$PWD/.codex-tmp/mac-installer/dist/mac-arm64/Vocatrya.app" \
  npx vitest run --config desktop/vitest.config.mjs \
  desktop/main/prisma-packaged-integration.test.mjs \
  desktop/main/migration-integration.test.mjs \
  desktop/main/backup-integration.test.mjs
```

仓库的完整桌面套件还包含 Windows 专属的 CLI、PowerShell 和历史 Git 标签用例。请在原有 Windows 环境中验证这些用例。

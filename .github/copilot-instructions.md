# AC-UST 智能体说明

## Chrome 扩展开发

- 本仓库是一个 Chrome 扩展（Manifest V3）。实现任何 Web/扩展功能前，优先使用 `.agents/skills/modern-web-guidance` 和 `.agents/skills/chrome-extensions` 技能获取最新 API 与最佳实践。

- Whenever you are creating or making changes to a Chrome extension, create and manage a CHROMEWEBSTORE.md file. You can use the chrome-extensions skill to learn about the format of this file.

- 商店上架材料统一维护在 `商店/CHROMEWEBSTORE.md`（根目录 `CHROMEWEBSTORE.md` 只是指向它的兼容索引）。修改 `manifest.json` 权限时，同步更新其中的权限理由说明。

## 验证

- 改动后运行任务 `AC-UST: Full suite (WSL)`（架构校验、文档校验、构建、单元测试）。

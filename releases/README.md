# AC-UST Releases

## 安装方式

### 方式一：Chrome Web Store / Edge Add-ons（推荐）

待上架后，直接在商店搜索 AC-UST 一键安装，支持自动更新。

### 方式二：Load Unpacked（开发者）

1. 克隆或[下载 ZIP](https://github.com/BelugaRex/ac-ust/archive/refs/heads/main.zip) 解压
2. 打开 `chrome://extensions` 或 `edge://extensions`
3. 开启右上角 **开发者模式**（Developer mode）
4. 点击 **加载已解压的扩展程序**（Load unpacked）
5. 选择 `dist/` 文件夹（不是源码根目录）

> 如果仓库没有预构建的 `dist/`，先运行 `bash ./build.sh`（WSL/Linux，需 Python 3）生成。

## ZIP 包

`bash ./build.sh` 生成的 `.zip` 文件用于上传 Chrome Web Store / Edge Add-ons，
不是给终端用户直接安装的。

### ZIP 的保留与清理

`releases/` 只保留**最近 3 版** ZIP（`build.sh` 打包成功后自动执行
`python3 tools/clean-releases.py --keep 3 --protect <刚打好的版本>`）。
理由：ZIP 全部被 `.gitignore` 的 `*.zip` 排除、不进 Git；历史版本的 SHA-256
已逐条归档在 `.vscode/skills/planning-with-files/` 的 progress 归档里
（哈希可查、二进制不必留）；本地唯一需要的是「当前准备上传商店的那一版」
加一版回退余量。

手动清理（VS Code 任务 `AC-UST: Clean releases (WSL)` 同效）：

```bash
python3 tools/clean-releases.py --keep 3    # 保留最近 3 版
python3 tools/clean-releases.py --dry-run   # 只列将删清单
python3 tools/clean-releases.py --keep 5    # 想多留几版时
```

只有 `ac-ust-v<x.y.z>.zip` 形状的文件会被删；`README.md` 等一律保留，
manifest.json 当前版本的 ZIP 与 `--protect` 指定的版本永远不删。

## 反馈

如有问题请提交 [GitHub Issue](https://github.com/BelugaRex/ac-ust/issues)。

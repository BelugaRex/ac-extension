#!/usr/bin/env python3
"""AC-UST releases/ 定期清理：ZIP 只留最近 N 版，防止本地构建产物无限堆积。

背景：每次版本 bump 跑 `bash ./build.sh` 都会在 releases/ 落一个
`ac-ust-v<semver>.zip`（v0.8.0 → v0.9.51 已 52 个、12MB）。这些 ZIP：
  - 全部被 .gitignore 的 `*.zip` 排除，不在 Git 里，丢了对仓库无损失；
  - 唯一现存价值是「当前准备上传商店的那一版」+ 回退一版的余量；
  - 历史版本的 SHA-256 已逐条归档在 `.vscode/skills/planning-with-files/`
    的 progress 归档里，哈希可查、二进制不必留。
所以策略 = 按 semver 数值排序（不是字典序：v0.9.10 > v0.9.2），保留最新
`--keep` 个，其余删除。build.sh 打包成功后自动调用（keep=3），也可手动跑。

用法：
  python3 tools/clean-releases.py                 # 默认保留最近 3 版
  python3 tools/clean-releases.py --keep 5        # 保留最近 5 版
  python3 tools/clean-releases.py --all           # 清空全部 ZIP（README 除外）
  python3 tools/clean-releases.py --dry-run       # 只列出将删清单，不动文件
  python3 tools/clean-releases.py --protect 0.9.52   # 额外保护指定版本的 ZIP

安全边界：
  - 只删除形如 `ac-ust-v<major>.<minor>.<patch>.zip` 的文件；
    不认识的文件名（含 README.md 等 Git 跟踪文件）一律列出但绝不删。
  - `--protect` 与 manifest.json 当前版本的 ZIP 永远保留（即使 --all）——
    build.sh 用前者传「刚打好的这版」，后者防手滑清掉在库版本。
  - 删除失败（权限/占用）以非零退出码收场，不静默。
"""

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_RELEASES = ROOT / "releases"

# 只认严格三段数字：ac-ust-v0.9.52.zip。缺段/带后缀（rc、beta）一律不认，
# 宁可留在「未识别」清单让人看，也不按猜的版本号排命运。
ZIP_PATTERN = re.compile(r"^ac-ust-v(\d+)\.(\d+)\.(\d+)\.zip$")
UNRECOGNIZED_NOTE = "未识别（不删，请人工确认）"


def parse_version(name: str):
    match = ZIP_PATTERN.match(name)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def manifest_version():
    try:
        with open(ROOT / "manifest.json", encoding="utf-8") as manifest_file:
            version = json.load(manifest_file).get("version", "")
        parsed = parse_version(f"ac-ust-v{version}.zip")
        return parsed
    except (OSError, ValueError):
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description="AC-UST releases/ ZIP 定期清理（保留最近 N 版）")
    parser.add_argument("--keep", type=int, default=3, help="保留最近几版（默认 3）")
    parser.add_argument("--all", action="store_true", help="清空全部 ZIP（--protect 与 manifest 当前版本除外）")
    parser.add_argument("--dry-run", action="store_true", help="只列清单，不删文件")
    parser.add_argument("--protect", action="append", default=[],
                        help="额外保护的版本号（可重复；build.sh 传刚打好的版本）")
    parser.add_argument("--dir", type=str, default=str(DEFAULT_RELEASES), help="releases 目录（默认 ./releases）")
    args = parser.parse_args()

    if args.keep < 0:
        print("--keep 不能为负", file=sys.stderr)
        return 2

    releases_dir = Path(args.dir)
    if not releases_dir.is_dir():
        print(f"目录不存在：{releases_dir}", file=sys.stderr)
        return 2

    protected = set()
    for raw in args.protect:
        parsed = parse_version(f"ac-ust-v{str(raw).lstrip('v')}.zip")
        if parsed is None:
            print(f"--protect 版本号无法解析（需 x.y.z）：{raw}", file=sys.stderr)
            return 2
        protected.add(parsed)
    current = manifest_version()
    if current is not None:
        protected.add(current)

    recognized = []   # (version_tuple, path)
    unrecognized = []
    for path in sorted(releases_dir.iterdir()):
        if not path.is_file():
            continue
        parsed = parse_version(path.name)
        if parsed is None:
            unrecognized.append(path)
        else:
            recognized.append((parsed, path))

    # semver 数值升序；同版本重复文件（异常态）按名字次序一起保留/删除。
    recognized.sort(key=lambda item: (item[0], item[1].name))

    keep_count = 0 if args.all else args.keep
    protected_set = {path for version, path in recognized if version in protected}
    # 先按 semver 升序取最新 keep_count 个为「保留」（keep_count=0 时一个不留），
    # 再并入受保护版本：--protect 只拯救落在窗口外的版本，不额外占名额。
    # 旧实现把受保护版本排除出排名池，--keep 3 实际留 4 版（3 + 刚打好的那版），
    # 与 docstring/README「保留最近 3 版」不符；此处对齐文档口径。
    newest_kept = {path for _, path in recognized[-keep_count:]} if keep_count > 0 else set()
    keep = newest_kept | protected_set
    delete = [path for _, path in recognized if path not in keep]

    def version_label(path: Path) -> str:
        parsed = parse_version(path.name)
        return ".".join(str(part) for part in parsed) if parsed else "?"

    if unrecognized:
        print("未识别的文件（保留不动，请人工确认）：")
        for path in unrecognized:
            print(f"  {path.name}  {UNRECOGNIZED_NOTE}")

    if not delete:
        print(f"releases/ 无需清理：共 {len(recognized)} 个 ZIP，保留 {len(keep)} 个（策略 keep={keep_count}）。")
        return 0

    freed = 0
    print(f"releases/ 清理（策略：保留最近 {keep_count} 版"
          + (" + 受保护版本" if protected_set else "")
          + ("，--dry-run 未真删" if args.dry_run else "")
          + "）：")
    for path in delete:
        size = path.stat().st_size
        freed += size
        print(f"  {'将删' if args.dry_run else '已删'}  {path.name}（v{version_label(path)}, {size / 1024:.1f} KB）")
        if not args.dry_run:
            path.unlink()

    kept_labels = sorted(version_label(path) for path in keep)
    print(f"保留 {len(keep)} 版：{', '.join(kept_labels)}")
    print(f"释放 {freed / 1024:.1f} KB"
          + ("（dry-run：未实际删除）" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())

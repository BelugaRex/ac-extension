// soak 告警分发面（有 IO；决策在 soak-repair.mjs 纯引擎）。
//
// 两条通道，按可用性自动降级，单通道失败绝不影响主巡检循环：
//   1. ALERT.md 收件箱（永远写）——.test-tmp/stability/ALERT.md，代理会话回到
//      工作区第一份要读的文件；这是「自动发到这边」的落地形态。
//   2. --notify-cmd 自定义模板——{message}/{code}/{level}/{time} 占位符，接
//      ntfy / Server酱 / Telegram webhook 均可。
//
// 纯本地边界（作者 2026-09-20 拍板）：不弹 Windows toast、不开 GitHub issue——
// 无人值守的稳定性测试既不打扰人、也不污染公开仓库；告警的唯一读者是回到
// 工作区的代理，它第一件事就是读 ALERT.md。
//
// 隐私边界：告警文本只含发现码、摘要与时间，不含令牌、页面 URL、账号数据。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// ---- 通道 1：ALERT.md 收件箱 ----
export function appendAlertFile(store, text, now = Date.now()) {
  const file = path.join(store, 'ALERT.md');
  const line = `## 🚨 ${new Date(now).toLocaleString('zh-CN', { hour12: false })}\n\n${text}\n\n`;
  fs.mkdirSync(store, { recursive: true });
  fs.appendFileSync(file, line);
  return file;
}

export function readAlertFile(store) {
  const file = path.join(store, 'ALERT.md');
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
}

// ---- 通道 2：自定义 webhook 模板 ----
export function runNotifyCmd(template, { text, items, now = Date.now() }) {
  const code = items[0]?.code || 'unknown';
  const level = items[0]?.level || 'bug';
  const time = new Date(now).toISOString();
  const command = template
    .replaceAll('{message}', text)
    .replaceAll('{code}', code)
    .replaceAll('{level}', level)
    .replaceAll('{time}', time);
  try {
    const result = spawnSync('/bin/sh', ['-c', command], { timeout: 20000, encoding: 'utf8' });
    return result.status === 0
      ? { ok: true, detail: 'webhook 已发送' }
      : { ok: false, detail: `exit ${result.status}: ${(result.stderr || '').slice(0, 200)}` };
  } catch (error) {
    return { ok: false, detail: error?.message || String(error) };
  }
}

// ---- 总分发：任何通道失败只记 detail，绝不抛出 ----
export async function dispatchAlert({ text, items, decision, store, options = {}, now = Date.now() }) {
  const results = [];
  try {
    const file = appendAlertFile(store, text, now);
    results.push({ sink: 'alert-file', ok: true, detail: file });
  } catch (error) {
    results.push({ sink: 'alert-file', ok: false, detail: error?.message || String(error) });
  }

  if (options['notify-cmd']) {
    results.push({ sink: 'notify-cmd', ...runNotifyCmd(String(options['notify-cmd']), { text, items, now }) });
  }

  return results;
}

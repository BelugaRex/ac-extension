// AC-UST 现场探针最小 CDP 客户端（零依赖：Node 20 无全局 WebSocket，手搓帧层）。
//
// 用途：让 `tools/stability-watch.mjs` 能直连本地 Chrome/Edge 的 DevTools 端点，
// 在扩展 SW 上下文里执行探针表达式（读 chrome.storage.local / chrome.alarms），
// 不必装 puppeteer/ws，符合仓库「无依赖纯 JS」纪律。
//
// 只覆盖本仓库需要的最小面：
//   - HTTP GET /json/list（Node 20 全局 fetch）
//   - WS 握手（node:net + Sec-WebSocket-Key）
//   - 客户端文本帧（必须掩码）、服务端帧解析（分片/延续帧/ping/close）
//   - CDP Runtime.evaluate（awaitPromise + returnByValue + exceptionDetails 抛错）
//
// 已知边界（有意不收窄）：只支持 ws://（DevTools 本地端点不提供 TLS）；不跑
// CDP 的其他域；连接目标不含 cookie/登录态——本工具只读扩展自己的 storage。

import net from 'node:net';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ---- 纯帧编解码（可单测）----

// 客户端→服务端文本帧必须掩码（RFC 6455）。CDP 消息 < 64KB，用 16 位长度分支。
export function encodeClientTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const maskKey = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x81;   // FIN + opcode 1 (text)
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ maskKey[i % 4];
  }
  return Buffer.concat([header, maskKey, masked]);
}

// 服务端→客户端帧解析（未掩码）。返回 { frames, rest }：
// frames = [{ opcode, payload: Buffer }]（已合并延续帧的完整消息为 opcode 1/2）；
// rest = 不足以构成完整帧的残余字节（留给下次 data 事件拼接）。
// 不完整返回 frames: []（调用方继续等数据），不抛错。
export function decodeServerFrames(buffer) {
  const frames = [];
  let offset = 0;
  let messageOpcode = null;
  let messageParts = [];

  const flushMessage = () => {
    if (messageOpcode !== null) {
      frames.push({ opcode: messageOpcode, payload: Buffer.concat(messageParts) });
      messageOpcode = null;
      messageParts = [];
    }
  };

  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let cursor = offset + 2;

    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      const big = buffer.readBigUInt64BE(cursor);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
      length = Number(big);
      cursor += 8;
    }
    if (masked) {
      if (cursor + 4 > buffer.length) break;
      cursor += 4;   // 掩码密钥位置记录后跳过，解掩码在下面按位置 XOR
    }
    if (cursor + length > buffer.length) break;

    let payload = buffer.subarray(cursor, cursor + length);
    if (masked && length > 0) {
      const maskKey = buffer.subarray(cursor - 4, cursor);
      const unmasked = Buffer.alloc(length);
      for (let i = 0; i < length; i += 1) unmasked[i] = payload[i] ^ maskKey[i % 4];
      payload = unmasked;
    }
    cursor += length;
    offset = cursor;

    if (opcode === 0x8) { frames.push({ opcode: 0x8, payload }); break; }        // close
    if (opcode === 0x9) { frames.push({ opcode: 0x9, payload }); continue; }     // ping
    if (opcode === 0xa) { continue; }                                           // pong
    if (opcode === 0x0) {                                                        // continuation
      if (messageOpcode === null) continue;   // 无头延续帧：无视
      messageParts.push(payload);
      if (fin) flushMessage();
      continue;
    }
    messageOpcode = opcode;
    messageParts = [payload];
    if (fin) flushMessage();
  }

  return { frames, rest: buffer.subarray(offset) };
}

// ---- DevTools 端点发现 ----

const DEVTOOLS_ACTIVE_PORT_CANDIDATES = [
  { dir: '.config/google-chrome', name: 'Chrome' },
  { dir: '.config/google-chrome-beta', name: 'Chrome Beta' },
  { dir: '.config/google-chrome-canary', name: 'Chrome Canary' },
  { dir: '.config/chromium', name: 'Chromium' },
  { dir: '.config/microsoft-edge', name: 'Edge' },
  { dir: '.config/microsoft-edge-beta', name: 'Edge Beta' }
];

// DevToolsActivePort 第一行是端口。浏览器没开远程调试时文件不存在 → null。
export function readDevToolsPort() {
  const home = os.homedir();
  for (const candidate of DEVTOOLS_ACTIVE_PORT_CANDIDATES) {
    const file = path.join(home, candidate.dir, 'DevToolsActivePort');
    try {
      const first = fs.readFileSync(file, 'utf8').split('\n')[0].trim();
      const port = Number(first);
      if (Number.isInteger(port) && port > 0 && port < 65536) return { port, browser: candidate.name };
    } catch (_) { /* 文件不存在或不可读：试下一个 */ }
  }
  return null;
}

export async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`DevTools /json/list HTTP ${response.status}（远程调试未开启？）`);
  return response.json();
}

// 候选 SW 目标：service_worker 且脚本路径以 /background.js 结尾。
// 不按名字猜扩展（多扩展都可能是 background.js）：先按 --extension-id 过滤，
// 过滤器不生效时逐个尝试连接，取第一个探针成功的；多个都成功才报错列出候选。
export function filterServiceWorkers(targets, extensionId = null) {
  const workers = (Array.isArray(targets) ? targets : [])
    .filter(target => target && target.type === 'service_worker'
      && typeof target.url === 'string' && target.url.endsWith('/background.js')
      && typeof target.webSocketDebuggerUrl === 'string');
  if (!extensionId) return workers;
  return workers.filter(target => target.url.startsWith(`chrome-extension://${extensionId}/`));
}

export function extensionIdOf(target) {
  const match = /^chrome-extension:\/\/([a-p]{32})\//.exec(target?.url || '');
  return match ? match[1] : null;
}

// ---- WS 会话 ----

export class CdpSession {
  constructor(socket, url) {
    this.socket = socket;
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.closed = false;

    socket.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      const { frames, rest } = decodeServerFrames(this.buffer);
      this.buffer = rest;
      for (const frame of frames) this.#handleFrame(frame);
    });
    socket.on('error', error => {
      this.#failAll(error);
    });
    socket.on('close', () => {
      this.closed = true;
      this.#failAll(new Error('CDP WebSocket 连接已关闭'));
    });
  }

  #handleFrame(frame) {
    if (frame.opcode === 0x8) {
      this.close();
      return;
    }
    if (frame.opcode === 0x9) {
      // ping → pong 原样回（服务端帧未掩码，回给服务端的帧由 encodeClientTextFrame 掩码）
      this.socket.write(encodeClientTextFrame(frame.payload.toString('utf8')));
      return;
    }
    if (frame.opcode !== 0x1 && frame.opcode !== 0x2) return;
    let message;
    try {
      message = JSON.parse(frame.payload.toString('utf8'));
    } catch (_) {
      return;
    }
    if (message && typeof message.id === 'number' && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(`CDP ${message.error.code}: ${message.error.message}`));
      else resolve(message.result);
    }
  }

  #failAll(error) {
    for (const [, entry] of this.pending) entry.reject(error);
    this.pending.clear();
  }

  async evaluate(expression, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
    if (this.closed) throw new Error('CDP 会话已关闭');
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: false
      }
    });
    // 超时与 settle 只包一次：先登记 wrapped 回调再写帧，避免 data 事件在
    // 登记完成前到达时丢响应（Node 事件循环对同步 write+on('data') 安全，
    // 但 wrapped 登记放在 executor 里更直白）。
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP evaluate 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      this.socket.write(encodeClientTextFrame(payload));
    });
    const result = await response;
    if (result?.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || '未知异常';
      throw new Error(`SW 探针执行异常: ${String(description).slice(0, 300)}`);
    }
    return result?.result?.value;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      // close 帧：FIN + opcode 8，客户端帧同样要掩码
      const payload = Buffer.from([0x88, 0x80, 0, 0, 0, 0]);
      this.socket.write(payload);
    } catch (_) { /* 忽略 */ }
    try { this.socket.end(); } catch (_) { /* 忽略 */ }
  }
}

function parseWsUrl(url) {
  const match = /^ws:\/\/([^/:]+):(\d+)(\/.*)$/.exec(url);
  if (!match) throw new Error(`不支持的 DevTools WebSocket URL: ${url}`);
  return { host: match[1], port: Number(match[2]), path: match[3] };
}

// 连接一个 SW 目标并等待可 evaluate。握手超时 8s。
export function connectServiceWorker(target, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const { host, port, path: wsPath } = parseWsUrl(target.webSocketDebuggerUrl);
    const socket = net.connect({ host, port });
    const key = crypto.randomBytes(16).toString('base64');
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`CDP 握手超时（${target.url}）`));
    }, Number.isFinite(options.handshakeTimeoutMs) ? options.handshakeTimeoutMs : 8000);

    socket.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    socket.once('connect', () => {
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\n`
        + `Host: ${host}:${port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });

    let handshakeBuffer = Buffer.alloc(0);
    const onHandshakeData = chunk => {
      handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
      const text = handshakeBuffer.toString('latin1');
      const headerEnd = text.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (handshakeBuffer.length > 16384) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(new Error('CDP 握手响应头异常'));
        }
        return;
      }
      const statusLine = text.slice(0, text.indexOf('\r\n'));
      if (!statusLine.includes('101')) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`CDP 握手被拒：${statusLine}`));
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onHandshakeData);
      resolve(new CdpSession(socket, target.url));
    };
    socket.on('data', onHandshakeData);
  });
}

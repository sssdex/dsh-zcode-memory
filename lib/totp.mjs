// npm 2FA（TOTP，RFC 6238）的零依赖实现：只给 MCP 的 npm_totp 工具与 --set-npm-totp 用。
// 安全边界：密钥只从本机文件/环境变量读取，绝不写进仓库、npm 包或日志。
import { createHmac } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
// RFC 4226 推荐 160-bit（20 字节）密钥；放宽到 10 字节以兼容老服务，再短就拒绝。
const MIN_KEY_BYTES = 10;

export function base32Decode(input) {
  const s = String(input || "")
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/=+$/g, "");
  if (!s) throw new Error("空的 base32 密钥");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error(`非法 base32 字符：${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  // RFC 4648：末尾不足 8 bit 的部分是零值 padding（16 字节密钥编码成 26 字符，末尾 2 bit
  // 必须是 0）。只拒绝**非零** padding；把任何残留 bit 都当非法会误伤 11/12/13/14/16 字节密钥。
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new Error(`base32 padding 非零（${s.length} 字符，末尾 ${bits} bit）`);
  }
  if (out.length < MIN_KEY_BYTES) {
    throw new Error(`TOTP 密钥太短（${out.length} 字节，至少 ${MIN_KEY_BYTES} 字节）`);
  }
  return Buffer.from(out);
}

// 接受 otpauth://totp/...?...secret=XXXX 或裸 base32。
// 只支持 SHA1/6 位/30 秒——npm 用的就是这套；其他参数若静默忽略会生成永远不匹配的码。
export function normalizeTotpSecret(input) {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("空的 TOTP 密钥");
  if (/^otpauth:/i.test(raw)) {
    let url;
    try {
      // 兼容省略 // 的 `otpauth:totp/x?...` 写法。
      url = new URL(raw.replace(/^otpauth:(?!\/\/)/i, "otpauth://"));
    } catch {
      throw new Error("无法解析 otpauth 链接");
    }
    const type = String(url.hostname || url.pathname.split("/")[0] || "").toLowerCase();
    if (type && type !== "totp") throw new Error(`只支持 TOTP，不支持 ${type}`);
    // 参数名按规范是小写，但真实世界存在 SECRET= 之类的变体，读取时统一折叠。
    const params = new Map();
    for (const [k, v] of url.searchParams) params.set(k.toLowerCase(), v);
    const secret = params.get("secret");
    if (!secret) throw new Error("otpauth 链接缺少 secret 参数");
    const algorithm = String(params.get("algorithm") || "SHA1").toUpperCase();
    const digits = Number(params.get("digits") || 6);
    const period = Number(params.get("period") || 30);
    if (algorithm !== "SHA1" || digits !== 6 || period !== 30) {
      throw new Error(
        `不支持的 TOTP 参数（algorithm=${algorithm}, digits=${digits}, period=${period}）；本工具只支持 SHA1 / 6 位 / 30 秒`,
      );
    }
    return normalizeTotpSecret(secret);
  }
  // 只接受 ASCII base32：避免 "ß"→"SS" 这类 Unicode 大小写折叠把非法字符洗白。
  if (!/^[\x20-\x7e]+$/.test(raw)) throw new Error("密钥含非 ASCII 字符");
  // 尾部 `=` 是标准 padding（RFC 4648），先剥掉再校验字符集。
  const s = raw.replace(/[\s-]/g, "").replace(/=+$/g, "").toUpperCase();
  if (!/^[A-Z2-7]+$/.test(s)) throw new Error("密钥含非法字符（只接受 base32 A-Z2-7）");
  base32Decode(s); // 长度/残留/最小长度校验
  return s;
}

export function totp(secret, { time = Date.now(), step = 30, digits = 6 } = {}) {
  const key = base32Decode(secret);
  const counter = BigInt(Math.floor(time / 1000 / step));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter, 0);
  const hmac = createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function remainingSeconds(time = Date.now(), step = 30) {
  return step - (Math.floor(time / 1000) % step);
}

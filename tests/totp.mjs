// TOTP（RFC 6238）单元测试：用 RFC 附录的标准向量锁死实现，防止「验证码总是差一位」；
// 另外锁住输入校验（残留 bit / 短密钥 / Unicode 折叠 / hotp / 非 SHA1 参数）。
// 用法: node tests/totp.mjs
const mod = await import(new URL("../lib/totp.mjs", import.meta.url).href);
const { totp, base32Decode, normalizeTotpSecret, remainingSeconds } = mod;

const fails = [];
const eq = (a, b, msg) => {
  if (a !== b) fails.push(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};
const throws = (fn, msg) => {
  try {
    fn();
    fails.push(msg + ": 应抛错但没有");
  } catch {
    /* expected */
  }
};

// RFC 6238 附录 B：secret = ASCII "12345678901234567890"（base32 见下），SHA1，8 位。
const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const vectors = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];
for (const [t, want] of vectors) {
  eq(totp(SECRET, { time: t * 1000, digits: 8 }), want, `RFC vector T=${t}`);
}
// 6 位就是后 6 位（取模 10^6）。
eq(totp(SECRET, { time: 59 * 1000, digits: 6 }), "287082", "6 位验证码");

// base32：padding / 空格 / 小写都要能接受。
eq(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq====").toString("utf8"), "12345678901234567890", "base32 解码容错");
throws(() => base32Decode("GEZD1NV!"), "非法 base32 字符");
throws(() => base32Decode(""), "空密钥");
// 输入校验：残留 bit / 过短 / 非 ASCII 折叠都不能生成验证码。
throws(() => base32Decode("ABCDEFG"), "7 字符（非零 padding）应拒绝");
throws(() => base32Decode("A"), "1 字符（空 key）应拒绝");
throws(() => base32Decode("GEZDGNBV"), "8 字符（5 字节）应拒绝");
// RFC 4648：末尾不足 8 bit 的零值 padding 是合法的（16 字节密钥 = 26 字符）。
eq(base32Decode("IJBEEQSCIJBEEQSCIJBEEQSCII").length, 16, "16 字节（26 字符，零 padding）");
eq(base32Decode("IJBEEQSCIJBEEQSCIJBEEQSCII======").length, 16, "padded base32");
eq(normalizeTotpSecret("IJBEEQSCIJBEEQSCIJBEEQSCII======"), "IJBEEQSCIJBEEQSCIJBEEQSCII", "normalize padded");
eq(base32Decode("A".repeat(18)).length, 11, "11 字节（18 字符）");
eq(base32Decode("A".repeat(21)).length, 13, "13 字节（21 字符）");
eq(base32Decode("A".repeat(52)).length, 32, "32 字节（52 字符）");
throws(() => normalizeTotpSecret("ABCDEFG"), "normalize 7 字符应拒绝");
throws(() => normalizeTotpSecret("ß"), "Unicode 折叠 ß→SS 应拒绝");
throws(() => normalizeTotpSecret("ſ"), "Unicode 折叠 ſ→S 应拒绝");
throws(() => normalizeTotpSecret("GEZD1NBV"), "normalize 非法字符应拒绝");

// otpauth：只支持 TOTP/SHA1/6/30；参数不符要报错而不是生成错误码。
eq(
  normalizeTotpSecret(`otpauth://totp/npm:jiyicell?secret=${SECRET}&issuer=npm`),
  SECRET,
  "otpauth totp 正常解析",
);
eq(normalizeTotpSecret(`otpauth:totp/npm?secret=${SECRET}`), SECRET, "otpauth 省略 // 也能解析");
eq(normalizeTotpSecret(`otpauth://totp/npm?SECRET=${SECRET}`), SECRET, "参数名大写也能读");
throws(() => normalizeTotpSecret(`otpauth://hotp/npm?secret=${SECRET}`), "hotp 应拒绝");
throws(() => normalizeTotpSecret(`otpauth://totp/npm?secret=${SECRET}&digits=8`), "digits=8 应拒绝");
throws(() => normalizeTotpSecret(`otpauth://totp/npm?secret=${SECRET}&algorithm=SHA256`), "SHA256 应拒绝");
throws(() => normalizeTotpSecret(`otpauth://totp/npm?secret=${SECRET}&period=60`), "period=60 应拒绝");
throws(() => normalizeTotpSecret("otpauth://totp/npm?issuer=npm"), "缺 secret 应拒绝");

// 轮换秒数：整除时是 30（刚换码），余 1 秒时是 1。
eq(remainingSeconds(0), 30, "remainingSeconds(0)");
eq(remainingSeconds(29500), 1, "remainingSeconds(29500)");
eq(remainingSeconds(30000), 30, "remainingSeconds(30000)");

if (fails.length) {
  for (const f of fails) console.error("FAIL " + f);
  process.exit(1);
}
console.log("PASS totp");

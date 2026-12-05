// P3（2026-12-05）召回归一化：
//   1. 单字段命中两字词必须召回（旧版绝对阈值 minScore=3 + 2-gram 0.45 → 必漏）。
//   2. 门槛按**相对匹配率**判定：字段权重/分词权重调整不再需要重算阈值。
//   3. 正文重复同一个词不加分：噪声条目不得压过精确标题命中。
//   4. 同义词单字键不再误扩（「判断」不该扩出 timeout/断网）。
//   5. 只靠扩展词命中的条目排序打折，真正含原词的记忆排前面。
//   6. 无关查询仍返回 0（不能为了召回率全放行）。
// 用法: node recall-score.mjs [index.js 路径]
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modUrl = process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL("../index.js", import.meta.url).href;
const mod = await import(modUrl);

const fails = [];
const check = (cond, msg, extra) => {
  if (!cond) fails.push(msg + (extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ""));
};

function harness(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "zcm-score-"));
  const cwd = mkdtempSync(join(tmpdir(), "zcm-score-cwd-"));
  const reg = { tools: [] };
  const ctx = {
    systemPrompt: { section: () => {}, context: () => {} },
    tools: { register: (d) => reg.tools.push(d), schemas: () => [{ name: "write" }] },
    commands: { register: () => {} },
    on: () => {},
    llm: { stream: async function* () {} },
  };
  mod.apply(ctx, { memoriesRoot: root, enabled: true, promptStyle: "native", ...extra });
  const session = { header: { id: "sess-score", cwd, createdAt: "2026-12-05T11:00:00.000Z" } };
  const exec = { agent: { session } };
  const tool = (n) => reg.tools.find((t) => t.name === n);
  return {
    save: (a) => tool("memory_save").execute({ scope: "project", ...a }, exec),
    recall: (q, topK = 3) => tool("memory_recall").execute({ query: q, topK }, exec),
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        /* noop */
      }
    },
  };
}

const blank = { title: "无关条目", name: "unrelated", description: "无关", body: "无关正文" };

// --- 1. 两字词只命中单一字段：四种字段都必须召回 ---
for (const field of ["title", "body", "name", "description"]) {
  const h = harness();
  const args = { ...blank };
  if (field === "title") args.title = "掉线问题";
  if (field === "body") args.body = "电脑掉线了怎么处理";
  if (field === "name") args.name = "掉线";
  if (field === "description") args.description = "掉线";
  await h.save(args);
  const r = await h.recall("掉线");
  check((r?.matches || []).length === 1, `1: 仅 ${field} 含两字词「掉线」也必须召回`, r);
  h.cleanup();
}

// --- 2. 英文单字段命中不回归 ---
for (const field of ["title", "body"]) {
  const h = harness();
  const args = { ...blank };
  if (field === "title") args.title = "pnpm release";
  if (field === "body") args.body = "发布用 pnpm release";
  await h.save(args);
  const r = await h.recall("pnpm");
  check((r?.matches || []).length === 1, `2: 仅 ${field} 含英文词也必须召回`, r);
  h.cleanup();
}

// --- 3. 噪声压精确：正文刷 8 次的条目不得排在精确标题命中之前 ---
{
  const h = harness();
  // 关键构型：精确条目的 pnpm **只在标题**，噪声条目从头到尾只在正文刷 8 次。
  // （若精确条目的正文也含 pnpm，基线本来就能排第一，这条断言就没有判别力。）
  await h.save({ title: "发布命令 pnpm 用法", name: "release-cmd", description: "发布用", body: "发布命令见上文。" });
  await h.save({
    title: "杂项日志",
    name: "noise-log",
    description: "杂项",
    body: Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 次尝试 pnpm 安装都失败了`).join("\n") + "\n" + "填充".repeat(200),
  });
  const r = await h.recall("pnpm");
  const names = (r?.matches || []).map((m) => m.name);
  check(names[0] === "release-cmd", "3: 正文刷 8 次的噪声条目不得压过精确标题命中", names);
  h.cleanup();
}

// --- 4. 同义词单字键不再误扩：判断/逻辑 不得召回断网记忆 ---
{
  const h = harness();
  await h.save({ title: "Oppo 互联断网", name: "oppo-net", description: "断网", body: "断网排查：timeout、掉线、disconnect。" });
  await h.save({ title: "代理 2080", name: "proxy-2080", description: "网络代理", body: "代理端口 2080，连不上时检查。" });
  const r = await h.recall("判断一下这个逻辑对不对");
  check((r?.matches || []).length === 0, "4: 「判断一下这个逻辑对不对」不得召回断网/网络记忆", r?.matches?.map((m) => m.name));
  h.cleanup();
}

// --- 5. 只靠扩展词命中的条目排序打折：含原词的记忆排第一；同时扩展仍能召回 ---
{
  const h = harness();
  await h.save({ title: "TUN 断网根因", name: "tun-net", description: "断网根因", body: "断网是 vgate0 导致的。" });
  await h.save({
    title: "USB 驱动杂记",
    name: "usb-note",
    description: "adb 掉线多为绑错 INF",
    body: "fastboot 掉线、timeout 重连都可以先查驱动。",
  });
  const r = await h.recall("断网");
  const names = (r?.matches || []).map((m) => m.name);
  check(names[0] === "tun-net", "5: 真正含「断网」的记忆必须排第一（扩展命中不打折会把它挤下去）", names);
  check(names.includes("usb-note"), "5: 扩展词仍需保证召回（掉线/timeout 命中的条目不能丢）", names);
  h.cleanup();
}

// --- 6. 无关查询返回 0 ---
{
  const h = harness();
  await h.save({ title: "发布命令", name: "rel", description: "发布", body: "pnpm release" });
  const r = await h.recall("zzzqqq");
  check((r?.matches || []).length === 0, "6: 无关查询不得召回任何记忆", r?.matches?.map((m) => m.name));
  h.cleanup();
}

// --- 7. 中文口语 6 例：不低于基线的 3/6 ---
{
  const h = harness();
  await h.save({ title: "笔记本变慢卡顿", name: "laptop-slow", description: "电脑用久了卡", body: "电脑用久了变慢卡顿，先看后台进程和温度。" });
  await h.save({ title: "手机连不上电脑", name: "phone-usb", description: "传文件失败", body: "USB 驱动绑错 INF 会导致 adb 掉线，删设备节点重扫。" });
  await h.save({ title: "微信输入框方块", name: "wechat-box", description: "中文变方块", body: "输入框里 ASCII 变方块，长报告改发 txt。" });
  const queries = [
    "电脑用久了变慢卡顿怎么办",
    "手机连不上电脑传不了文件",
    "微信输入框里英文变成方块",
    "怎么把项目发布出去",
    "记忆文件存在哪个目录",
    "装插件以后工具变少了",
  ];
  let hit = 0;
  for (const q of queries) {
    const r = await h.recall(q);
    if ((r?.matches || []).length > 0) hit++;
  }
  check(hit >= 3, `7: 中文口语命中数不得低于基线的 3/6（实际 ${hit}）`);
  h.cleanup();
}

// --- 8. 门槛语义：minScore 是绝对分下限；minMatchRatio 是「字段覆盖率」 ---
// 覆盖率的分母只累加命中 token，所以单字段命中最低就是 3/5=0.6：默认 0.5 等价于
// 「至少一个字段命中」，调到 0.61 才会把纯正文命中过滤掉（这是它的实际语义）。
{
  const h = harness({ minScore: 100 });
  await h.save({ title: "门槛探针", name: "gate", description: "门槛", body: "门槛探针正文" });
  const r = await h.recall("门槛探针");
  check((r?.matches || []).length === 0, "8a: minScore=100 时任何结果都不该返回", r?.matches?.map((m) => m.name));
  h.cleanup();
}
{
  const h = harness({ minMatchRatio: 0.61 });
  await h.save({ title: "无关条目", name: "body-only", description: "无关", body: "只有正文提到掉线" });
  const r = await h.recall("掉线");
  check((r?.matches || []).length === 0, "8b: 覆盖率 0.61 应过滤掉「仅正文命中」", r?.matches?.map((m) => m.name));
  h.cleanup();
}
{
  const h = harness({ minMatchRatio: 0.55 });
  await h.save({ title: "无关条目", name: "body-only", description: "无关", body: "只有正文提到掉线" });
  const r = await h.recall("掉线");
  check((r?.matches || []).length === 1, "8c: 覆盖率 0.55 应保留「仅正文命中」（0.6≥0.55）", r?.matches?.map((m) => m.name));
  h.cleanup();
}

// --- 9. 口语里被夹在汉字中间的单字（变慢/很卡/太卡了）仍要能召回 ---
// 单字键只在独立出现时扩展，这些说法靠双字键覆盖；缺一个就会比 v0.12 更难召回。
{
  const h = harness();
  await h.save({ title: "电脑卡顿排查", name: "lagfix", description: "性能问题", body: "先看后台进程和温度。" });
  for (const q of ["变慢", "很慢", "太慢", "很卡", "太卡了"]) {
    const r = await h.recall(q);
    check((r?.matches || []).length > 0, `9: 「${q}」必须能召回卡顿记忆`, r?.matches?.map((m) => m.name));
  }
  h.cleanup();
}

// --- 10. 反向假阳性：查询「掉线」不得召回只在讲「判断」的记忆 ---
{
  const h = harness();
  await h.save({ title: "判断逻辑说明", name: "judge-logic", description: "代码评审", body: "先判断这个逻辑对不对，再看边界。" });
  await h.save({ title: "掉线排查", name: "drop-line", description: "网络", body: "掉线先看 timeout 和网线。" });
  const r = await h.recall("掉线");
  const names = (r?.matches || []).map((m) => m.name);
  check(!names.includes("judge-logic"), "10: 「掉线」不得召回「判断」记忆（单字扩展值已移除）", names);
  check(names.includes("drop-line"), "10: 真正讲掉线的记忆仍要召回", names);
  h.cleanup();
}

// --- 11. 正文窗口：长正文要「头 + 尾」两段（单窗只给开头会把结尾的结论切掉） ---
// 注意：n=2500 覆盖不了 5000 字正文的全部，中段仍要靠 memory_read；这里锁的是
// 「命中在开头、结论在结尾」这个最常见的组合。
{
  const h = harness();
  const body = "pnpm 是包管理器。" + "F".repeat(4000) + "\nANSWER-TAIL 产物在 dist 目录。";
  await h.save({ title: "窗口探针 pnpm", name: "window-probe", description: "w", body });
  const r = await h.recall("pnpm");
  const kept = r?.matches?.[0]?.body || "";
  check(kept.includes("pnpm"), "11: 头段必须保留命中词", kept.slice(0, 120));
  check(kept.includes("ANSWER-TAIL"), "11: 长正文尾部的结论不能被窗口切掉", kept.slice(-200));
  check(kept.includes("略去中段"), "11: 应标注中段省略", kept.slice(0, 200));
  h.cleanup();
}

if (fails.length) {
  console.error("FAIL recall-score");
  for (const f of fails) console.error(" -", f);
  process.exit(1);
}
console.log("PASS recall-score");

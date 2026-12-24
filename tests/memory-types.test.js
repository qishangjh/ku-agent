import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Memory 2.1：按类型分文件、只存结论。
// 与 memory.test.js 同样的做法：从 src/main.js 里抠出顶层声明，放进一个 vm 沙箱执行，
// 这样测试不依赖 obsidian 运行时，也不会因为打包/环境差异而失真。
const source = fs.readFileSync(new URL("../src/main.js", import.meta.url), "utf8");

function extractDecl(name) {
  const re = new RegExp("^(?:const|let|var|function)\\s+" + name + "\\b", "m");
  const m = re.exec(source);
  assert.ok(m, `missing top-level declaration: ${name}`);
  const start = m.index;
  const isFn = /^function\s/.test(source.slice(start));
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false, sawBrace = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i], n = source[i + 1];
    if (lineComment) { if (c === "\n") lineComment = false; continue; }
    if (blockComment) { if (c === "*" && n === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (c === "\\") { escaped = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && n === "/") { lineComment = true; i++; continue; }
    if (c === "/" && n === "*") { blockComment = true; i++; continue; }
    if (c === "\"" || c === "'" || c === "`") { quote = c; continue; }
    if (c === "{" || c === "[" || c === "(") { depth++; if (c === "{") sawBrace = true; continue; }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      // function 声明以配对的大括号收尾（后面没有分号）
      if (isFn && c === "}" && depth === 0 && sawBrace) return source.slice(start, i + 1);
      continue;
    }
    if (c === ";" && depth === 0) return source.slice(start, i + 1);
  }
  throw new Error("unterminated declaration: " + name);
}

const NAMES = [
  "clamp", "num", "bool", "clip", "REVIEW_LADDER_DAYS", "DAY_MS", "intervalDays", "retention",
  "extractJson", "fmtDate", "fmtStamp", "normalizeMemoryFacts", "memoryFactId", "upsertMemoryFact",
  "MEMORY_TYPE_FOLDER", "MEMORY_TYPE_NAMES", "MEMORY_TYPES", "MEMORY_TYPE_ALIASES", "SECRET_MEMORY_RE",
  "MEMORY_TARGETS", "MEMORY_INDEX_PATH", "MEMORY_STD_ROOT", "MEMORY_ACTOR",
  "memoryTarget", "rfc3339", "matchBracket",
  "memoryTypeOf", "memoryFileForType", "memoryEntryTags", "renderMemoryNote", "MEMORY_META_RE",
  "parseMemoryNote", "dedupKey", "foldMemoryFacts", "overlapRatio", "memoryDiffSmall",
  "memoryPendingAppend",
  "dialogueDigest", "parseConclusions", "memoryConclusionPrompt", "toInt", "toFloat",
];
const sandbox = { console, Date, Math, JSON, String, Number, Array, Object, Set, Map, RegExp, isFinite, isNaN, parseInt, parseFloat, encodeURIComponent };
vm.createContext(sandbox);
for (const n of NAMES) vm.runInContext(extractDecl(n), sandbox);
vm.runInContext(`globalThis.api = {
  memoryTypeOf, memoryFileForType, memoryEntryTags, renderMemoryNote, parseMemoryNote,
  foldMemoryFacts, overlapRatio, memoryDiffSmall, memoryPendingAppend, dialogueDigest, parseConclusions,
  memoryConclusionPrompt, MEMORY_TYPES, MEMORY_TYPE_NAMES, MEMORY_TYPE_FOLDER, SECRET_MEMORY_RE,
};`, sandbox);
const api = sandbox.api;

test("memoryTypeOf 把中英类别名收敛到五个中文类型", () => {
  assert.equal(api.memoryTypeOf("preference"), "偏好");
  assert.equal(api.memoryTypeOf("Decision"), "决定");
  assert.equal(api.memoryTypeOf("lesson"), "经验");
  assert.equal(api.memoryTypeOf("goal"), "目标");
  assert.equal(api.memoryTypeOf("规则"), "偏好");
  assert.equal(api.memoryTypeOf("workflow_preference"), "偏好");
  assert.equal(api.memoryTypeOf("technical_knowledge"), "事实");
  assert.equal(api.memoryTypeOf("mental_model"), "经验");
  assert.equal(api.memoryTypeOf("观察"), "事实");
  assert.equal(api.memoryTypeOf(undefined), "事实");
  assert.equal(api.memoryTypeOf("没听过的类型"), "事实");
  // 标准目录（okf_schema.yaml 登记）：folder 传空
  assert.equal(api.memoryFileForType("", "偏好"), "02-Memory/Preferences/自动沉淀.md");
  assert.equal(api.memoryFileForType("", "事实"), "02-Memory/Long-Term/自动沉淀.md");
  assert.equal(api.memoryFileForType("", "决定"), "03-Wiki/Decisions/自动沉淀.md");
  assert.equal(api.memoryFileForType("", "经验"), "02-Memory/Episodic/自动沉淀.md");
  assert.equal(api.memoryFileForType("", "目标"), "02-Memory/Long-Term/目标.md");
  // 用户自定义统一目录：仍然一类一个文件
  for (const t of api.MEMORY_TYPES) assert.equal(api.memoryFileForType("我的记忆", t), `我的记忆/${t}.md`);
});

test("renderMemoryNote → parseMemoryNote 往返保留 id / 元数据 / 删除墓碑", () => {
  const now = Date.UTC(2026, 11, 24, 4, 0, 0);
  const facts = [
    { id: "mf_a", content: "台账条目结案后直接删掉", category: "preference", source: "对话 2026-12-24", confidence: 0.9, importance: 5, pinned: true, tags: ["小说写作"], status: "active", created: now, updated: now, reviews: 2, lastReviewed: now, nextReview: now },
    { id: "mf_b", content: "网关凭据一律不落笔记", category: "fact", status: "deleted", created: now, updated: now },
  ];
  const text = api.renderMemoryNote(facts, "preference", now);
  assert.ok(text.startsWith("---"), "必须是 frontmatter 开头");
  assert.match(text, /^type: Preference$/m);
  assert.match(text, /^status: draft$/m);
  assert.match(text, /^  - 记忆\/偏好$/m);
  assert.match(text, /^  - resource: 'tool:ku-agent'$/m);
  assert.match(text, /^  uid: ku-agent-memory-preferences$/m);
  assert.match(text, /^  category: preference$/m);
  assert.match(text, /^  updated: '\d{4}-\d{2}-\d{2}'$/m);
  assert.match(text, /^  at: '\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}'$/m);
  assert.match(text, /^# 自动沉淀 · 偏好$/m);
  assert.ok(!/## 长期事实|## 会话经历/.test(text), "不该再有旧版分节");
  const back = api.parseMemoryNote(text, "偏好");
  assert.equal(back.facts.length, 1);
  const f = back.facts[0];
  assert.equal(f.id, "mf_a");
  assert.equal(f.content, "台账条目结案后直接删掉");
  assert.equal(f.category, "偏好");
  assert.equal(f.source, "对话 2026-12-24");
  assert.equal(f.confidence, 0.9);
  assert.equal(f.importance, 5);
  assert.equal(f.pinned, true);
  assert.equal(f.reviews, 2);
  assert.equal(JSON.stringify(f.tags), JSON.stringify(["记忆/偏好", "小说写作"]));
  assert.equal(JSON.stringify(back.tombstones.map((t) => t.id)), JSON.stringify(["mf_b"]));
  assert.match(text, /## 已清除/);
  assert.match(text, /~~网关凭据一律不落笔记~~/);
});

test("foldMemoryFacts：新增 / 去重 / 拒收密钥 / supersedes 转墓碑 / 近似重复替换", () => {
  const base = [{ id: "mf_old", content: "旧基线是 CentOS 7.9", category: "事实", status: "active", confidence: 0.8, importance: 3 }];
  let r = api.foldMemoryFacts(base, [{ statement: "全新的一条经验", type: "经验" }]);
  assert.equal(r.added, 1);
  assert.equal(r.facts.length, 2);
  assert.equal(r.facts[1].category, "经验");
  assert.equal(r.facts[1].nextReview > 0, true, "新条目要进复习队列");
  r = api.foldMemoryFacts(base, [{ statement: "旧基线是CentOS 7.9。", type: "事实" }]);
  assert.equal(r.added, 0, "标点/空格差异算重复，不再新增");
  assert.equal(r.facts.length, 1);
  r = api.foldMemoryFacts(base, [{ statement: "DeepSeek 的 api key 是 sk-abcdefghijklmnop", type: "事实" }]);
  assert.equal(r.added, 0, "含密钥的结论必须拒收");
  assert.equal(r.secrets, 1);
  r = api.foldMemoryFacts(base, [{ statement: "基线已换成 openEuler 22.03 LTS", type: "事实", supersedes: "mf_old" }]);
  assert.equal(r.replaced, 1);
  assert.equal(r.facts.find((f) => f.id === "mf_old").status, "deleted");
  assert.equal(r.facts.filter((f) => f.status === "active").length, 1);
  r = api.foldMemoryFacts(base, [{ statement: "旧基线是 CentOS 7.9，发布于 2023 年，已停止维护", type: "事实" }]);
  assert.ok(r.replaced >= 1 || r.added === 0, "高度重叠的近似重复不该并列两条");
});

test("memoryPendingAppend：人工确认过的文件只追加，不覆写", () => {
  const now = Date.UTC(2026, 11, 24, 4, 0, 0);
  const 人工 = [
    { id: "mf_h1", content: "已确认的老结论", category: "偏好", status: "active", confidence: 0.9, importance: 4 },
  ];
  let cur = api.renderMemoryNote(人工, "偏好", now).replace("status: draft", "status: stable");
  const 新增 = [
    { id: "mf_h1", content: "已确认的老结论", category: "偏好", status: "active" },
    { id: "mf_new", content: "刚沉淀的新结论", category: "偏好", status: "active" },
  ];
  const next = api.renderMemoryNote(新增, "偏好", now);
  assert.equal(api.memoryDiffSmall(cur, next), false, "有新行 → 不允许直接覆写");
  const out = api.memoryPendingAppend(cur, next);
  assert.ok(out.includes("- 已确认的老结论"), "原有人工行必须原样保留");
  assert.equal(out.split("刚沉淀的新结论").length - 1, 1, "新行只出现一次");
  assert.ok(out.includes("## 待合并更新"), "新行要落在待合并小节");
  assert.ok(out.indexOf("刚沉淀的新结论") > out.indexOf("## 待合并更新"), "新行位置在小节之后");
  assert.match(out, /^status: stable$/m, "frontmatter 不能被机器降级");
  const again = api.memoryPendingAppend(out, next);
  assert.equal(again, "", "同一批结论重复追加应无操作");
  assert.equal(api.memoryPendingAppend(cur, cur), "", "无新增时无操作");
});

test("overlapRatio 只在同一结论上给出高重合", () => {
  assert.ok(api.overlapRatio("台账条目结案后直接删掉", "台账条目结案后直接删掉，不留档") > 0.5);
  assert.ok(api.overlapRatio("台账条目结案后直接删掉", "线性代数第三章特征值") < 0.1);
});

test("memoryDiffSmall 只放行纯新增，守住 verified 文件", () => {
  const cur = "# 偏好\n\n- 甲 <!-- id=mf_1 -->\n- 乙 <!-- id=mf_2 -->\n";
  const added = "# 偏好\n\n- 甲 <!-- id=mf_1 -->\n- 乙 <!-- id=mf_2 -->\n- 丙 <!-- id=mf_3 -->\n";
  const dropped = "# 偏好\n\n- 甲 <!-- id=mf_1 -->\n";
  const rewritten = "# 偏好\n\n- 甲改字 <!-- id=mf_1 -->\n- 乙 <!-- id=mf_2 -->\n";
  assert.equal(api.memoryDiffSmall(cur, added), true);
  assert.equal(api.memoryDiffSmall(cur, dropped), false);
  assert.equal(api.memoryDiffSmall(cur, rewritten), false);
});

test("dialogueDigest 从后往前装、保持顺序、不超预算", () => {
  const events = [];
  for (let i = 1; i <= 12; i++) {
    events.push({ type: "user", seq: i * 2 - 1, content: "问题" + i + "：" + "长".repeat(400) });
    events.push({ type: "assistant", seq: i * 2, content: "回答" + i + "：" + "答".repeat(400) });
  }
  const out = api.dialogueDigest(events, 3000);
  assert.ok(out.length <= 3000);
  assert.ok(out.includes("问题12"), "最近的回合必须保留");
  assert.ok(!out.includes("问题1："), "最早的回合先被挤掉");
  assert.ok(out.indexOf("问题11") < out.indexOf("回答11"), "顺序不能颠倒");
  assert.equal(api.dialogueDigest([], 3000), "");
  assert.ok(api.dialogueDigest([{ type: "tool", seq: 1, content: "x" }], 3000) === "");
});

test("parseConclusions 容忍围栏与杂质，最多 3 条，无密钥校验", () => {
  const text = "好的：\n```json\n[{\"statement\":\"用户偏好一次只裁两条\",\"type\":\"偏好\",\"evidence\":\"每次给我两个待处理的内容\",\"confidence\":0.9}," +
    "{\"content\":\"另一条也值得记\",\"type\":\"经验\"},{\"statement\":\"第三条\",\"type\":\"事实\"},{\"statement\":\"第四条\",\"type\":\"事实\"}]\n```";
  const out = api.parseConclusions(text);
  assert.equal(out.length, 3);
  assert.equal(out[0].statement, "用户偏好一次只裁两条");
  assert.equal(out[1].statement, "另一条也值得记", "content 写法也要接住");
  // vm 沙箱里 new 出来的数组与宿主 Array 原型不同，Node 26 的 deepEqual 会因原型不等报错 → 只比长度与内容
  assert.equal(api.parseConclusions("这轮没什么可存的").length, 0, "没有可存内容时必须返回空数组");
  assert.equal(api.parseConclusions("[{\"statement\":\"\"},{\"statement\":null}]").length, 0, "空语句不产出条目");
});

test("memoryConclusionPrompt 明确类型枚举、条数上限与禁存密钥", () => {
  const zh = api.memoryConclusionPrompt("zh", [{ content: "已存在的记忆甲" }]);
  assert.ok(zh.includes("偏好|事实|决定|经验|目标"));
  assert.ok(zh.includes("0-3") || zh.includes("0～3"));
  assert.ok(/密钥|credential/i.test(zh));
  assert.ok(zh.includes("已存在的记忆甲"), "要把现有记忆喂进去才能去重");
  const en = api.memoryConclusionPrompt("en", []);
  assert.ok(en.includes("preference"));
  assert.ok(!en.includes("已存在的记忆甲"));
});

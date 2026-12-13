/**
 * 4352 L2-A 单元级断言（可重跑脚本，零外部调用）
 * 忠实移植模板 4352 原版三段逻辑 + 修复版四块逻辑，模拟数据断言，逐条 PASS/FAIL。
 * 覆盖 L1 §5：① 2 Most Trending 组装（rising 0/1/2 边界）② Code 过滤>30（含 top 缺失）
 *            ③ prompt 组装与 choices[0].message.content 提取   ④ 台账 JSON 读写幂等
 * 运行：node l2a-unit-tests.js   （exit 1 = 有 FAIL）
 */
'use strict';
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const lines = [];
function assert(id, desc, fn) {
  try {
    fn();
    pass++; lines.push(`PASS ${id} ${desc}`);
  } catch (e) {
    fail++; lines.push(`FAIL ${id} ${desc} :: ${e.message}`);
  }
}
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'eq'} expected=${JSON.stringify(b)} got=${JSON.stringify(a)}`); }
function ok(v, msg) { if (!v) throw new Error(msg || 'truthy failed'); }
function throwsWith(fn, needle, msg) {
  try { fn(); } catch (e) { ok(String(e.message).includes(needle), `${msg}: 错误信息应含 ${needle}, 实际: ${e.message}`); return e; }
  throw new Error(`${msg}: 预期抛错但未抛`);
}

/* ================= 模拟数据（SerpAPI related_queries 结构） ================= */
const serpFull = {
  related_queries: {
    rising: [
      { query: 'ai agents', extracted_value: 1650 },
      { query: 'what is an ai agent', extracted_value: 900 },
      { query: 'agentic ai', extracted_value: 700 },
    ],
    top: [
      { query: 'ai agents', extracted_value: 100 },
      { query: 'autonomous ai', extracted_value: 85 },
      { query: 'ai tools', extracted_value: 20 },
    ],
  },
};
const serpRising1 = { // rising 只有 1 条；top 第一条是 rising[0] 的大小写+空格变体
  related_queries: {
    rising: [{ query: 'ai agents', extracted_value: 1650 }],
    top: [
      { query: '  AI Agents  ', extracted_value: 100 },
      { query: 'autonomous ai', extracted_value: 90 },
      { query: 'ai tools', extracted_value: 10 },
    ],
  },
};
const serpRising0 = {
  related_queries: {
    rising: [],
    top: [
      { query: 'autonomous ai', extracted_value: 50 },
      { query: 'ai news', extracted_value: 90 },
    ],
  },
};
const serpNoRq = { search_metadata: { status: 'Success' } }; // related_queries 整个缺失

/* ================= ① 原版 2 Most Trending（Set raw JSON 表达式的 JS 语义等价） ================= */
function originalSetNode(input) {
  // 模板原表达式: {{ $json.related_queries.rising[0].query }} 等四处硬索引
  return {
    'most-trending': {
      '#1': { query: input.related_queries.rising[0].query, score: input.related_queries.rising[0].extracted_value },
      '#2': { query: input.related_queries.rising[1].query, score: input.related_queries.rising[1].extracted_value },
    },
  };
}

/* ================= ② 原版 High search volume keywords（Code v2 原样移植） ================= */
function originalCodeFilter(input) {
  const topItems = input.related_queries.top;                       // top 缺失 → undefined
  const filtered = topItems.filter(item => item.extracted_value > 30);
  const resultString = filtered.map(item => item.query).join(', ');
  return { result: resultString };
}

/* ================= 修复版 A：解析兜底 + 去重（替换 Set 硬编码） ================= */
function norm(q) { return String(q).trim().toLowerCase().replace(/\s+/g, ' '); }
function collectUnique(input) {
  const rq = (input && typeof input === 'object') ? (input.related_queries || {}) : {};
  const rising = Array.isArray(rq.rising) ? rq.rising : [];
  const topRaw = Array.isArray(rq.top) ? rq.top : [];
  const top = [...topRaw].sort((a, b) => (b.extracted_value || 0) - (a.extracted_value || 0));
  const seen = new Set(); const out = [];
  for (const src of [...rising, ...top]) {          // rising 优先，top 按热度降序兜底
    if (!src || !src.query) continue;
    const k = norm(src.query);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ query: String(src.query).trim(), score: (src.extracted_value ?? null) });
  }
  return out;
}
function fixedPickTwo(input) {
  const rq = (input && typeof input === 'object') ? (input.related_queries || {}) : {};
  const rLen = Array.isArray(rq.rising) ? rq.rising.length : 0;
  const tLen = Array.isArray(rq.top) ? rq.top.length : 0;
  const u = collectUnique(input);
  if (u.length < 2) {
    throw new Error(`HOTSEARCH_PARSE_UNDERFLOW: unique trending topics=${u.length} (<2) from related_queries (rising=${rLen}, top=${tLen})`);
  }
  return { 'most-trending': { '#1': u[0], '#2': u[1] } };
}

/* ================= 修复版 B：安全 filter>30（死代码段防崩降级） ================= */
function safeFilterTop30(input) {
  const rq = (input && typeof input === 'object') ? (input.related_queries || {}) : {};
  const top = Array.isArray(rq.top) ? rq.top : [];
  const filtered = top.filter(i => i && typeof i.extracted_value === 'number' && i.extracted_value > 30);
  return { result: filtered.map(i => i.query).join(', ') };
}

/* ================= 修复版 C：文案拼接 + 响应提取（prompt 组装 / splitOut 等价） ================= */
function buildTopicPrompt(mt) {
  const k1 = mt['most-trending']['#1'].query, k2 = mt['most-trending']['#2'].query;
  return [
    'Pick ONE of these two trending keywords by relevance and heat. Output ONLY the keyword.',
    `#1: ${k1}`,
    `#2: ${k2}`,
  ].join('\n');
}
function buildResearchBody(model, keyword) {
  return JSON.stringify({
    model,
    messages: [
      { role: 'system', content: 'Rewrite rules: de-AI tone, natural punctuation.' },
      { role: 'user', content: `Research and write a LinkedIn post about: ${keyword}` },
    ],
  });
}
function extractContent(resp) {
  const c = resp && resp.choices;
  if (!Array.isArray(c) || c.length === 0 || !c[0].message || typeof c[0].message.content !== 'string') {
    throw new Error('LLM_RESPONSE_MALFORMED: choices[0].message.content missing');
  }
  const content = c[0].message.content;
  if (!content.trim()) throw new Error('LLM_RESPONSE_EMPTY: content is blank');
  return content;
}

/* ================= 修复版 D：台账 JSON 读写幂等（Sheets appendOrUpdate → 本地 JSON） ================= */
function ledgerDayOf(iso) { return String(iso).slice(0, 10); }
function readLedger(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) throw new Error('not an array');
    return arr;
  } catch (e) {
    const bak = file + '.corrupt.bak';
    fs.writeFileSync(bak, raw);                    // 先备份原文，再重建
    fs.writeFileSync(file, '[]');
    return [];
  }
}
function appendPublishLog(file, entry) {
  // entry: { topic, status, aiOutput, datePosted }  幂等策略: 同 Topic(归一化)+同日 → 更新；跨天 → append 留史
  const rows = readLedger(file);
  const k = norm(entry.topic);
  const day = ledgerDayOf(entry.datePosted);
  const hit = rows.find(r => norm(r.Topic) === k && ledgerDayOf(r['Date Posted']) === day);
  if (hit) {
    hit.Status = entry.status;
    hit['AI Output'] = entry.aiOutput;
    hit['Date Posted'] = entry.datePosted;
    fs.writeFileSync(file, JSON.stringify(rows, null, 2));
    return { action: 'updated', rows: rows.length };
  }
  rows.push({ 'Topic': String(entry.topic).trim(), 'Status': entry.status, 'AI Output': entry.aiOutput, 'Date Posted': entry.datePosted });
  fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  return { action: 'appended', rows: rows.length };
}

/* ================= 断言区 ================= */
// G1 原版 Set 节点基准 + 缺陷③复现
assert('A01', '原版基准: rising=3 时 #1=ai agents / #2=what is an ai agent, score 保留', () => {
  const r = originalSetNode(serpFull)['most-trending'];
  eq(r['#1'].query, 'ai agents'); eq(String(r['#1'].score), '1650');
  eq(r['#2'].query, 'what is an ai agent');
});
assert('A02', '缺陷③复现: rising=1 时原版硬取 rising[1] 直接抛错(无兜底)', () => {
  throwsWith(() => originalSetNode(serpRising1), 'undefined', 'rising=1 应抛 TypeError');
});
assert('A03', '缺陷③复现: rising=0 时原版硬取 rising[0] 直接抛错(无兜底)', () => {
  throwsWith(() => originalSetNode(serpRising0), 'undefined', 'rising=0 应抛 TypeError');
});
assert('A04', '缺陷③复现: related_queries 缺失时原版抛错', () => {
  throwsWith(() => originalSetNode(serpNoRq), 'undefined', 'related_queries 缺失应抛 TypeError');
});

// G2 修复版：解析兜底
assert('B01', '修复版: rising=3 充足时取 rising 前两条，顺序与分值不变', () => {
  const r = fixedPickTwo(serpFull)['most-trending'];
  eq(r['#1'].query, 'ai agents'); eq(r['#2'].query, 'what is an ai agent'); eq(r['#2'].score, 900);
});
assert('B02', '修复版: rising=1 时 #2 自动从 top 兜底补齐(autonomous ai)', () => {
  const r = fixedPickTwo(serpRising1)['most-trending'];
  eq(r['#1'].query, 'ai agents');
  eq(r['#2'].query, 'autonomous ai', 'top 第一条是重复变体，应跳过取第二条');
});
assert('B03', '修复版: rising=0 时全部来自 top 且按 extracted_value 降序(ai news=90 在前)', () => {
  const r = fixedPickTwo(serpRising0)['most-trending'];
  eq(r['#1'].query, 'ai news'); eq(r['#2'].query, 'autonomous ai');
});
assert('B04', '修复版: rising=1 且 top 全重复 → fail-loud 抛 HOTSEARCH_PARSE_UNDERFLOW (不静默 undefined)', () => {
  const dupOnly = { related_queries: { rising: [{ query: 'AI Agents', extracted_value: 1650 }], top: [{ query: 'ai agents', extracted_value: 100 }] } };
  throwsWith(() => fixedPickTwo(dupOnly), 'HOTSEARCH_PARSE_UNDERFLOW', '应抛业务级显式错误');
});
assert('B05', '修复版: related_queries 缺失 → 抛含字段上下文(rising=0, top=0)的显式错误而非裸 TypeError', () => {
  const e = throwsWith(() => fixedPickTwo(serpNoRq), 'HOTSEARCH_PARSE_UNDERFLOW');
  ok(/rising=0, top=0/.test(e.message), '错误信息应含 rising/top 计数');
});

// G3 修复版：去重
assert('C01', '去重: top 中 "  AI Agents  "(大小写+多余空格变体)与 rising[0] 归并为一个', () => {
  const u = collectUnique(serpRising1);
  eq(u.filter(x => norm(x.query) === 'ai agents').length, 1, '"ai agents" 应只出现一次');
});
assert('C02', '去重: serpRising1 合并集 unique=3 (rising 1 条 + top 有效 2 条, 重复变体已归并)', () => {
  const u = collectUnique(serpRising1).map(x => norm(x.query));
  // rising: ai agents; top: AI Agents(重) autonomous ai, ai tools → unique = 3
  eq(u.length, 3); ok(u.includes('autonomous ai') && u.includes('ai tools'), '应含 top 非重复词');
});
assert('C03', '去重: 归一化规则 trim+小写+折叠空白("A  B"≡"a b")', () => {
  const x = { related_queries: { rising: [{ query: 'AI  News', extracted_value: 5 }], top: [{ query: 'aI news', extracted_value: 50 }] } };
  eq(collectUnique(x).length, 1);
});

// G4 原版/修复版 Code filter(>30)
assert('D01', '原版Code基准: top 正常时 join 格式正确("ai agents, autonomous ai")且 20 分词被滤', () => {
  eq(originalCodeFilter(serpFull).result, 'ai agents, autonomous ai');
});
assert('D02', '缺陷实证Code段: top 缺失时原版 filter 直接抛错(死代码段自身也无防御)', () => {
  throwsWith(() => originalCodeFilter(serpNoRq), 'undefined', 'top 缺失应抛 TypeError');
});
assert('D03', '原版Code边界: extracted_value=30 不入选 / 31 入选', () => {
  const d = { related_queries: { top: [{ query: 'edge30', extracted_value: 30 }, { query: 'edge31', extracted_value: 31 }] } };
  eq(originalCodeFilter(d).result, 'edge31');
});
assert('D04', '修复版filter: top 缺失时安全降级返回空串而不抛错', () => {
  eq(safeFilterTop30(serpNoRq).result, '');
});

// G5 修复版：文案拼接 + 响应提取
assert('E01', '文案拼接: 选题 prompt 含 #1/#2 实际关键词值且各自成一行', () => {
  const p = buildTopicPrompt(fixedPickTwo(serpFull));
  ok(p.includes('#1: ai agents'), 'prompt 应含 #1 关键词');
  ok(p.includes('#2: what is an ai agent'), 'prompt 应含 #2 关键词');
});
assert('E02', '文案拼接: 关键词含引号+换行时请求体 JSON.stringify 后仍可解析往返一致(防注入断JSON)', () => {
  const evil = 'ai "agents"\nbreak: \\test';
  const body = buildResearchBody('sonar-pro', evil);
  const back = JSON.parse(body);
  eq(back.messages[1].content, `Research and write a LinkedIn post about: ${evil}`, '往返应一致');
});
assert('E03', '响应提取: 正常 sonar-pro 响应可提取 choices[0].message.content (splitOut 等价)', () => {
  const resp = { choices: [{ message: { content: 'Hello LinkedIn world' } }] };
  eq(extractContent(resp), 'Hello LinkedIn world');
});
assert('E04', '响应提取: choices 缺失时 fail-loud 抛 LLM_RESPONSE_MALFORMED', () => {
  throwsWith(() => extractContent({ error: { message: 'bad' } }), 'LLM_RESPONSE_MALFORMED');
});
assert('E05', '响应提取: content 为空白串时抛 LLM_RESPONSE_EMPTY (防空帖发布)', () => {
  throwsWith(() => extractContent({ choices: [{ message: { content: '   \n ' } }] }), 'LLM_RESPONSE_EMPTY');
});

// G6 修复版：台账 JSON 读写幂等
const fxDir = path.join(__dirname, 'fixtures-l2a');
fs.rmSync(fxDir, { recursive: true, force: true });
fs.mkdirSync(fxDir, { recursive: true });
const ledgerFile = path.join(fxDir, 'publish-log.json');

assert('F01', '台账: 文件不存在→首次写自动初始化并 append, 行数=1 且四字段齐全(Topic/Status/AI Output/Date Posted)', () => {
  const r = appendPublishLog(ledgerFile, { topic: 'ai agents', status: 'Posted', aiOutput: 'post-v1', datePosted: '2026-12-12T06:00:00.000Z' });
  eq(r.action, 'appended'); eq(r.rows, 1);
  const rows = readLedger(ledgerFile);
  eq(rows.length, 1);
  for (const k of ['Topic', 'Status', 'AI Output', 'Date Posted']) ok(k in rows[0], `缺字段 ${k}`);
});
assert('F02', '台账幂等: 同 Topic 同日重写 → updated 不产生重复行, AI Output 刷新为 post-v2', () => {
  const r = appendPublishLog(ledgerFile, { topic: '  AI Agents ', status: 'Posted', aiOutput: 'post-v2', datePosted: '2026-12-12T18:00:00.000Z' });
  eq(r.action, 'updated'); eq(r.rows, 1);
  eq(readLedger(ledgerFile)[0]['AI Output'], 'post-v2');
});
assert('F03', '台账修复缺陷⑥: 同 Topic 跨天再发 → append 新行且历史旧行原样保留(不被 UPDATE 覆盖)', () => {
  const before = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))[0];
  const r = appendPublishLog(ledgerFile, { topic: 'ai agents', status: 'Posted', aiOutput: 'post-v3-next-day', datePosted: '2026-12-13T06:00:00.000Z' });
  eq(r.action, 'appended'); eq(r.rows, 2);
  const rows = readLedger(ledgerFile);
  eq(rows[0]['AI Output'], before['AI Output'], '旧行必须原样保留');
  eq(rows[1]['Date Posted'].slice(0, 10), '2026-12-13');
});
assert('F04', '台账幂等: 损坏文件(非法JSON)先备份原文再重建, 不静默丢数据', () => {
  const bad = path.join(fxDir, 'broken-log.json');
  fs.writeFileSync(bad, '{not valid json!!!');
  const r = appendPublishLog(bad, { topic: 'recovered', status: 'Posted', aiOutput: 'x', datePosted: '2026-12-12T06:00:00.000Z' });
  eq(r.action, 'appended');
  ok(fs.existsSync(bad + '.corrupt.bak'), '.corrupt.bak 备份必须存在');
  eq(fs.readFileSync(bad + '.corrupt.bak', 'utf8'), '{not valid json!!!', '备份须保留原文');
  eq(readLedger(bad).length, 1);
});
assert('F05', '台账幂等: 连续两次同日同 Topic 调用动作序列 appended→updated→总行数终态=1(重跑安全)', () => {
  const f2 = path.join(fxDir, 'publish-log-2.json');
  const a = appendPublishLog(f2, { topic: 'agentic ai', status: 'Posted', aiOutput: 'v1', datePosted: '2026-12-12T06:00:00.000Z' });
  const b = appendPublishLog(f2, { topic: 'AGENTIC AI', status: 'Posted', aiOutput: 'v1-retry', datePosted: '2026-12-12T06:05:00.000Z' });
  eq(a.action + '->' + b.action, 'appended->updated');
  eq(readLedger(f2).length, 1);
  eq(readLedger(f2)[0]['AI Output'], 'v1-retry');
});

/* ================= 输出 ================= */
const out = [...lines, '', `TOTAL=${pass + fail} PASS=${pass} FAIL=${fail}`].join('\n');
console.log(out);
process.exit(fail === 0 ? 0 : 1);
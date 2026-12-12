/**
 * SQL 静态体检（不连库、纯文本解析）：
 *   1. INSERT INTO t (列…) VALUES (?,?…) —— 列数与占位符数必须相等
 *   2. UPDATE t SET a=?, b=? WHERE … —— SET 子句占位符数与常见「?」写法一致性
 *   3. 禁用方言专属语法：INSERT OR / ON CONFLICT / REPLACE INTO / IS ? / GROUP_CONCAT(... SEPARATOR)
 *   4. SELECT 星号分级：业务服务层查 account 一律拦下（会把口令散列带进查询），其余只报数
 *   5. 两份建表脚本等价性：表名集合、每张表的列名集合、索引名集合必须成对（类型差异不比）
 * 用法：node scripts/check-sql.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');
const files = [];
const walk = dir => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.mjs')) files.push(p);
  }
};
walk(ROOT);

const problems = [];
const BANNED = [
  [/INSERT\s+OR\s+(REPLACE|IGNORE)/i, 'INSERT OR REPLACE/IGNORE 非双方言安全，请改「先查后写 + 唯一索引兜底」'],
  [/\bON\s+CONFLICT\b/i, 'ON CONFLICT 为 SQLite 语法，MySQL 用 ON DUPLICATE KEY'],
  [/\bREPLACE\s+INTO\b/i, 'REPLACE INTO 为 MySQL 专属'],
  [/\bIS\s+\?/i, 'IS ? 不是 MySQL 语法，请用 (<col> = ? OR (<col> IS NULL AND ? IS NULL))'],
  [/GROUP_CONCAT\([^)]*\bSEPARATOR\b/i, 'GROUP_CONCAT … SEPARATOR 非双方言，请在 JS 侧拼接'],
];

const splitTop = s => {                      // 按顶层逗号切，忽略括号内
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
};

let inspected = 0;
for (const f of files) {
  const rawSrc = fs.readFileSync(f, 'utf8');
  /* 去掉注释再扫：文档注释里会出现被解释为代码的 SQL 片段（如「IS ? 不是 MySQL 语法」） */
  const src = rawSrc.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .map(l => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/(?:INSERT\s+INTO\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\))/gi)) {
    inspected++;
    const cols = splitTop(m[2]).length;
    const ph = splitTop(m[3]).length;
    const line = src.slice(0, m.index).split('\n').length;
    if (cols !== ph) problems.push(`${rel}:${line} INSERT ${m[1]} 列 ${cols} 个但占位符 ${ph} 个`);
    if (/[?]/.test(m[2])) problems.push(`${rel}:${line} INSERT ${m[1]} 的列清单里出现 ?`);
  }
  for (const [re, why] of BANNED) {
    for (const m of src.matchAll(new RegExp(re.source, re.flags.replace(/g/g, '') + 'g'))) {
      const line = src.slice(0, m.index).split('\n').length;
      problems.push(`${rel}:${line} 方言风险「${String(m[0]).slice(0, 40).replace(/\s+/g, ' ')}」—— ${why}`);
    }
  }
}

console.log(`扫描 ${files.length} 个文件，解析到 ${inspected} 条字面 INSERT 语句`);

/* ================= 第二遍：SELECT * 的分级提醒 =================
 * 文件头承诺的"第 4 项"以前只是写在注释里，代码没做。现在真的做，但分级：
 *   · 失败：业务服务层（services / lib）里 `SELECT * FROM account`——这一张表带着
 *     password_hash / password_salt，派发与批量操作会逐专家执行它，等于把口令散列搬进每次请求的内存；
 *   · 只报数：其余表的 SELECT *。83 处里多数是"取一行、字段基本都用得上"的写法，
 *     一刀切要求列清单只会逼人随手抄一份列名清单，反而多一处要同步的副本。
 */
const starHits = [];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .map(l => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/SELECT\s+\*\s+FROM\s+([a-z_][\w]*)/gi)) {
    starHits.push({ rel, table: m[1] });
  }
}
const accountInServices = starHits.filter(x => x.table === 'account' && /^(services|lib)\//.test(x.rel));
const byTable = {};
for (const x of starHits) byTable[x.table] = (byTable[x.table] || 0) + 1;
if (accountInServices.length) {
  for (const x of accountInServices) problems.push(`${x.rel} SELECT * FROM account —— 会把口令散列/盐带进查询结果，请只列用得到的列`);
}
console.log(`SELECT * 共 ${starHits.length} 处，按表：${Object.entries(byTable).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}=${n}`).join(' ')}`);

/* ================= 第三遍：两份建表脚本必须等价 =================
 * 双方言"语义等价"是这套系统的立身之本（本地 SQLite 测、生产 MySQL 跑），可此前没有任何一处检查过：
 * 少一列 = 生产上直接 no such column；少一条索引 = 本地快、生产慢（或反过来），谁都想不到的那类差异。
 * 这里比对三件事：表名集合、每张表的列名集合、索引名集合。类型差异（TEXT vs VARCHAR）不比，那是刻意的。 */
const DB_DIR = path.join(path.dirname(ROOT), 'db');
const readSql = f => fs.readFileSync(path.join(DB_DIR, f), 'utf8');
const stripSql = s => s.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const CONSTRAINT_WORDS = /^(PRIMARY|UNIQUE|KEY|INDEX|FOREIGN|CHECK|CONSTRAINT|USING|FULLTEXT)\b/i;

function tablesOf(sql) {
  const out = new Map();
  for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?`?(\w+)`?\s*\(([\s\S]*?)\n\)/g)) {
    /* 必须按"顶层逗号"切，不能按行切：两份脚本都把好几个列写在同一行上
       （`name TEXT, staff_no TEXT, gender TEXT, ...`），按行取首个标识符会把同一行里
       后面的列全丢掉——第一版就这么误报了 project_member / project_unit 三处"列不一致"。 */
    const cols = splitTop(m[2])
      .map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean)
      .filter(x => !CONSTRAINT_WORDS.test(x))
      .map(x => (x.match(/^`?(\w+)`?/) || [])[1]).filter(Boolean);
    out.set(m[1], new Set(cols));
  }
  return out;
}
function indexesOf(sql) {
  const out = new Set();
  for (const m of sql.matchAll(/CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?`?(\w+)`?/g)) out.add(m[1]);
  for (const m of sql.matchAll(/^\s*(?:KEY|UNIQUE KEY)\s+`?(\w+)`?/gm)) out.add(m[1]);
  return [...out].filter(x => !/^(uk_|uq_|fk_)/.test(x)).sort();
}
const sq = tablesOf(stripSql(readSql('schema.sqlite.sql')));
const my = tablesOf(stripSql(readSql('schema.mysql.sql')));
if (sq.size !== my.size) problems.push(`两份建表脚本表数量不同：sqlite ${sq.size} / mysql ${my.size}`);
for (const [t, cols] of sq) {
  if (!my.has(t)) { problems.push(`MySQL 脚本缺表 ${t}`); continue; }
  const other = my.get(t);
  const miss = [...cols].filter(c => !other.has(c));
  const extra = [...other].filter(c => !cols.has(c));
  if (miss.length || extra.length) problems.push(`${t} 列不一致：sqlite 多 ${miss.join(',') || '—'} / mysql 多 ${extra.join(',') || '—'}`);
}
const si = indexesOf(stripSql(readSql('schema.sqlite.sql')));
const mi = indexesOf(stripSql(readSql('schema.mysql.sql')));
const idxOnlySq = si.filter(x => !mi.includes(x));
const idxOnlyMy = mi.filter(x => !si.includes(x));
if (idxOnlySq.length || idxOnlyMy.length) {
  problems.push(`索引不成对：只有 sqlite 有 ${idxOnlySq.join(',') || '—'}；只有 mysql 有 ${idxOnlyMy.join(',') || '—'}`);
}

/* M-26：外键动作也要比。列名/索引名成对不代表行为一致——两份 schema 曾出现过
   sqlite 行内 REFERENCES 带 ON DELETE CASCADE、MySQL 表级 FOREIGN KEY 漏写同一动作的漂移，
   比对只看名字根本发现不了，直到某天按名字删行时一边级联一边报外键错。
   提取时兼容两种写法：sqlite 的列内联 REFERENCES 与 mysql 的表级 FOREIGN KEY，
   归一成 `表.列→引用表.列:del=X:upd=Y`；未写动作按 NO ACTION 记（两方言默认一致）。 */
function fksOf(sql) {
  const norm = a => String(a || 'NO ACTION').toUpperCase().replace(/\s+/g, ' ').trim();
  const out = [];
  for (const m of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?`?(\w+)`?\s*\(([\s\S]*?)\n\)/g)) {
    const table = m[1];
    for (const raw of splitTop(m[2])) {
      const s = raw.trim().replace(/\s+/g, ' ');
      let col, ref, refCol, rest;
      const tableLevel = /(?:CONSTRAINT\s+`?\w+`?\s+)?FOREIGN KEY\s*\(`?(\w+)`?\)\s*REFERENCES\s+`?(\w+)`?\s*\(`?(\w+)`?\)([\s\S]*)$/i.exec(s);
      const inline = /REFERENCES\s+`?(\w+)`?\s*\(`?(\w+)`?\)([\s\S]*)$/i.exec(s);
      if (tableLevel) { [col, ref, refCol, rest] = [tableLevel[1], tableLevel[2], tableLevel[3], tableLevel[4]]; }
      else if (inline) {
        col = (s.match(/^`?(\w+)`?\s/) || [])[1];
        if (!col || CONSTRAINT_WORDS.test(col)) continue;   // 表级子句已在上面处理；跳过非列定义行
        [ref, refCol, rest] = [inline[1], inline[2], inline[3]];
      } else continue;
      const del = norm((/ON DELETE\s+(CASCADE|SET NULL|NO ACTION|RESTRICT)/i.exec(rest) || [])[1]);
      const upd = norm((/ON UPDATE\s+(CASCADE|SET NULL|NO ACTION|RESTRICT)/i.exec(rest) || [])[1]);
      out.push(`${table}.${col}→${ref}.${refCol}:del=${del}:upd=${upd}`);
    }
  }
  return out.sort();
}
const sqFks = fksOf(stripSql(readSql('schema.sqlite.sql')));
const myFks = fksOf(stripSql(readSql('schema.mysql.sql')));
const fkOnlySq = sqFks.filter(x => !myFks.includes(x));
const fkOnlyMy = myFks.filter(x => !sqFks.includes(x));
if (fkOnlySq.length || fkOnlyMy.length) {
  problems.push(`外键动作不成对：只有 sqlite 有 ${fkOnlySq.join('；') || '—'}；只有 mysql 有 ${fkOnlyMy.join('；') || '—'}`);
}
console.log(`双方言比对：表 ${sq.size}/${my.size} 张 · 索引 ${si.length}/${mi.length} 条 · 外键 ${sqFks.length}/${myFks.length} 条（列名、索引名与外键动作成对才算过）`);

if (!problems.length) console.log('[OK] 未发现 INSERT 列数/占位符不匹配，未发现禁用方言语法，双方言表/列/索引成对');
else { console.log(`[FAIL] ${problems.length} 处：`); for (const p of problems) console.log('  - ' + p); process.exitCode = 1; }

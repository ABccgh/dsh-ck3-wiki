#!/usr/bin/env node
/**
 * 一次性历史差额：从旧静态索引生成时点到本次快照期间，主命名空间发生过编辑的页面。
 * 首次完整快照没有上一数据库快照可 diff，因此用 MediaWiki recentchanges 的修订历史补报告。
 * 只写 --data 下的 reports/，不修改当前快照。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { apiUrl } from '../lib/mediawiki.js';

const SITE = 'https://ck3.paradoxwikis.com';
const API = '/api.php';
const UA = 'dsh-ck3wiki-history/1.0 (+https://github.com/ABccgh/dsh-ck3-wiki; read-only; local research index)';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url) {
  let last;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await sleep(1200);
    try {
      const response = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(120000) });
      if (response.status === 429 || response.status >= 500) {
        const retry = Number(response.headers.get('retry-after'));
        await sleep(Math.max(1500 * 2 ** attempt, Number.isFinite(retry) ? retry * 1000 : 0));
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (data?.error) throw new Error(`${data.error.code}: ${data.error.info}`);
      return data;
    } catch (cause) {
      last = cause;
    }
  }
  throw last;
}

const argv = process.argv.slice(2);
const arg = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const dataDir = path.resolve(arg('--data', path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ck3-wiki-data')));
const since = arg('--since', '2026-11-20T07:48:19Z');
const until = arg('--until', new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
let token;
const records = [];
for (let i = 0; i < 100; i += 1) {
  const url = apiUrl(SITE, API, {
    action: 'query', list: 'recentchanges', rcnamespace: '0', rclimit: 500,
    rcstart: until, rcend: since, rcdir: 'older', rctype: 'edit|new|log',
    rcprop: 'title|ids|sizes|flags|user|comment|timestamp|loginfo|redirect', rccontinue: token,
  });
  const data = await getJson(url);
  for (const item of data?.query?.recentchanges ?? []) records.push(item);
  token = data?.continue?.rccontinue;
  if (!token) break;
}
const pages = new Map();
for (const item of records) {
  if (item.ns !== 0 || !item.title) continue;
  const entry = pages.get(item.title) ?? { title: item.title, edits: 0, first: item.timestamp, last: item.timestamp, firstRevid: item.revid ?? null, lastRevid: item.revid ?? null, newAt: null, users: new Set(), types: new Set(), summary: [] };
  if (item.type === 'edit' || item.type === 'new') entry.edits += 1;
  if (item.timestamp < entry.first) { entry.first = item.timestamp; entry.firstRevid = item.revid ?? entry.firstRevid; }
  if (item.timestamp > entry.last) { entry.last = item.timestamp; entry.lastRevid = item.revid ?? entry.lastRevid; }
  if (item.type === 'new') entry.newAt = item.timestamp;
  entry.users.add(item.user ?? '');
  entry.types.add(item.type ?? '');
  if (item.comment && entry.summary.length < 4) entry.summary.push(item.comment);
  pages.set(item.title, entry);
}
let classification = new Map();
const dbPath = path.join(dataDir, 'wiki.sqlite');
if (fs.existsSync(dbPath)) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    classification = new Map(db.prepare('SELECT p.title,c.domain,c.priority,c.review_status FROM classifications c JOIN pages p ON p.pageid=c.pageid').all().map((r) => [r.title, r]));
  } finally { db.close(); }
}
const rows = [...pages.values()].map((entry) => ({ ...entry, users: [...entry.users], types: [...entry.types], ...(classification.get(entry.title) ?? {}) }))
  .sort((a, b) => (b.priority === 'deep') - (a.priority === 'deep') || b.edits - a.edits || a.title.localeCompare(b.title));
const reportDir = path.join(dataDir, 'reports');
fs.mkdirSync(reportDir, { recursive: true });
const out = { generatedAt: new Date().toISOString(), since, until, recentChangeRecords: records.length, uniqueContentPages: rows.length, pages: rows };
fs.writeFileSync(path.join(reportDir, 'history-since-2026-11-20.json'), JSON.stringify(out, null, 2));
const lines = [
  '# CK3 Wiki 自旧索引以来的内容变化', '',
  `- 时间范围：${since} → ${until}`,
  `- 最近改动记录（主命名空间，含日志）：${records.length}；涉及内容页：${rows.length}`,
  `- 其中深读优先：${rows.filter((r) => r.priority === 'deep').length}`,
  '', '| 页面 | 编辑次数 | 首次 | 最近 | 领域 | 优先级 |', '|---|---:|---|---|---|---|',
  ...rows.map((r) => `| ${r.title} | ${r.edits} | ${r.first} | ${r.last} | ${r.domain ?? '未分类'} | ${r.priority ?? '-'} |`),
];
fs.writeFileSync(path.join(reportDir, 'history-since-2026-11-20.md'), `${lines.join('\n')}\n`);
console.log(JSON.stringify({ records: records.length, uniqueContentPages: rows.length, deep: rows.filter((r) => r.priority === 'deep').length, report: path.join(reportDir, 'history-since-2026-11-20.md') }, null, 2));

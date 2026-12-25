#!/usr/bin/env node
/**
 * CK3 Wiki 全量快照同步器（手工作业，不创建定时任务）。
 *
 * 只写 --data 指定的私有数据目录；先完整抓取所有页面与当前修订，再在一个 SQLite
 * 事务中发布新快照。任何页面抓取失败都不会切换 current_snapshot。
 *
 * 用法（Node 24 自带 node:sqlite）：
 *   node scripts/wiki-sync.mjs --data "D:\DSH workspace\ck3-wiki-data"
 *   node scripts/wiki-sync.mjs --data ... --check       # 只比对线上 revid，不写库
 *   node scripts/wiki-sync.mjs --data ... --max-pages 3 # 仅测试用的小样本
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  allCategoriesUrl, allPagesUrl, apiUrl, mapAllCategories, mapAllPages, mapPageText,
  pageUrl, revisionTextUrl,
} from '../lib/mediawiki.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA = path.resolve(HERE, '..', '..', 'ck3-wiki-data');
const SITE = 'https://ck3.paradoxwikis.com';
const API = '/api.php';
const UA = 'dsh-ck3wiki-sync/1.0 (+https://github.com/ABccgh/dsh-ck3-wiki; read-only; local research index)';
const TIMEOUT_MS = 120_000;
const CONCURRENCY = 1;
const REQUEST_GAP_MS = 350;
let lastRequestAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url) {
  let last;
  for (let attempt = 0; attempt < 9; attempt += 1) {
    try {
      const waitForGap = REQUEST_GAP_MS - (Date.now() - lastRequestAt);
      if (waitForGap > 0) await sleep(waitForGap);
      lastRequestAt = Date.now();
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const response = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA }, signal });
      const text = await response.text();
      if (response.status === 429 || response.status >= 500) {
        last = new Error(`HTTP ${response.status}`);
        const retry = Number(response.headers.get('retry-after'));
        const backoff = Math.min(60000, 1500 * (2 ** attempt));
        const retryAfter = Number.isFinite(retry) && retry > 0 ? Math.min(60000, retry * 1000) : 0;
        await sleep(Math.max(backoff, retryAfter));
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      const data = JSON.parse(text);
      if (data?.error !== undefined) throw new Error(`MediaWiki ${data.error.code ?? 'error'}: ${data.error.info ?? ''}`);
      return data;
    } catch (cause) {
      last = cause;
      if (attempt < 8) await sleep(Math.min(30000, 500 * (attempt + 1)));
    }
  }
  throw last ?? new Error('request failed');
}

async function mapLimit(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function classify({ title, categories = [] }) {
  const hay = title.toLowerCase();
  const cats = new Set(categories.map((value) => String(value).toLowerCase()));
  const rules = [
    ['补丁与版本', () => /^(patch\b|patches$|developer diaries|version history|downloadable content|upcoming|main page)/i.test(title) || ['patches'].some((c) => cats.has(c))],
    ['模组开发', () => cats.has('modding') || /modding$|^modding\b|^scripting$|^scopes\b|^effects\b|^triggers\b|^variables$|^script values$|^scripted effects$|^data types$|^defines$|^modifier list$|^weight modifier$|^flavorization$|^localization$|^customizable localization$|^interface$|^commands$|^console commands$|^exporters$|^fonts$|^particles$|^shaders$|^unit models$|^graphical assets$|^3d models$|^coat of arms modding$|^music modding$|^sound modding$|^map modding$|^terrain modding$|^holdings modding$|^resources modding$/i.test(title)],
    ['列表与数据', () => /^list(s)?\b|^base army cost$/i.test(title) || cats.has('lists')],
    ['活动与旅行', () => /activity|travel|tournament|wedding|feast|hunt|pilgrimage/i.test(title) || [...cats].some((c) => /activities|pregnancy|activities/i.test(c))],
    ['战争与军事', () => /army|warfare|\bwar\b|military|knight|men-at-arms|regiment|mercenar|holy order|casus belli|battle|siege|crusade|jihad|raider|raiding|commander/i.test(title) || [...cats].some((c) => /warfare|military/.test(c))],
    ['经济与贸易', () => /economy|gold|prosper|development|trade|market|merchant|republican|building|district|holding|domain|income|resource|goods?|route|loan|bank|company|port|patrician|guild|manor|estate/i.test(title) || [...cats].some((c) => /economy|trade|building|districts/.test(c))],
    ['成就与挑战', () => /^achievement$|achievement|challenge/i.test(title) || [...cats].some((c) => /achievement/.test(c))],
    ['文化、信仰与宗族', () => /culture|tradition|innovation|religion|faith|tenet|doctrine|holy site|pagan|abrahamic|dharmic|zoroastrian|rite|saint|heresy|head of faith|sect|dynasty|house|family|marriage|child|pregnancy/i.test(title) || [...cats].some((c) => /culture|religion|faith|dynasty/.test(c))],
    ['领地与政府', () => /title|realm|government|law|succession|vassal|council|administrative|nomadic|tribal|feudal|celestial|meritocratic|ecclesiastical|empire|kingdom|duchy|county|barony|hegemon|election|governance|power sharing|regency|obligation|authority|crown|theocracy|subject|trait/i.test(title)],
    ['角色、互动与谋略', () => /character|skill|attribute|education|lifestyle|scheme|hook|prisoner|duel|dread|stress|personality|focus|prowess|opinion|relation|ruler|courtier|interaction/i.test(title) || [...cats].some((c) => /characters|schemes/.test(c))],
    ['指南与入门', () => /guide|tutorial|beginner|faq|mechanics|tips|strategy|walkthrough/i.test(title) || cats.has('guides')],
  ];
  for (const [domain, matches] of rules) {
    if (matches(hay)) return domain;
  }
  return '综合与背景';
}

function deepPriority({ title, categories = [] }) {
  const cats = new Set(categories.map((value) => String(value).toLowerCase()));
  if (cats.has('modding') || cats.has('patches')) return 'deep';
  if (cats.has('1.21') || cats.has('1.21.1') || cats.has('1.21.2')) return 'deep';
  if (/^(Patch\b|Modding\b|Console commands|Effects|Triggers|Scripting|Scopes|Variables|Script values|Localization|Interface|Defines|Modifier list|Data types)/i.test(title)) return 'deep';
  return 'triage';
}

function extractSections(wikitext) {
  const sections = [{ ordinal: 0, level: 0, heading: '(lead)' }];
  const re = /^(={2,6})\s*(.+?)\s*\1\s*$/gm;
  let match;
  let ordinal = 1;
  while ((match = re.exec(wikitext)) !== null) {
    sections.push({ ordinal: ordinal++, level: match[1].length, heading: match[2].replace(/\s+/g, ' ').trim() });
  }
  return sections;
}

function extractLinks(wikitext) {
  const targets = new Set();
  const re = /\[\[\s*:?([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let match;
  while ((match = re.exec(wikitext)) !== null) {
    const target = match[1].trim().replace(/_/g, ' ');
    if (target === '' || /^(File|Image|Category):/i.test(target)) continue;
    targets.add(target);
  }
  return [...targets];
}

function schema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = OFF;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY, started_at TEXT NOT NULL, completed_at TEXT NOT NULL,
      site TEXT NOT NULL, stats_json TEXT NOT NULL, page_count INTEGER NOT NULL,
      content_count INTEGER NOT NULL, namespace_count INTEGER NOT NULL, summary TEXT
    );
    CREATE TABLE IF NOT EXISTS pages (
      pageid INTEGER PRIMARY KEY, ns INTEGER NOT NULL, title TEXT NOT NULL,
      redirect INTEGER NOT NULL DEFAULT 0, fullurl TEXT, touched TEXT
    );
    CREATE TABLE IF NOT EXISTS snapshot_pages (
      snapshot_id TEXT NOT NULL, pageid INTEGER NOT NULL, revid INTEGER,
      PRIMARY KEY (snapshot_id, pageid)
    );
    CREATE TABLE IF NOT EXISTS revisions (
      revid INTEGER PRIMARY KEY, pageid INTEGER NOT NULL, parentid INTEGER,
      timestamp TEXT, user TEXT, comment TEXT, size INTEGER, sha256 TEXT,
      wikitext TEXT, plain_text TEXT, categories_json TEXT
    );
    CREATE TABLE IF NOT EXISTS revision_sections (
      revid INTEGER NOT NULL, ordinal INTEGER NOT NULL, level INTEGER NOT NULL,
      heading TEXT NOT NULL, PRIMARY KEY (revid, ordinal)
    );
    CREATE TABLE IF NOT EXISTS page_links (
      pageid INTEGER NOT NULL, target_title TEXT NOT NULL, PRIMARY KEY (pageid, target_title)
    );
    CREATE TABLE IF NOT EXISTS categories (
      category TEXT PRIMARY KEY, size INTEGER, pages INTEGER, files INTEGER, subcats INTEGER
    );
    CREATE TABLE IF NOT EXISTS classifications (
      pageid INTEGER PRIMARY KEY, domain TEXT NOT NULL, basis TEXT NOT NULL,
      priority TEXT NOT NULL, review_status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS revision_fts USING fts5(
      revid UNINDEXED, title, body, tokenize='unicode61'
    );
    CREATE TABLE IF NOT EXISTS sync_changes (
      snapshot_id TEXT NOT NULL, pageid INTEGER NOT NULL, change TEXT NOT NULL,
      old_revid INTEGER, new_revid INTEGER, title TEXT,
      PRIMARY KEY (snapshot_id, pageid)
    );
    CREATE INDEX IF NOT EXISTS idx_snapshot_pages_revid ON snapshot_pages(snapshot_id, revid);
    CREATE INDEX IF NOT EXISTS idx_revisions_pageid ON revisions(pageid);
  `);
}

function metaGet(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
}

function contentPageIdSet(db, snapshotId) {
  if (!snapshotId) return new Map();
  const rows = db.prepare(`
    SELECT sp.pageid, sp.revid, p.title, p.ns, p.redirect
    FROM snapshot_pages sp JOIN pages p ON p.pageid = sp.pageid
    WHERE sp.snapshot_id = ? AND p.ns = 0 AND p.redirect = 0
  `).all(snapshotId);
  return new Map(rows.map((row) => [row.pageid, row]));
}

async function fetchAllPageMetadata(ns) {
  const result = [];
  let token;
  for (let pageNo = 0; pageNo < 200; pageNo += 1) {
    const url = allPagesUrl(SITE, API, { namespace: ns, filter: 'all', limit: 500, continue: token });
    const data = await getJson(url);
    result.push(...mapAllPages(data));
    token = data?.continue?.gapcontinue;
    if (!token) return result;
  }
  throw new Error(`namespace ${ns} exceeded pagination guard`);
}

async function fetchAllCategories() {
  const result = [];
  let token;
  for (let pageNo = 0; pageNo < 50; pageNo += 1) {
    const data = await getJson(allCategoriesUrl(SITE, API, { limit: 500, continue: token }));
    result.push(...mapAllCategories(data));
    token = data?.continue?.accontinue;
    if (!token) return result;
  }
  throw new Error('categories exceeded pagination guard');
}

async function fetchWikitextBatch(titles) {
  const url = apiUrl(SITE, API, {
    action: 'query', titles: titles.join('|'), prop: 'revisions|categories',
    rvslots: 'main', rvprop: 'ids|timestamp|user|comment|size|content',
    cllimit: 100, clshow: '!hidden',
  });
  const data = await getJson(url);
  const pages = Array.isArray(data?.query?.pages) ? data.query.pages : [];
  if (pages.length !== titles.length) {
    const missing = pages.filter((p) => p.missing === true).map((p) => p.title);
    if (missing.length > 0) throw new Error(`pages disappeared during sync: ${missing.join(', ')}`);
  }
  return pages;
}

function decodeBasicEntities(text) {
  return text.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

/**
 * 离线、确定性的 wikitext→可检索文本。不访问渲染 API，因此不受 action=parse 限流影响；
 * 全文搜索与引用只依赖 pinned revid 的 wikitext，模块/模板噪声被去掉，正文链接、标题和表格单元格保留。
 */
export function wikitextToPlain(wikitext) {
  let text = String(wikitext ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<(script|style|gallery|timeline|tabber)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  text = text.replace(/<ref\b[^>]*\/>/gi, ' ').replace(/<ref\b[^>]*>[\s\S]*?<\/ref>/gi, ' ');
  for (let i = 0; i < 12; i += 1) text = text.replace(/\{\{[^{}]*\}\}/g, ' ');
  text = text.replace(/\[\[(?:File|Image|Category):[^\]|]*(?:\|[^\]]*)?\]\]/gi, ' ');
  text = text.replace(/\[\[:?([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[:?([^\]|]+)\]\]/g, '$1');
  text = text.replace(/\[(?:https?:)?\/\/[^\s\]]+(?:\s+([^\]]+))?\]/g, (_, label) => label ?? '');
  text = text.replace(/^----+$/gm, ' ').replace(/'''''?|'''|''/g, '');
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[^>]+>/g, ' ');
  text = text.replace(/^(={2,6})\s*(.+?)\s*\1\s*$/gm, (_, eq, title) => `${'#'.repeat(eq.length)} ${title.trim()}`);
  text = text.split('\n').map((line) => {
    if (/^\s*\{\|/.test(line) || /^\s*\|\}/.test(line) || /^\s*\|-/.test(line)) return '';
    if (/^\s*[!|]/.test(line)) {
      const cut = line.indexOf('|', 1);
      return cut > 1 ? line.slice(1, cut).replace(/^[^|]*\|\s*/, '') + ' ' + line.slice(cut + 1).replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a) : line.slice(1);
    }
    return /^#{2,6} /.test(line) ? line : line.replace(/^\s*[*#]+\s*/, '');
  }).join('\n');
  text = decodeBasicEntities(text);
  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

async function buildSnapshot(options, log) {
  const startedAt = new Date().toISOString();
  const siteInfo = await getJson(apiUrl(SITE, API, { action: 'query', meta: 'siteinfo', siprop: 'general|statistics|namespaces' }));
  const stats = siteInfo.query.statistics;
  const nsList = Object.values(siteInfo.query.namespaces)
    .filter((ns) => Number.isInteger(ns?.id) && ns.id >= 0 && ns.id !== 6)
    .sort((a, b) => a.id - b.id);
  const allPages = [];
  for (const ns of nsList) {
    const pages = await fetchAllPageMetadata(ns.id);
    allPages.push(...pages);
    log(`metadata ns=${ns.id} (${ns.name || 'main'}): ${pages.length}`);
  }
  const categories = await fetchAllCategories();
  log(`categories: ${categories.length}; pages: ${allPages.length}`);
  let content = allPages.filter((page) => page.ns === 0 && !page.redirect);
  if (Number.isInteger(options.maxPages) && options.maxPages > 0) content = content.slice(0, options.maxPages);
  log(`content pages to fetch: ${content.length}`);

  const wikitextByPage = new Map();
  for (let i = 0; i < content.length; i += 20) {
    const batch = content.slice(i, i + 20);
    const pages = await fetchWikitextBatch(batch.map((page) => page.title));
    for (const page of pages) {
      if (page.missing === true || !Array.isArray(page.revisions) || page.revisions.length === 0) {
        throw new Error(`missing revision while syncing: ${page.title}`);
      }
      const revision = page.revisions[0];
      if (!Number.isInteger(revision.revid) || typeof revision.slots?.main?.content !== 'string') {
        throw new Error(`incomplete revision while syncing: ${page.title}`);
      }
      const expected = batch.find((item) => item.pageid === page.pageid);
      if (!expected) throw new Error(`unexpected pageid ${page.pageid} (${page.title})`);
      if (expected.lastrevid !== revision.revid) {
        throw new Error(`page changed during sync: ${page.title} metadata=${expected.lastrevid} revision=${revision.revid}; rerun`);
      }
      wikitextByPage.set(page.pageid, {
        title: page.title,
        revid: revision.revid,
        parentid: typeof revision.parentid === 'number' ? revision.parentid : null,
        timestamp: revision.timestamp ?? null,
        user: revision.user ?? null,
        comment: revision.comment ?? null,
        size: typeof revision.size === 'number' ? revision.size : null,
        wikitext: revision.slots.main.content,
        categories: Array.isArray(page.categories)
          ? page.categories.map((entry) => String(entry.title ?? '').replace(/^Category:/, '')).filter(Boolean)
          : [],
      });
    }
    log(`wikitext ${Math.min(i + 20, content.length)}/${content.length}`);
  }

  const plainByPage = new Map([...wikitextByPage.values()].map((page) => [page.revid, wikitextToPlain(page.wikitext)]));
  log(`plain text built offline: ${plainByPage.size}/${wikitextByPage.size}`);

  return { startedAt, siteInfo, stats, nsList, allPages, categories, wikitextByPage, plainByPage, content };
}

function publish(db, built, priorSnapshot, log) {
  const completedAt = new Date().toISOString();
  const snapshotId = completedAt.replace(/[-:.]/g, '');
  const { allPages, categories, wikitextByPage, plainByPage, content, stats, nsList } = built;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO snapshots
      (id, started_at, completed_at, site, stats_json, page_count, content_count, namespace_count, summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(snapshotId, built.startedAt, completedAt, SITE, JSON.stringify(stats), allPages.length, content.length, nsList.length, null);

    const upsertPage = db.prepare(`INSERT INTO pages(pageid, ns, title, redirect, fullurl, touched)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(pageid) DO UPDATE SET ns=excluded.ns, title=excluded.title,
        redirect=excluded.redirect, fullurl=excluded.fullurl, touched=excluded.touched`);
    const addSnapshotPage = db.prepare('INSERT INTO snapshot_pages(snapshot_id, pageid, revid) VALUES (?, ?, ?)');
    for (const page of allPages) {
      upsertPage.run(page.pageid, page.ns, page.title, page.redirect ? 1 : 0, page.fullurl ?? null, page.touched ?? null);
      if (Number.isInteger(page.lastrevid)) addSnapshotPage.run(snapshotId, page.pageid, page.lastrevid);
    }

    db.exec('DELETE FROM categories');
    const addCategory = db.prepare('INSERT INTO categories(category,size,pages,files,subcats) VALUES (?,?,?,?,?)');
    for (const category of categories) addCategory.run(category.category, category.size ?? null, category.pages ?? null, category.files ?? null, category.subcats ?? null);

    const hasRev = db.prepare('SELECT revid FROM revisions WHERE revid = ?');
    const insertRev = db.prepare(`INSERT INTO revisions
      (revid,pageid,parentid,timestamp,user,comment,size,sha256,wikitext,plain_text,categories_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    const insertSection = db.prepare('INSERT OR REPLACE INTO revision_sections(revid,ordinal,level,heading) VALUES (?,?,?,?)');
    const deleteLinks = db.prepare('DELETE FROM page_links WHERE pageid = ?');
    const insertLink = db.prepare('INSERT OR IGNORE INTO page_links(pageid,target_title) VALUES (?,?)');
    const insertFts = db.prepare('INSERT INTO revision_fts(revid,title,body) VALUES (?,?,?)');
    const classifyStmt = db.prepare(`INSERT INTO classifications(pageid,domain,basis,priority,review_status)
      VALUES (?,?,?,?,?) ON CONFLICT(pageid) DO UPDATE SET domain=excluded.domain,basis=excluded.basis,priority=excluded.priority,
      review_status=CASE WHEN classifications.priority=excluded.priority THEN classifications.review_status ELSE 'pending' END`);

    for (const page of content) {
      const rev = wikitextByPage.get(page.pageid);
      const plain = plainByPage.get(rev.revid) ?? '';
      const domain = classify({ title: rev.title, categories: rev.categories });
      const priority = deepPriority({ title: rev.title, categories: rev.categories });
      classifyStmt.run(page.pageid, domain, `categories=${rev.categories.join(',') || '(none)'}`, priority, 'pending');
      if (hasRev.get(rev.revid)) continue;
      insertRev.run(rev.revid, page.pageid, rev.parentid, rev.timestamp, rev.user, rev.comment, rev.size,
        crypto.createHash('sha256').update(rev.wikitext).digest('hex'), rev.wikitext, plain, JSON.stringify(rev.categories));
      for (const section of extractSections(rev.wikitext)) insertSection.run(rev.revid, section.ordinal, section.level, section.heading);
      deleteLinks.run(page.pageid);
      for (const target of extractLinks(rev.wikitext)) insertLink.run(page.pageid, target);
      insertFts.run(rev.revid, rev.title, plain);
    }

    if (priorSnapshot) {
      const old = contentPageIdSet(db, priorSnapshot);
      const now = new Map(content.map((page) => [page.pageid, wikitextByPage.get(page.pageid).revid]));
      const insChange = db.prepare('INSERT OR REPLACE INTO sync_changes(snapshot_id,pageid,change,old_revid,new_revid,title) VALUES (?,?,?,?,?,?)');
      for (const [pageid, revid] of now) {
        const row = old.get(pageid);
        if (!row) insChange.run(snapshotId, pageid, 'added', null, revid, wikitextByPage.get(pageid).title);
        else if (row.revid !== revid) insChange.run(snapshotId, pageid, 'changed', row.revid, revid, wikitextByPage.get(pageid).title);
      }
      for (const [pageid, row] of old) if (!now.has(pageid)) insChange.run(snapshotId, pageid, 'deleted', row.revid, null, row.title);
    }

    const upsertMeta = db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    upsertMeta.run('current_snapshot', snapshotId);
    upsertMeta.run('last_sync_attempt', completedAt);
    db.exec('COMMIT');
    log(`published snapshot ${snapshotId}`);
    return snapshotId;
  } catch (cause) {
    db.exec('ROLLBACK');
    throw cause;
  }
}

function writeReports(dataDir, db, snapshotId) {
  const reports = path.join(dataDir, 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const snapshot = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(snapshotId);
  const domainRows = db.prepare(`
    SELECT c.domain, COUNT(*) AS pages, SUM(c.priority='deep') AS deep, SUM(c.review_status='pending') AS pending
    FROM classifications c JOIN snapshot_pages sp ON sp.pageid=c.pageid AND sp.snapshot_id=?
    JOIN pages p ON p.pageid=c.pageid
    WHERE p.ns=0 AND p.redirect=0 GROUP BY c.domain ORDER BY pages DESC
  `).all(snapshotId);
  const pages = db.prepare(`
    SELECT p.pageid,p.title,p.redirect,c.domain,c.priority,c.review_status,sp.revid
    FROM snapshot_pages sp JOIN pages p ON p.pageid=sp.pageid LEFT JOIN classifications c ON c.pageid=p.pageid
    WHERE sp.snapshot_id=? AND p.ns=0 ORDER BY p.title
  `).all(snapshotId);
  const missingClass = pages.filter((p) => !p.redirect && !p.domain);
  const changes = db.prepare('SELECT * FROM sync_changes WHERE snapshot_id=? ORDER BY change,title').all(snapshotId);
  const report = {
    snapshot, domainRows, pages: pages.map((p) => ({ ...p })), missingClass, changes,
    fullNamespaces: db.prepare('SELECT ns, COUNT(*) AS pages FROM snapshot_pages sp JOIN pages p ON p.pageid=sp.pageid WHERE snapshot_id=? GROUP BY ns ORDER BY ns').all(snapshotId),
  };
  fs.writeFileSync(path.join(reports, `${snapshotId}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(reports, 'latest.json'), JSON.stringify({ snapshot: snapshotId, generatedAt: new Date().toISOString() }, null, 2));
  const lines = [
    `# CK3 Wiki 快照 ${snapshotId}`,
    '',
    `- 完成时间：${snapshot.completed_at}`,
    `- 全部命名空间页面：${snapshot.page_count}`,
    `- 主条目内容页（非重定向）：${snapshot.content_count}`,
    `- 分类数：${db.prepare('SELECT COUNT(*) AS n FROM categories').get().n}`,
    `- 未分类内容页：${missingClass.length}`,
    `- 与上一快照的变化：${changes.length}`,
    '',
    '## 领域覆盖',
    '| 领域 | 页面 | 深读优先 | 待复核 |',
    '|---|---:|---:|---:|',
    ...domainRows.map((r) => `| ${r.domain} | ${r.pages} | ${r.deep} | ${r.pending} |`),
    '',
    '> 本报告只记录覆盖与分类；领域归类是检索入口，不替代正文核验。',
  ];
  fs.writeFileSync(path.join(reports, `${snapshotId}.md`), `${lines.join('\n')}\n`);
  return report;
}

function checkDrift(db, livePages, liveCategories) {
  const current = metaGet(db, 'current_snapshot');
  if (!current) return { current: null, changes: [], categoryCount: 0 };
  const oldPages = new Map(db.prepare('SELECT p.pageid,p.title,p.ns,p.redirect,sp.revid FROM snapshot_pages sp JOIN pages p ON p.pageid=sp.pageid WHERE sp.snapshot_id=? AND p.ns=0').all(current).map((row) => [row.pageid, row]));
  const changes = [];
  for (const page of livePages.filter((p) => p.ns === 0)) {
    const old = oldPages.get(page.pageid);
    if (!old) changes.push({ kind: 'added', title: page.title, oldRevid: null, newRevid: page.lastrevid });
    else if (old.revid !== page.lastrevid) changes.push({ kind: 'changed', title: page.title, oldRevid: old.revid, newRevid: page.lastrevid });
    oldPages.delete(page.pageid);
  }
  for (const row of oldPages.values()) changes.push({ kind: 'deleted', title: row.title, oldRevid: row.revid, newRevid: null });
  const oldCats = new Set(db.prepare('SELECT category FROM categories').all().map((row) => row.category));
  const newCats = new Set(liveCategories.map((row) => row.category));
  const categories = { added: [...newCats].filter((x) => !oldCats.has(x)), removed: [...oldCats].filter((x) => !newCats.has(x)) };
  return { current, changes, categories };
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name, fallback) => {
    const index = argv.indexOf(name);
    return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
  };
  const dataDir = path.resolve(opt('--data', DEFAULT_DATA));
  const check = argv.includes('--check');
  const maxPagesRaw = opt('--max-pages', '');
  const maxPages = maxPagesRaw === '' ? undefined : Number(maxPagesRaw);
  const log = (message) => process.stderr.write(`[wiki-sync] ${message}\n`);
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'wiki.sqlite');

  if (check) {
    if (!fs.existsSync(dbPath)) throw new Error(`索引不存在：${dbPath}；先运行 wiki-sync`);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const prior = metaGet(db, 'current_snapshot');
    if (!prior) throw new Error('索引尚无完整快照');
    const live = [];
    for (const ns of [0, 14]) live.push(...await fetchAllPageMetadata(ns));
    const drift = checkDrift(db, live.filter((p) => p.ns === 0), await fetchAllCategories());
    const result = { checkedAt: new Date().toISOString(), ...drift };
    fs.mkdirSync(path.join(dataDir, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'reports', 'drift.json'), JSON.stringify(result, null, 2));
    process.stdout.write(`CK3 Wiki 实时校验：快照 ${prior}；内容页变化 ${drift.changes.length}；分类新增 ${drift.categories.added.length}、移除 ${drift.categories.removed.length}。\n`);
    for (const change of drift.changes.slice(0, 30)) process.stdout.write(`- ${change.kind}: ${change.title} (${change.oldRevid ?? '-'} → ${change.newRevid ?? '-'})\n`);
    db.close();
    process.exitCode = drift.changes.length === 0 ? 0 : 2;
    return;
  }

  const db = new DatabaseSync(dbPath);
  schema(db);
  const prior = metaGet(db, 'current_snapshot') ?? null;
  let built;
  try {
    built = await buildSnapshot({ maxPages, cacheDir: path.join(dataDir, 'cache', 'plain') }, log);
  } catch (cause) {
    const failedAt = new Date().toISOString();
    db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('last_failed_sync', failedAt);
    db.close();
    throw cause;
  }
  const snapshotId = publish(db, built, prior, log);
  const report = writeReports(dataDir, db, snapshotId);
  process.stdout.write(JSON.stringify({
    snapshot: snapshotId, pageCount: report.snapshot.page_count, contentCount: report.snapshot.content_count,
    namespaces: report.fullNamespaces, domains: report.domainRows, changes: report.changes.length,
    unclassified: report.missingClass.length,
  }, null, 2));
  db.close();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((cause) => {
    process.stderr.write(`[wiki-sync] FAILED: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}\n`);
    process.exitCode = 1;
  });
}

export { classify, deepPriority, extractSections, extractLinks, schema };

/**
 * MediaWiki 数据层：**纯函数**。每个端点一个 URL 构造器 + 一个响应映射器。
 *
 * 设计约束：
 * - 全部走 `action=query` / `action=parse` / `action=opensearch` 的只读接口，`format=json`
 *   且固定 `formatversion=2`（`formatversion=2` 下 `pages` 是数组、布尔字段是真布尔值，
 *   映射器只按这一种形状写）。
 * - 参数一律用 `URLSearchParams` 拼，不手写查询串：标题里的 `&`、空格、非 ASCII 都交给它。
 * - 映射器对缺字段是宽容的：Wiki 是外部数据，少一个字段不该让工具抛错。
 *
 * 本模块不 import 任何东西，也不做网络 IO——所有 IO 在 `http.js`，工具层只做编排。
 *
 * @module dsh-ck3-wiki/mediawiki
 */

/** 中文语境下最好认的命名空间标签（id 取自本站 siteinfo 实测）。 */
const NAMESPACE_LABELS = new Map([
  [-2, 'Media'],
  [-1, 'Special'],
  [0, ''],
  [1, 'Talk'],
  [2, 'User'],
  [3, 'User talk'],
  [4, 'Project'],
  [5, 'Project talk'],
  [6, 'File'],
  [7, 'File talk'],
  [8, 'MediaWiki'],
  [9, 'MediaWiki talk'],
  [10, 'Template'],
  [11, 'Template talk'],
  [12, 'Help'],
  [13, 'Help talk'],
  [14, 'Category'],
  [15, 'Category talk'],
  [828, 'Module'],
  [829, 'Module talk'],
  [1198, 'Translations'],
  [1199, 'Translations talk'],
  [5140, 'Console'],
  [5141, 'Console talk'],
]);

/**
 * 命名空间的显示标签。
 * @param {number|undefined} ns - 命名空间 id。
 * @returns {string} 标签；未知 id 回退成 `ns<id>`，0 返回空串。
 */
export function namespaceLabel(ns) {
  if (ns === undefined || ns === null) return '';
  if (NAMESPACE_LABELS.has(ns)) return NAMESPACE_LABELS.get(ns) ?? '';
  return `ns${ns}`;
}

/**
 * 去掉 base URL 末尾的斜杠。
 * @param {string} base - 站点根 URL。
 * @returns {string} 归一后的根 URL。
 */
export function normalizeBase(base) {
  return String(base ?? '').trim().replace(/\/+$/, '');
}

/**
 * 归一 `apiPath`：保证以 `/` 开头。
 * @param {string} apiPath - 接口路径。
 * @returns {string} 归一后的路径。
 */
export function normalizeApiPath(apiPath) {
  const value = String(apiPath ?? '').trim();
  if (value === '') return '/api.php';
  return value.startsWith('/') ? value : `/${value}`;
}

/**
 * 拼一个 API URL。值为 `undefined` / `null` 的参数会被丢掉。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @param {Record<string, string|number|boolean|undefined|null>} params - 查询参数。
 * @returns {string} 完整 URL。
 */
export function apiUrl(base, apiPath, params = {}) {
  const query = new URLSearchParams({ format: 'json', formatversion: '2' });
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    query.set(key, String(value));
  }
  return `${normalizeBase(base)}${normalizeApiPath(apiPath)}?${query.toString()}`;
}

/**
 * 文章页的规范 URL（站点 articlepath 是 `/$1`，空格写 `_`）。
 *
 * **按路径段编码**，并且把 `:` 还原成字面量——这两点是为了与站点自己的 `fullurl` 一致：
 * 实测 `Template:0/doc` 的规范 URL 是 `/Template:0/doc`，而整串 `encodeURIComponent`
 * 会给出 `/Template%3A0%2Fdoc`（`%2F` 在部分代理/服务器上还会被直接拒掉）。
 * `encodeURIComponent` 本来就不转义 `! ' ( ) * ~`，与 MediaWiki 的合法标题字符只差 `:`。
 * @param {string} base - 站点根 URL。
 * @param {string} title - 页面标题。
 * @returns {string} 文章 URL。
 */
export function pageUrl(base, title) {
  const encoded = String(title ?? '')
    .trim()
    .replace(/ /g, '_')
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
    .join('/');
  return `${normalizeBase(base)}/${encoded}`;
}

/**
 * 补 `Category:` 前缀。
 * @param {string} category - 分类名（可带可不带前缀）。
 * @returns {string} 带前缀的分类标题。
 */
export function categoryTitle(category) {
  const value = String(category ?? '').trim().replace(/^Category:/i, '');
  return `Category:${value}`;
}

/** siteinfo：站点名、MW 版本、统计。 */
export function siteInfoUrl(base, apiPath) {
  return apiUrl(base, apiPath, { action: 'query', meta: 'siteinfo', siprop: 'general|statistics' });
}

/** 全站分类目录（`list=allcategories`），用于发现分类而不必预先知道分类名。 */
export function allCategoriesUrl(base, apiPath, { prefix, limit, continue: continueToken } = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    list: 'allcategories',
    aclimit: limit,
    acprefix: prefix,
    accontinue: continueToken,
    acprop: 'size',
  });
}

/**
 * 全站页面目录（`generator=allpages` + `prop=info`）。
 *
 * 用 generator 而不是单独 `list=allpages`，这样一次请求同时带回 `lastrevid`、字节数、
 * touched、redirect 和规范 URL；翻页游标在 `continue.gapcontinue`。
 */
export function allPagesUrl(base, apiPath, {
  namespace = 0, prefix, filter = 'all', limit, continue: continueToken,
} = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    generator: 'allpages',
    gapnamespace: namespace,
    gapprefix: prefix,
    gapfilterredir: filter,
    gaplimit: limit,
    gapcontinue: continueToken,
    prop: 'info',
    inprop: 'url',
  });
}

/** 按修订号读取元数据；`withContent` 为 true 时同时带回该修订的 wikitext。 */
export function revisionInfoUrl(base, apiPath, { revid, withContent = false } = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    prop: 'revisions',
    revids: revid,
    rvprop: withContent
      ? 'ids|timestamp|user|comment|size|content'
      : 'ids|timestamp|user|comment|size',
    rvslots: withContent ? 'main' : undefined,
  });
}

/** 按修订号读取历史版本的渲染文本（`action=parse&oldid=…`）。 */
export function revisionTextUrl(base, apiPath, { revid } = {}) {
  return apiUrl(base, apiPath, {
    action: 'parse',
    oldid: revid,
    prop: 'text|revid|title',
    disabletoc: '1',
    disableeditsection: '1',
    disablelimitreport: '1',
  });
}

/** 全文检索（CirrusSearch，支持 `incategory:` / `intitle:` / `prefix:` / `insource:`）。 */
export function searchUrl(base, apiPath, { query, limit, offset, namespace } = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    list: 'search',
    srsearch: query,
    srlimit: limit,
    sroffset: offset,
    srnamespace: namespace,
    srprop: 'snippet|timestamp|wordcount|size',
    srinterwiki: '1',
  });
}

/** 标题前缀候选（opensearch）。`namespace` 传命名空间 id（`*` 表示全部）。 */
export function openSearchUrl(base, apiPath, { query, limit, namespace = '0' } = {}) {
  return apiUrl(base, apiPath, {
    action: 'opensearch',
    search: query,
    limit,
    namespace,
    redirects: 'resolve',
  });
}

/** 页面目录（parse sections）。 */
export function sectionsUrl(base, apiPath, title) {
  return apiUrl(base, apiPath, { action: 'parse', page: title, prop: 'sections', redirects: '1' });
}

/** 页面渲染 HTML（parse text），可只取一节。 */
export function pageTextUrl(base, apiPath, { title, section } = {}) {
  return apiUrl(base, apiPath, {
    action: 'parse',
    page: title,
    prop: 'text|revid',
    section,
    redirects: '1',
    disabletoc: '1',
    disableeditsection: '1',
    disablelimitreport: '1',
  });
}

/**
 * 页面原始 wikitext（整页，`action=query&prop=revisions`）。
 *
 * 用 query 而不是 parse 是为了同时拿到最后修订的元数据（时间/编辑者/摘要）；
 * 想只取某一节时走 {@link parseWikitextUrl}。
 */
export function wikitextUrl(base, apiPath, title) {
  return apiUrl(base, apiPath, {
    action: 'query',
    titles: title,
    prop: 'revisions',
    rvslots: 'main',
    rvprop: 'content|ids|timestamp|user|comment',
    rvlimit: '1',
    redirects: '1',
  });
}

/**
 * 某一节的原始 wikitext（`action=parse&prop=wikitext`）。
 *
 * `prop=revisions` 不支持分节，只有 `action=parse` 认 `section`；代价是 parse 不返回
 * 编辑者/摘要，所以只能在按节读取时用它。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @param {{ title?: string, section?: number }} [options] 参数。
 * @returns {string} 完整 URL。
 */
export function parseWikitextUrl(base, apiPath, { title, section } = {}) {
  return apiUrl(base, apiPath, {
    action: 'parse',
    page: title,
    prop: 'wikitext|revid',
    section,
    redirects: '1',
  });
}

/**
 * 页面元数据：pageid、字节数、最后编辑（时间/编辑者/摘要/revid）、分类与重定向来源。
 *
 * 最后编辑必须来自 `prop=revisions`：`prop=info` 只给 `touched`（页面链接表被触碰的时间），
 * 它不是内容最后编辑时间，拿它当「最后编辑」会持续误导。
 */
export function pageInfoUrl(base, apiPath, { title, categoryLimit } = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    titles: title,
    prop: 'info|revisions|categories',
    inprop: 'url|displaytitle',
    rvprop: 'timestamp|user|comment|ids',
    rvlimit: '1',
    cllimit: categoryLimit,
    clprop: 'timestamp|sortkey',
    redirects: '1',
  });
}

/**
 * 页面出链（`prop=links`）。
 *
 * 不存在页面时 `prop=links` 仍会返回一个带 `missing: true` 的页面对象，
 * 所以这里不需要额外的 `prop=info` 探测。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @param {{ title?: string, limit?: number, namespace?: number|string,
 *   continue?: string }} [options] 参数。`continue` 原样透传成 `plcontinue`。
 * @returns {string} 完整 URL。
 */
export function linksUrl(base, apiPath, { title, limit, namespace, continue: continueToken } = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    titles: title,
    prop: 'links',
    pllimit: limit,
    plnamespace: namespace,
    plcontinue: continueToken,
    redirects: '1',
  });
}

/**
 * 页面反向链接（`list=backlinks`）。
 *
 * 顺带带一个 `prop=info`：backlinks 对不存在的标题只会返回空列表，不给 missing 标记，
 * 没有这一项就分不清「没人链接它」还是「页面根本不存在」。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @param {{ title?: string, limit?: number, namespace?: number|string,
 *   continue?: string }} [options] 参数。`continue` 原样透传成 `blcontinue`。
 * @returns {string} 完整 URL。
 */
export function backlinksUrl(base, apiPath, { title, limit, namespace, continue: continueToken } = {}) {
  return apiUrl(base, apiPath, {
    action: 'query',
    titles: title,
    prop: 'info',
    list: 'backlinks',
    bltitle: title,
    bllimit: limit,
    blnamespace: namespace,
    blcontinue: continueToken,
    blredirect: '1',
    redirects: '1',
  });
}

/**
 * 分类成员（`list=categorymembers`）。
 *
 * 同样带 `prop=info`：不存在的分类页在 `list=categorymembers` 里只会得到空列表，
 * 需要 `missing` 标记才能区分「空分类」与「分类页不存在」。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @param {{ category?: string, limit?: number, type?: string,
 *   continue?: string }} [options] 参数。`continue` 原样透传成 `cmcontinue`。
 * @returns {string} 完整 URL。
 */
export function categoryMembersUrl(base, apiPath, { category, limit, type, continue: continueToken } = {}) {
  const title = categoryTitle(category);
  return apiUrl(base, apiPath, {
    action: 'query',
    titles: title,
    prop: 'info',
    list: 'categorymembers',
    cmtitle: title,
    cmlimit: limit,
    cmtype: type,
    cmcontinue: continueToken,
    cmprop: 'ids|title|type|timestamp',
  });
}

/**
 * 把「现在」对齐到缓存 TTL 窗口的整数倍。
 *
 * `recentchanges` 的 URL 里带 `rcstart`/`rcend` 两个精确到毫秒的时间戳，每次调用都不同，
 * 于是同一个参数永远命中不了 URL 缓存。按 TTL 窗口取整（`cacheTtlMs=0` 时退回每分钟）
 * 后，同一窗口内的重复调用就稳定命中缓存。
 * @param {number} nowMs - 当前时间戳（毫秒）。
 * @param {number} ttlMs - 缓存 TTL（毫秒）。
 * @returns {Date} 对齐后的时间。
 */
export function alignToCacheWindow(nowMs, ttlMs) {
  const windowMs = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.trunc(ttlMs) : 60_000;
  const base = Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now();
  return new Date(Math.floor(base / windowMs) * windowMs);
}

/**
 * 最近改动（list=recentchanges）。
 *
 * MediaWiki 没有「最近 N 天」参数，这里换算成 `rcstart`/`rcend` 两个时间戳：
 * `rcend` 越早越旧，`rcstart` 是较新的一端。`now` 应由 {@link alignToCacheWindow} 对齐，
 * 否则 URL 每次都不一样、缓存永不命中。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @param {{ limit?: number, namespace?: number|string, days?: number, now?: Date,
 *   continue?: string }} [options] 参数。`continue` 原样透传成 `rccontinue`。
 * @returns {string} 完整 URL。
 */
export function recentChangesUrl(base, apiPath, { limit, namespace, days = 7, now, continue: continueToken } = {}) {
  const end = now instanceof Date ? now : new Date();
  const start = new Date(end.getTime() - Math.max(1, Number(days) || 7) * 86_400_000);
  return apiUrl(base, apiPath, {
    action: 'query',
    list: 'recentchanges',
    rclimit: limit,
    rcnamespace: namespace,
    rcprop: 'title|ids|sizes|flags|user|comment|timestamp',
    rctype: 'edit|new',
    rcstart: end.toISOString(),
    rcend: start.toISOString(),
    rccontinue: continueToken,
  });
}

/**
 * 命名空间表与别名（`meta=siteinfo&siprop=namespaces|namespacealiases`）。
 *
 * 用来把用户写的命名空间名字/别名换成数字 id：MediaWiki 的 `srnamespace`/`plnamespace`
 * 这类参数只认数字，名字会被静默忽略（查询变成「全部命名空间」还带着一条 warning）。
 * @param {string} base - 站点根 URL。
 * @param {string} apiPath - 接口路径。
 * @returns {string} 完整 URL。
 */
export function namespaceInfoUrl(base, apiPath) {
  return apiUrl(base, apiPath, {
    action: 'query',
    meta: 'siteinfo',
    siprop: 'namespaces|namespacealiases',
  });
}

/**
 * `prop=info` 响应里的第一页。
 * @param {any} data - 解析后的 JSON。
 * @returns {any|undefined} 页面对象。
 */
function firstPage(data) {
  return data?.query?.pages?.[0];
}

/**
 * 响应里是否带「页面不存在」标记（`formatversion=2` 下是 `missing: true`）。
 *
 * `list=backlinks` / `list=categorymembers` 对不存在的标题只会给空列表，不会自己报错，
 * 所以这些请求会额外带一个 `prop=info`，用这个函数判断到底是「空」还是「不存在」。
 * @param {any} data - 解析后的 JSON。
 * @returns {boolean} 是否存在 missing 标记。
 */
export function pageMissing(data) {
  const pages = Array.isArray(data?.query?.pages) ? data.query.pages : [];
  return pages.length > 0 && pages.some((entry) => entry?.missing === true);
}

/**
 * 把 `query.redirects` 里「谁重定向到了这个标题」找出来。
 * @param {any} data - 解析后的 JSON。
 * @param {string} resolvedTitle - 解析后的最终标题。
 * @returns {string[]} 重定向来源标题。
 */
function redirectSources(data, resolvedTitle) {
  const list = data?.query?.redirects;
  if (!Array.isArray(list)) return [];
  return list.filter((entry) => entry?.to === resolvedTitle).map((entry) => String(entry.from));
}

/**
 * 命名空间表与别名归一。
 *
 * 返回 `byName` 供解析查找：键统一成「小写、下划线当空格」；
 * `formatversion=2` 的 namespaces 是按 id 键控的对象（id 不连续），别名在
 * `namespacealiases` 里（格式版本差异下别名字段可能是 `*`、`alias` 或 `name`）。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ list: Array<{ id: number, name: string, canonical: string }>,
 *   byName: Map<string, number>, describe: string[] }} 归一结果。
 */
export function mapNamespaces(data) {
  const source = data?.query?.namespaces;
  /** @type {Array<{ id: number, name: string, canonical: string }>} */
  const list = [];
  if (source !== null && typeof source === 'object') {
    for (const [key, value] of Object.entries(source)) {
      const id = Number(value?.id ?? key);
      if (!Number.isInteger(id)) continue;
      list.push({
        id,
        name: String(value?.name ?? ''),
        canonical: String(value?.canonical ?? ''),
      });
    }
  }
  list.sort((left, right) => left.id - right.id);

  const normalizeKey = (name) => String(name ?? '').replace(/_/g, ' ').trim().toLowerCase();
  /** @type {Map<string, number>} */
  const byName = new Map();
  for (const entry of list) {
    for (const name of [entry.name, entry.canonical]) {
      const key = normalizeKey(name);
      if (key !== '') byName.set(key, entry.id);
    }
  }
  // 主命名空间没有名字，补几个常见写法。
  for (const name of ['main', 'main namespace', 'article', '主条目']) byName.set(normalizeKey(name), 0);

  const aliases = Array.isArray(data?.query?.namespacealiases) ? data.query.namespacealiases : [];
  for (const alias of aliases) {
    const id = Number(alias?.id);
    const name = alias?.['*'] ?? alias?.alias ?? alias?.name;
    const key = normalizeKey(name);
    if (Number.isInteger(id) && key !== '') byName.set(key, id);
  }

  const describe = list
    .filter((entry) => entry.id >= 0 && entry.name !== '')
    .map((entry) => `${entry.id}（${entry.name}）`);
  return { list, byName, describe };
}

/**
 * 站点信息与统计。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ sitename: string, generator: string, server: string, articlepath: string, lang: string,
 *   mainpage: string, statistics: Record<string, number> }} 站点概况。
 */
export function mapSiteInfo(data) {
  const general = data?.query?.general ?? {};
  const statistics = data?.query?.statistics ?? {};
  return {
    sitename: String(general.sitename ?? ''),
    generator: String(general.generator ?? ''),
    server: String(general.server ?? ''),
    articlepath: String(general.articlepath ?? ''),
    lang: String(general.lang ?? ''),
    mainpage: String(general.mainpage ?? ''),
    statistics,
  };
}

/**
 * 检索结果。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ totalHits: number|null, hasMore: boolean, offset: number|null,
 *   items: Array<{ ns: number, title: string, pageid?: number, size?: number, wordcount?: number,
 *     timestamp?: string, snippet: string }> }} 归一结果。
 */
export function mapSearch(data) {
  const info = data?.query?.searchinfo ?? {};
  const items = Array.isArray(data?.query?.search) ? data.query.search : [];
  const nextOffset = data?.continue?.sroffset;
  return {
    totalHits: typeof info.totalhits === 'number' ? info.totalhits : null,
    hasMore: nextOffset !== undefined,
    offset: typeof nextOffset === 'number' ? nextOffset : null,
    items: items.map((item) => ({
      ns: Number(item.ns ?? 0),
      title: String(item.title ?? ''),
      pageid: typeof item.pageid === 'number' ? item.pageid : undefined,
      size: typeof item.size === 'number' ? item.size : undefined,
      wordcount: typeof item.wordcount === 'number' ? item.wordcount : undefined,
      timestamp: typeof item.timestamp === 'string' ? item.timestamp : undefined,
      snippet: String(item.snippet ?? ''),
    })),
  };
}

/**
 * opensearch 候选：响应是 `[查询词, 标题[], 描述[], URL[]]` 的四元数组。
 * @param {any} data - 解析后的 JSON。
 * @returns {Array<{ title: string, description: string, url: string }>} 候选列表。
 */
export function mapOpenSearch(data) {
  if (!Array.isArray(data)) return [];
  const titles = Array.isArray(data[1]) ? data[1] : [];
  const descriptions = Array.isArray(data[2]) ? data[2] : [];
  const urls = Array.isArray(data[3]) ? data[3] : [];
  return titles.map((title, index) => ({
    title: String(title),
    description: String(descriptions[index] ?? ''),
    url: String(urls[index] ?? ''),
  }));
}

/**
 * 页面目录。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ title: string, pageid?: number, sections: Array<{ index: string, level: string,
 *   number: string, line: string, anchor: string }> }} 目录。
 */
export function mapSections(data) {
  const parse = data?.parse ?? {};
  const sections = Array.isArray(parse.sections) ? parse.sections : [];
  return {
    title: String(parse.title ?? ''),
    pageid: typeof parse.pageid === 'number' ? parse.pageid : undefined,
    sections: sections.map((section) => ({
      index: String(section.index ?? ''),
      level: String(section.level ?? ''),
      number: String(section.number ?? ''),
      line: String(section.line ?? ''),
      anchor: String(section.anchor ?? ''),
      toclevel: Number(section.toclevel ?? 0),
    })),
  };
}

/**
 * `action=parse&prop=text` 的结果。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ title: string, pageid?: number, revid?: number, html: string }} 结果。
 */
export function mapPageText(data) {
  const parse = data?.parse ?? {};
  return {
    title: String(parse.title ?? ''),
    pageid: typeof parse.pageid === 'number' ? parse.pageid : undefined,
    revid: typeof parse.revid === 'number' ? parse.revid : undefined,
    html: typeof parse.text === 'string' ? parse.text : '',
  };
}

/**
 * 原始 wikitext。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ found: boolean, title: string, pageid?: number, ns?: number, revid?: number,
 *   timestamp?: string, user?: string, comment?: string, content: string, redirectFrom: string[] }} 结果。
 */
export function mapWikitext(data) {
  const page = firstPage(data) ?? {};
  const revision = page.revisions?.[0] ?? {};
  const title = String(page.title ?? '');
  return {
    found: page.missing !== true && typeof page.pageid === 'number',
    title,
    pageid: typeof page.pageid === 'number' ? page.pageid : undefined,
    ns: typeof page.ns === 'number' ? page.ns : undefined,
    revid: typeof revision.revid === 'number' ? revision.revid : undefined,
    timestamp: typeof revision.timestamp === 'string' ? revision.timestamp : undefined,
    user: typeof revision.user === 'string' ? revision.user : undefined,
    comment: typeof revision.comment === 'string' ? revision.comment : undefined,
    content: typeof revision.slots?.main?.content === 'string' ? revision.slots.main.content : '',
    redirectFrom: redirectSources(data, title),
  };
}

/**
 * `action=parse&prop=wikitext` 的结果（按节取源码时用）。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ found: boolean, title: string, pageid?: number, revid?: number, wikitext: string }} 结果。
 */
export function mapParseWikitext(data) {
  const parse = data?.parse ?? {};
  return {
    found: typeof parse.wikitext === 'string',
    title: String(parse.title ?? ''),
    pageid: typeof parse.pageid === 'number' ? parse.pageid : undefined,
    revid: typeof parse.revid === 'number' ? parse.revid : undefined,
    wikitext: typeof parse.wikitext === 'string' ? parse.wikitext : '',
  };
}

/**
 * 页面元数据。
 *
 * 「最后编辑」来自 `page.revisions[0]`（时间/编辑者/摘要/revid）；`page.touched` 是
 * 链接表被触碰的时间，不等于内容最后编辑时间，所以不再映射。
 * @param {any} data - 解析后的 JSON。
 * @returns {{ found: boolean, title: string, missing: boolean, pageid?: number, ns?: number,
 *   length?: number, revid?: number, timestamp?: string, user?: string, comment?: string,
 *   fullurl?: string, displaytitle?: string, redirectFrom: string[], categories: string[] }} 结果。
 */
export function mapPageInfo(data) {
  const page = firstPage(data) ?? {};
  const revision = Array.isArray(page.revisions) ? page.revisions[0] ?? {} : {};
  const title = String(page.title ?? '');
  const categories = Array.isArray(page.categories)
    ? page.categories.map((entry) => String(entry.title ?? '').replace(/^Category:/, '')).filter((name) => name !== '')
    : [];
  return {
    found: page.missing !== true && typeof page.pageid === 'number',
    title,
    missing: page.missing === true,
    pageid: typeof page.pageid === 'number' ? page.pageid : undefined,
    ns: typeof page.ns === 'number' ? page.ns : undefined,
    length: typeof page.length === 'number' ? page.length : undefined,
    revid: typeof revision.revid === 'number' ? revision.revid : typeof page.lastrevid === 'number' ? page.lastrevid : undefined,
    timestamp: typeof revision.timestamp === 'string' ? revision.timestamp : undefined,
    user: typeof revision.user === 'string' ? revision.user : undefined,
    comment: typeof revision.comment === 'string' ? revision.comment : undefined,
    fullurl: typeof page.fullurl === 'string' ? page.fullurl : undefined,
    displaytitle: typeof page.displaytitle === 'string' ? page.displaytitle : undefined,
    redirectFrom: redirectSources(data, title),
    categories,
  };
}

/**
 * 出链（prop=links）。
 * @param {any} data - 解析后的 JSON。
 * @param {string} requestedTitle - 调用方给的标题（用于在响应里找回对应页面）。
 * @returns {{ found: boolean, title: string, links: Array<{ ns: number, title: string }> }} 结果。
 */
export function mapLinks(data, requestedTitle = '') {
  const pages = Array.isArray(data?.query?.pages) ? data.query.pages : [];
  const page = pages.find((entry) => entry?.title === requestedTitle) ?? pages[0] ?? {};
  const links = Array.isArray(page.links) ? page.links : [];
  return {
    found: page.missing !== true && typeof page.pageid === 'number',
    title: String(page.title ?? ''),
    links: links.map((link) => ({ ns: Number(link.ns ?? 0), title: String(link.title ?? '') })),
  };
}

/**
 * 反向链接（list=backlinks）。
 * @param {any} data - 解析后的 JSON。
 * @returns {Array<{ pageid?: number, ns: number, title: string, redirect: boolean }>} 结果。
 */
export function mapBacklinks(data) {
  const items = Array.isArray(data?.query?.backlinks) ? data.query.backlinks : [];
  return items.map((item) => ({
    pageid: typeof item.pageid === 'number' ? item.pageid : undefined,
    ns: Number(item.ns ?? 0),
    title: String(item.title ?? ''),
    redirect: item.redirect === true,
  }));
}

/**
 * 分类成员。
 * @param {any} data - 解析后的 JSON。
 * @returns {Array<{ pageid?: number, ns: number, title: string, type: string, timestamp?: string }>} 结果。
 */
export function mapCategoryMembers(data) {
  const items = Array.isArray(data?.query?.categorymembers) ? data.query.categorymembers : [];
  return items.map((item) => ({
    pageid: typeof item.pageid === 'number' ? item.pageid : undefined,
    ns: Number(item.ns ?? 0),
    title: String(item.title ?? ''),
    type: String(item.type ?? (item.ns === 14 ? 'subcat' : item.ns === 6 ? 'file' : 'page')),
    timestamp: typeof item.timestamp === 'string' ? item.timestamp : undefined,
  }));
}

/**
 * 最近改动。
 * @param {any} data - 解析后的 JSON。
 * @returns {Array<{ type: string, ns: number, title: string, user: string, timestamp: string,
 *   comment: string, oldlen?: number, newlen?: number, revid?: number, redirect: boolean }>} 结果。
 */
export function mapRecentChanges(data) {
  const items = Array.isArray(data?.query?.recentchanges) ? data.query.recentchanges : [];
  return items.map((item) => ({
    type: String(item.type ?? 'edit'),
    ns: Number(item.ns ?? 0),
    title: String(item.title ?? ''),
    user: String(item.user ?? ''),
    timestamp: String(item.timestamp ?? ''),
    comment: String(item.comment ?? ''),
    oldlen: typeof item.oldlen === 'number' ? item.oldlen : undefined,
    newlen: typeof item.newlen === 'number' ? item.newlen : undefined,
    revid: typeof item.revid === 'number' ? item.revid : undefined,
    redirect: item.redirect === true,
  }));
}

/**
 * 全站分类目录。
 * @param {any} data - 解析后的 JSON。
 * @returns {Array<{ category: string, size?: number, pages?: number, files?: number, subcats?: number }>} 分类。
 */
export function mapAllCategories(data) {
  const items = Array.isArray(data?.query?.allcategories) ? data.query.allcategories : [];
  const number = (value) => (typeof value === 'number' ? value : undefined);
  return items.map((item) => ({
    category: String(item.category ?? item['*'] ?? ''),
    size: number(item.size),
    pages: number(item.pages),
    files: number(item.files),
    subcats: number(item.subcats),
  }));
}

/**
 * 全站页面目录。
 * @param {any} data - 解析后的 JSON。
 * @returns {Array<{ pageid?: number, ns: number, title: string, lastrevid?: number,
 *   length?: number, touched?: string, redirect: boolean, fullurl?: string }>} 页面。
 */
export function mapAllPages(data) {
  const pages = Array.isArray(data?.query?.pages) ? data.query.pages : [];
  return pages.map((page) => ({
    pageid: typeof page.pageid === 'number' ? page.pageid : undefined,
    ns: Number(page.ns ?? 0),
    title: String(page.title ?? ''),
    lastrevid: typeof page.lastrevid === 'number' ? page.lastrevid : undefined,
    length: typeof page.length === 'number' ? page.length : undefined,
    touched: typeof page.touched === 'string' ? page.touched : undefined,
    redirect: page.redirect === true,
    fullurl: typeof page.fullurl === 'string' ? page.fullurl : undefined,
  })).sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * 固定修订的元数据与可选 wikitext。
 * @param {any} data - 解析后的 JSON。
 * @param {number} requestedRevid - 请求的修订号（API 没有返回页面时保留）。
 * @returns {{ found: boolean, title?: string, pageid?: number, ns?: number, revid?: number,
 *   parentid?: number, timestamp?: string, user?: string, comment?: string, size?: number,
 *   content?: string }} 结果。
 */
export function mapRevision(data, requestedRevid) {
  const page = firstPage(data) ?? {};
  const revision = Array.isArray(page.revisions) ? page.revisions[0] ?? {} : {};
  const found = page.missing !== true && typeof revision.revid === 'number';
  return {
    found,
    title: typeof page.title === 'string' ? page.title : undefined,
    pageid: typeof page.pageid === 'number' ? page.pageid : undefined,
    ns: typeof page.ns === 'number' ? page.ns : undefined,
    revid: found ? revision.revid : requestedRevid,
    parentid: typeof revision.parentid === 'number' ? revision.parentid : undefined,
    timestamp: typeof revision.timestamp === 'string' ? revision.timestamp : undefined,
    user: typeof revision.user === 'string' ? revision.user : undefined,
    comment: typeof revision.comment === 'string' ? revision.comment : undefined,
    size: typeof revision.size === 'number' ? revision.size : undefined,
    content: typeof revision.slots?.main?.content === 'string' ? revision.slots.main.content : undefined,
  };
}

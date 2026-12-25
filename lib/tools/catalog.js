/**
 * 全站目录与固定修订工具：`ck3wiki_pages`、`ck3wiki_categories`、`ck3wiki_revision`。
 *
 * 它们补足原有 9 个只读工具无法完成的「全量发现」和「固定版本引用」：
 * 旧工具能做全文检索与单页读取，却没有办法枚举所有页面、从分类目录起步，或确认
 * 一段引文对应哪个 revid。三个工具都分页返回 MediaWiki 的原始 continuation。
 *
 * @module dsh-ck3-wiki/tools/catalog
 */

import {
  allCategoriesUrl,
  allPagesUrl,
  mapAllCategories,
  mapAllPages,
  mapPageText,
  mapRevision,
  pageUrl,
  revisionInfoUrl,
  revisionTextUrl,
} from '../mediawiki.js';
import { toText } from '../html-text.js';
import { defineTool } from '../tool-kit.js';
import {
  TEXT_OUTPUT, TOOL_TIMEOUT_MS, alwaysSafe, apiErrorText, apiWarningText, clampInt, clampLimit,
  createNamespaceResolver, formatAge, header, listedCap, unwrap,
} from './shared.js';

function continueHint(token) {
  return token === '' ? '已到末尾' : `下一次 continue=${token}`;
}

function truncateBudget(content, maxChars) {
  if (content.length <= maxChars) return content;
  const note = (kept) => `\n\n[已截断：共 ${content.length} 字符，以上为前 ${kept} 字符；提高 maxChars 可看更多。]`;
  let kept = Math.max(0, maxChars - note(content.length).length);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const next = Math.max(0, maxChars - note(kept).length);
    if (next === kept) break;
    kept = next;
  }
  return `${content.slice(0, kept)}${note(kept)}`;
}

/**
 * 注册三个全站目录与修订工具。
 * @param {{ tools: { register: Function } }} ctx - 插件上下文。
 * @param {Record<string, any>} config - 生效配置。
 * @param {{ reader: { read: Function } }} deps - 依赖。
 * @returns {string[]} 工具名。
 */
export function registerCatalogTools(ctx, config, deps) {
  const { reader } = deps;
  const namespaces = createNamespaceResolver(reader, config);
  const maxItems = listedCap(config, 100);
  const maxRevisionChars = 60_000;

  ctx.tools.register(
    defineTool({
      name: 'ck3wiki_categories',
      description:
        '分页枚举 CK3 Wiki 的全部分类及页面/文件/子分类数量，可按前缀筛选。'
        + '与 ck3wiki_category（读取一个分类的成员）配合，用于发现全站分类结构。',
      parameters: {
        prefix: { type: 'string', description: '只保留以此前缀开头的分类名。' },
        limit: { type: 'integer', description: `本页最多返回多少条，默认 50，上限 ${maxItems}。` },
        continue: { type: 'string', description: '原样传回上一次输出中的「下一次 continue=…」。' },
        fresh: { type: 'boolean', description: '为 true 时绕过 TTL 缓存重取。' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: alwaysSafe,
      timeoutMs: TOOL_TIMEOUT_MS,
      async execute(args, exec) {
        const limit = clampLimit(args.limit, 50, maxItems);
        const prefix = typeof args.prefix === 'string' && args.prefix.trim() !== '' ? args.prefix.trim() : undefined;
        const token = typeof args.continue === 'string' && args.continue !== '' ? args.continue : undefined;
        const url = allCategoriesUrl(config.wikiBaseUrl, config.apiPath, { prefix, limit, continue: token });
        const data = unwrap(await reader.read(url, { signal: exec.signal, fresh: args.fresh === true }), '读取分类目录');
        const rejected = apiErrorText(data, '读取分类目录');
        if (rejected !== '') return { text: rejected };
        const warning = apiWarningText(data, '分类目录');
        const items = mapAllCategories(data);
        if (items.length === 0) {
          return {
            text: `没有符合条件的分类${prefix === undefined ? '' : `（前缀「${prefix}」）`}。`
              + (warning === '' ? '' : `\n${warning}`),
          };
        }
        const next = typeof data?.continue?.accontinue === 'string' ? data.continue.accontinue : '';
        const lines = items.map((item, index) => {
          const meta = [
            item.size === undefined ? '' : `记录 ${item.size}`,
            item.pages === undefined ? '' : `页面 ${item.pages}`,
            item.subcats === undefined ? '' : `子分类 ${item.subcats}`,
            item.files === undefined ? '' : `文件 ${item.files}`,
          ].filter((part) => part !== '').join('，');
          return `${index + 1}. ${item.category}${meta === '' ? '' : `（${meta}）`}`;
        });
        return {
          text: `${header([`# 分类目录（本次 ${items.length} 条${prefix === undefined ? '' : `，前缀「${prefix}」`}）`])}`
            + `${lines.join('\n')}\n\n（${next === '' ? '已到末尾' : '还有更多'}；${continueHint(next)}）`
            + (warning === '' ? '' : `\n${warning}`),
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'ck3wiki_pages',
      description:
        '按命名空间、标题前缀与重定向状态分页枚举页面，返回 pageid、lastrevid、字节数、touched 与规范 URL。'
        + '用于全量目录、同步核对和寻找尚未被分类的页面。',
      parameters: {
        namespace: { type: 'string', description: '命名空间 id 或名字，默认 0（主条目）；传 * 仅用于查看说明，实际枚举须指定数字或名称。' },
        prefix: { type: 'string', description: '只保留以此标题前缀开头的页面。' },
        redirects: { type: 'string', enum: ['all', 'redirects', 'nonredirects'], description: '重定向过滤，默认 all。' },
        limit: { type: 'integer', description: `本页最多返回多少条，默认 50，上限 ${maxItems}。` },
        continue: { type: 'string', description: '原样传回上一次输出中的「下一次 continue=…」。' },
        fresh: { type: 'boolean', description: '为 true 时绕过 TTL 缓存重取。' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: alwaysSafe,
      timeoutMs: TOOL_TIMEOUT_MS,
      async execute(args, exec) {
        const limit = clampLimit(args.limit, 50, maxItems);
        const resolved = await namespaces.resolve(args.namespace, 0, { signal: exec.signal });
        if (resolved === '*') throw new Error('ck3wiki_pages 必须指定一个命名空间；先不带 namespace 枚举主条目，或传具体数字/名称。');
        const filter = ['all', 'redirects', 'nonredirects'].includes(args.redirects) ? args.redirects : 'all';
        const prefix = typeof args.prefix === 'string' && args.prefix.trim() !== '' ? args.prefix.trim() : undefined;
        const token = typeof args.continue === 'string' && args.continue !== '' ? args.continue : undefined;
        const url = allPagesUrl(config.wikiBaseUrl, config.apiPath, {
          namespace: resolved, prefix, filter, limit, continue: token,
        });
        const data = unwrap(await reader.read(url, { signal: exec.signal, fresh: args.fresh === true }), '读取页面目录');
        const rejected = apiErrorText(data, '读取页面目录');
        if (rejected !== '') return { text: rejected };
        const warning = apiWarningText(data, '页面目录');
        const items = mapAllPages(data);
        if (items.length === 0) {
          return {
            text: `命名空间 ${resolved} 中没有符合条件的页面${prefix === undefined ? '' : `（前缀「${prefix}」）`}。`
              + (warning === '' ? '' : `\n${warning}`),
          };
        }
        const next = typeof data?.continue?.gapcontinue === 'string' ? data.continue.gapcontinue : '';
        const lines = items.map((item, index) => {
          const meta = [
            item.pageid === undefined ? '' : `pageid ${item.pageid}`,
            item.lastrevid === undefined ? '' : `revid ${item.lastrevid}`,
            item.length === undefined ? '' : `${item.length} 字节`,
            item.touched === undefined ? '' : `touched ${formatAge(item.touched)}`,
            item.redirect ? '重定向' : '',
          ].filter((part) => part !== '').join('，');
          return `${index + 1}. ${item.title}${meta === '' ? '' : `（${meta}）`}${item.fullurl ? `\n   ${item.fullurl}` : ''}`;
        });
        return {
          text: `${header([`# 页面目录（命名空间 ${resolved}，本次 ${items.length} 条，redirects=${filter}）`])}`
            + `${lines.join('\n')}\n\n（${next === '' ? '已到末尾' : '还有更多'}；${continueHint(next)}）`
            + (warning === '' ? '' : `\n${warning}`),
        };
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'ck3wiki_revision',
      description:
        '读取一个固定修订号（revid）：元数据（页面、编辑者、时间、摘要、父修订）及可选纯文本或 wikitext。'
        + '用于顽固引用、核对快照和确认「这句话确实出自该版本」，不会自动跟随最新修订。',
      parameters: {
        revid: { type: 'integer', required: true, description: '要读取的修订号（正整数）。' },
        format: { type: 'string', enum: ['info', 'text', 'wikitext'], description: 'info（默认，仅元数据）、text（可读正文）或 wikitext（原始源码）。' },
        maxChars: { type: 'integer', description: `正文截断上限，默认 ${config.maxChars}，上限 ${maxRevisionChars}。` },
        fresh: { type: 'boolean', description: '为 true 时绕过 TTL 缓存重取。' },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: alwaysSafe,
      timeoutMs: TOOL_TIMEOUT_MS,
      async execute(args, exec) {
        const revid = clampInt(args.revid, 0);
        if (revid <= 0) throw new Error('revid 必须是正整数。');
        const format = ['info', 'text', 'wikitext'].includes(args.format) ? args.format : 'info';
        const maxChars = clampLimit(args.maxChars, config.maxChars, maxRevisionChars);
        const fresh = args.fresh === true;

        const infoUrl = revisionInfoUrl(config.wikiBaseUrl, config.apiPath, { revid, withContent: format === 'wikitext' });
        const infoData = unwrap(await reader.read(infoUrl, { signal: exec.signal, fresh }), '读取固定修订');
        const rejected = apiErrorText(infoData, '读取固定修订');
        if (rejected !== '') return { text: rejected };
        const warning = apiWarningText(infoData, '固定修订');
        const rev = mapRevision(infoData, revid);
        if (!rev.found) return { text: `修订 ${revid} 不存在或已不可读取。\n请求：${infoUrl}` };
        const canonical = rev.title === undefined ? '' : `${pageUrl(config.wikiBaseUrl, rev.title)}?oldid=${revid}`;
        const lines = [
          `# ${rev.title ?? '(未知标题)'}（revid ${revid}）`,
          canonical === '' ? '' : `来源：${canonical}`,
          rev.timestamp === undefined ? '' : `时间：${rev.timestamp}（${formatAge(rev.timestamp)}）`,
          rev.user === undefined ? '' : `编辑者：${rev.user}`,
          rev.comment === undefined ? '' : `摘要：${rev.comment}`,
          rev.parentid === undefined ? '' : `父修订：${rev.parentid}`,
          rev.size === undefined ? '' : `大小：${rev.size} 字节`,
        ];
        let content = rev.content;
        if (format === 'text') {
          const textUrl = revisionTextUrl(config.wikiBaseUrl, config.apiPath, { revid });
          const parsedData = unwrap(await reader.read(textUrl, { signal: exec.signal, fresh }), '读取固定修订正文');
          const parsedRejected = apiErrorText(parsedData, '读取固定修订正文');
          if (parsedRejected !== '') return { text: parsedRejected };
          const parsed = mapPageText(parsedData);
          const reduced = toText(parsed.html, {
            maxChars,
            scope: 'page',
            noisePatterns: config.noisePatterns,
            dropClasses: config.dropClasses,
            extraDropClasses: config.extraDropClasses,
          });
          content = reduced.text;
          if (parsed.revid !== undefined && parsed.revid !== revid) lines.push(`警告：返回的 revid=${parsed.revid}，与请求不符。`);
        } else if (format === 'wikitext') {
          content = truncateBudget(content ?? '', maxChars);
        }
        const body = format === 'info' ? '' : `\n\n${content ?? ''}`;
        return {
          text: `${header(lines)}${body}${warning === '' ? '' : `\n\n${warning}`}`,
        };
      },
    }),
  );

  return ['ck3wiki_categories', 'ck3wiki_pages', 'ck3wiki_revision'];
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';

function makeCtx() {
  const tools = new Map();
  return {
    tools,
    ctx: {
      tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); } },
      get() {},
      logger: { info() {}, warn() {} },
    },
  };
}

function respond(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

async function boot(handler) {
  const { ctx, tools } = makeCtx();
  const calls = [];
  await apply(ctx, { maxListedItems: 100, maxChars: 2000 }, {
    fetchImpl: async (url) => { calls.push(new URL(url)); return respond(handler(new URL(url))); },
  });
  return { tools, calls };
}

async function call(tools, name, args = {}) {
  return tools.get(name).execute(args, { signal: AbortSignal.timeout(5000) });
}

test('ck3wiki_categories 枚举分类、保留 continuation 并报告 warning', async () => {
  const { tools, calls } = await boot((url) => {
    assert.equal(url.searchParams.get('list'), 'allcategories');
    assert.equal(url.searchParams.get('acprefix'), 'Mod');
    return {
      query: { allcategories: [{ category: 'Modding', size: 10, pages: 7, subcats: 1, files: 2 }] },
      continue: { accontinue: 'next|cat' },
      warnings: { main: { warnings: 'fixture warning' } },
    };
  });
  const { text } = await call(tools, 'ck3wiki_categories', { prefix: 'Mod', limit: 5 });
  assert.match(text, /Modding/);
  assert.match(text, /记录 10/);
  assert.match(text, /下一次 continue=next\|cat/);
  assert.match(text, /fixture warning/);
  assert.ok(calls[0].searchParams.get('aclimit') === '5');
});

test('ck3wiki_pages 分页枚举带最后修订和字节数', async () => {
  const { tools } = await boot(() => ({
    query: { pages: [
      { pageid: 2, ns: 0, title: 'Zeta', lastrevid: 20, length: 123, touched: '2026-12-15T00:00:00Z', redirect: true },
      { pageid: 1, ns: 0, title: 'Alpha', lastrevid: 10, length: 99, touched: '2026-12-14T00:00:00Z' },
    ] },
    continue: { gapcontinue: 'Again|42' },
  }));
  const { text } = await call(tools, 'ck3wiki_pages', { prefix: 'A', redirects: 'nonredirects', limit: 2 });
  assert.ok(text.indexOf('Alpha') < text.indexOf('Zeta'), '页面应按标题排序');
  assert.match(text, /pageid 1，revid 10，99 字节/);
  assert.match(text, /Zeta.*重定向/);
  assert.match(text, /下一次 continue=Again\|42/);
});

test('ck3wiki_pages 拒绝星号命名空间而不是悄悄枚举全部', async () => {
  const { tools } = await boot(() => ({ query: { pages: [] } }));
  await assert.rejects(() => call(tools, 'ck3wiki_pages', { namespace: '*' }), /必须指定一个命名空间/);
});

test('ck3wiki_revision info 固定引用不泄露正文，并返回父修订和永久链接', async () => {
  const { tools, calls } = await boot(() => ({
    query: { pages: [{ pageid: 7, ns: 0, title: 'Patch 1.21.X', revisions: [{
      revid: 40971, parentid: 40970, timestamp: '2026-12-15T15:13:46Z', user: 'Kami-sama', comment: 'expand', size: 104468,
    }] }] },
  }));
  const { text } = await call(tools, 'ck3wiki_revision', { revid: 40971 });
  assert.match(text, /revid 40971/);
  assert.match(text, /编辑者：Kami-sama/);
  assert.match(text, /父修订：40970/);
  assert.match(text, /Patch_1\.21\.X\?oldid=40971/);
  assert.ok(!text.includes('secret-body'));
  assert.equal(calls[0].searchParams.get('rvslots'), null, 'info 不应请求正文');
});

test('ck3wiki_revision wikitext 按预算截断且不跟随新修订', async () => {
  const { tools } = await boot(() => ({
    query: { pages: [{ pageid: 7, ns: 0, title: 'X', revisions: [{
      revid: 5, timestamp: '2026-01-01T00:00:00Z', slots: { main: { content: 'abcdefghij'.repeat(50) } },
    }] }] },
  }));
  const { text } = await call(tools, 'ck3wiki_revision', { revid: 5, format: 'wikitext', maxChars: 120 });
  const block = text.split('\n\n').at(-1);
  assert.ok(block.length <= 120, `正文预算超限：${block.length}`);
  assert.match(block, /已截断：共 500 字符/);
});

test('ck3wiki_revision text 使用 oldid 读取历史版本渲染文本', async () => {
  const { tools, calls } = await boot((url) => {
    if (url.searchParams.get('action') === 'parse') {
      return { parse: { title: 'X', revid: 5, text: '<p>历史正文内容</p>' } };
    }
    return { query: { pages: [{ pageid: 7, ns: 0, title: 'X', revisions: [{
      revid: 5, parentid: 4, timestamp: '2026-01-01T00:00:00Z', user: 'A', comment: 'B', size: 10,
    }] }] } };
  });
  const { text } = await call(tools, 'ck3wiki_revision', { revid: 5, format: 'text' });
  assert.match(text, /历史正文内容/);
  assert.ok(calls.at(-1).searchParams.get('oldid') === '5');
});

test('ck3wiki_revision 区分不存在的修订和 API 错误', async () => {
  const missing = await boot(() => ({ query: { pages: [{ title: 'Missing', missing: true }] } }));
  assert.match((await call(missing.tools, 'ck3wiki_revision', { revid: 999 })).text, /修订 999 不存在/);
  const bad = await boot(() => ({ error: { code: 'badrevid', info: 'bad' } }));
  assert.match((await call(bad.tools, 'ck3wiki_revision', { revid: 999 })).text, /被 wiki 拒绝.*badrevid/);
});

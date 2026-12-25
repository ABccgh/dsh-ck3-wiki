import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, deepPriority, extractLinks, extractSections, wikitextToPlain } from '../scripts/wiki-sync.mjs';

test('所有领域都有明确入口，未知条目落到综合背景而非未分类', () => {
  const cases = [
    ['Artifact modding', ['Modding'], '模组开发'],
    ['Patch 1.21.X', ['Patches'], '补丁与版本'],
    ['Army', ['Warfare'], '战争与军事'],
    ['Market', ['Economy'], '经济与贸易'],
    ['Achievement', ['Achievements'], '成就与挑战'],
    ['Culture', ['Culture'], '文化、信仰与宗族'],
    ['Government', ['Realm'], '领地与政府'],
    ['Schemes', ['Schemes'], '角色、互动与谋略'],
    ["Beginner's guide", ['Guides'], '指南与入门'],
    ['List of counties', ['Lists'], '列表与数据'],
    ['A completely novel page', [], '综合与背景'],
  ];
  for (const [title, categories, expected] of cases) assert.equal(classify({ title, categories }), expected, title);
});

test('2026-12 Modding 新页和当前版本标记优先深读', () => {
  assert.equal(deepPriority({ title: 'Particles', categories: ['Modding'] }), 'deep');
  assert.equal(deepPriority({ title: 'Economy guide', categories: ['1.21', 'Guides'] }), 'deep');
  assert.equal(deepPriority({ title: 'Patch 1.21.X', categories: ['Patches'] }), 'deep');
  assert.equal(deepPriority({ title: 'A historical page', categories: ['1.0'] }), 'triage');
});

test('章节和链接抽取保留层级并过滤文件/分类链接', () => {
  const wiki = 'Lead\n== One ==\nText [[Target|label]] and [[:Second#Sub]] [[File:X.png]] [[Category:Y]]\n=== Child ===\n[[Target]]';
  assert.deepEqual(extractSections(wiki), [
    { ordinal: 0, level: 0, heading: '(lead)' },
    { ordinal: 1, level: 2, heading: 'One' },
    { ordinal: 2, level: 3, heading: 'Child' },
  ]);
  assert.deepEqual(extractLinks(wiki), ['Target', 'Second']);
});

test('wikitext 离线转文本去掉模板/注释，保留标题、正文与表格文字', () => {
  const text = wikitextToPlain('Lead <!-- hidden --> {{Navbox|x}} [[Modding|Mods]]\n== Rules ==\n{| class="wikitable"\n! Name !! Effect\n|-\n| Foo || [[Bar|bar value]]\n|}\n<ref>citation</ref>');
  assert.match(text, /^Lead\s+Mods/m);
  assert.match(text, /## Rules/);
  assert.match(text, /Foo/);
  assert.match(text, /bar value/);
  assert.ok(!text.includes('Navbox'));
  assert.ok(!text.includes('citation'));
});

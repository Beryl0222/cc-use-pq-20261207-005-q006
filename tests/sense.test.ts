import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { asLines } from '../src/io/documents.js';
import { batchItem, dictionary } from '../src/io/schema.js';
import { Auditor, verifyEvidence } from '../src/casebook/audit.js';
import { PassageIndex } from '../src/casebook/retrieval.js';
import { impact } from '../src/casebook/regression.js';
import { collectPacket, readPacket } from '../src/casebook/dossier.js';
import { periodMatches, senseUses } from '../src/text/senses.js';
import type { SenseRecord } from '../src/text/senses.js';
import { Lexicon } from '../src/text/lexicon.js';
import { searchBatch } from '../src/io/workbench.js';
import { pair, sampleDictionary } from './support.js';

function senses(): SenseRecord[] {
  return [
    { id: 'yunnan-live', alias: '晶石', code: 'quartz', region: '云南', period: '2010-2020',
      channel: '直播', status: 'confirmed', evidence: [{ note: '云南直播把晶石称石英' }] },
    { id: 'xinjiang-shop', alias: '晶石', code: 'glass', region: '新疆', period: '2010-2020',
      channel: '门店', status: 'confirmed', evidence: [{ note: '新疆门店把晶石称玻璃' }] },
    { id: 'generic-old', alias: '晶石', code: 'glass', period: '1990-2005',
      status: 'confirmed', evidence: [{ note: '旧时期晶石指玻璃' }] },
    { id: 'retracted-one', alias: '晶石', code: 'quartz', region: '辽宁', channel: '直播',
      status: 'retracted', evidence: [{ note: '辽宁直播的旧释义已撤销' }] }
  ];
}

function withSenses(base = sampleDictionary()) {
  const next = { ...base, senses: senses() };
  return dictionary(next);
}

test('相同字形在不同语境落到不同矿物，来源配置和个案字段都能提供语境', () => {
  const data = withSenses();
  const auditor = new Auditor(data);
    const yunnan = auditor.audit({
      ...pair('主石晶石。', '主石石英。', 'live-case'),
      region: '云南', period: '2015', channel: '直播'
    });
  assert.deepEqual(yunnan.listing.claims[0].values, ['quartz']);
  assert.deepEqual(yunnan.listing.claims[0].matched, ['region','period','channel']);
  assert.equal(yunnan.listing.claims[0].senses?.[0].senseId, 'yunnan-live');
  assert.equal(yunnan.decision, 'consistent');
  const xinjiang = auditor.audit({
    ...pair('主石晶石。', '主石玻璃。', 'shop-case'),
    region: '新疆', period: '2012', channel: '门店'
  });
  assert.deepEqual(xinjiang.listing.claims[0].values, ['glass']);
  assert.equal(xinjiang.decision, 'consistent');
  const sourceBacked = new Auditor(dictionary({
    ...data, sources: [{ id: 'live-case', region: '云南', period: '2015', channel: '直播' }]
  })).audit(pair('主石晶石。', '主石石英。', 'live-case'));
  assert.deepEqual(sourceBacked.listing.claims[0].values, ['quartz']);
  assert.equal(sourceBacked.input.sourceId, 'live-case');
  assert.deepEqual(sourceBacked.input.context, { region: '云南', period: '2015', channel: '直播' });
});

test('样品产地不改变说话人的用语地区', () => {
  const data = withSenses();
  const aimed = new Auditor(data).audit({
    ...pair('主石晶石。', '主石石英。', 'sample-case'),
    region: '云南', period: '2015', channel: '直播',
    samples: [{ region: '新疆' }]
  });
  assert.deepEqual(aimed.listing.claims[0].values, ['quartz']);
  assert.deepEqual(aimed.listing.claims[0].matched, ['region','period','channel']);
  assert.deepEqual(aimed.input.samples, [{ region: '新疆' }]);
  const unstated = new Auditor(data).audit(pair('主石晶石。', '主石石英。', 'bare'));
  assert.ok(unstated.listing.issues.some((issue) => issue.rule === 'unresolved-sense'));
  assert.equal(unstated.listing.claims.length, 0);
  assert.equal(unstated.decision, 'review');
});

test('只有所有可用解释结论一致时才给确定结论', () => {
  const data = sampleDictionary();
  const auditor = new Auditor(data);
  const bothSupported = auditor.audit(pair('主石晶石。', '主石石英或玻璃。', 'both'));
  assert.deepEqual(bothSupported.listing.claims[0].values, ['glass','quartz']);
  assert.equal(bothSupported.listing.claims[0].ambiguous, true);
  assert.equal(bothSupported.comparisons[0].result, 'inconclusive');
  assert.equal(bothSupported.comparisons[0].agreement, 'indeterminate');
  const bothConflict = auditor.audit(pair('主石晶石。', '主石和田玉。', 'conflict'));
  assert.equal(bothConflict.comparisons[0].result, 'contradicted');
  assert.equal(bothConflict.comparisons[0].agreement, 'unanimous');
  assert.equal(bothConflict.decision, 'mismatch');
  const mixed = auditor.audit(pair('主石晶石。', '主石玻璃。', 'mixed'));
  assert.equal(mixed.listing.issues.some((issue) => issue.rule === 'ambiguous-term'), true);
  const decision = mixed.comparisons[0];
  assert.equal(decision.result, 'inconclusive');
  assert.equal(decision.agreement, 'mixed');
  assert.ok(decision.interpretations?.some((row) => row.value === 'quartz' && row.result === 'contradicted'));
  assert.ok(decision.interpretations?.some((row) => row.value === 'glass' && row.result === 'supported'));
  assert.equal(mixed.decision, 'review');
});

test('词表管理者撤下或调整释义后，回归定位旧文案、检索候选和证据变化', () => {
  const base = sampleDictionary();
  const before = dictionary({ ...base, senses: senses() });
  const after = dictionary({ ...base, revision: 'next', senses: senses().filter((sense) => sense.id !== 'yunnan-live') });
  const inputs = [
    { ...pair('主石晶石。', '主石石英。', 'live'), region: '云南', period: '2015', channel: '直播' },
    { ...pair('配石晶石。', '配石玻璃。', 'shop'), region: '新疆', period: '2012', channel: '门店' },
    pair('主石玉石。', '主石翡翠。', 'unrelated')
  ];
  const result = impact(before, after, inputs);
  assert.deepEqual(result.reach.map((row) => row.caseId), ['live', 'shop']);
  const live = result.impacted.find((row) => row.caseId === 'live');
  assert.deepEqual(live?.definitions, ['sense/removed/yunnan-live']);
  assert.equal(live?.previous, 'consistent');
  assert.equal(live?.current, 'review');
  const shift = live?.retrieval.find((row) => row.text === '晶石');
  assert.deepEqual(shift?.candidatesBefore, ['quartz']);
  assert.deepEqual(shift?.candidatesAfter, []);
  assert.equal(shift?.knownBefore, true);
  assert.equal(shift?.retrievalFallback, true);
  assert.deepEqual(shift?.sensesBefore, ['yunnan-live:confirmed']);
  assert.equal(result.unchanged, 1);
});

test('只更新一个出售渠道的用法时，另一渠道的旧文案不受影响', () => {
  const base = sampleDictionary();
  const before = dictionary({ ...base, senses: senses() });
  const after = dictionary({ ...base, revision: 'next', senses: senses().map((sense) =>
    sense.id === 'xinjiang-shop' ? { ...sense, channel: '批发' } : sense) });
  const inputs = [
    { ...pair('主石晶石。', '主石石英。', 'live'), region: '云南', period: '2015', channel: '直播' },
    { ...pair('配石晶石。', '配石玻璃。', 'shop'), region: '新疆', period: '2012', channel: '门店' }
  ];
  const result = impact(before, after, inputs);
  assert.deepEqual(result.reach.map((row) => row.caseId), ['shop']);
  assert.deepEqual(result.impacted.map((row) => row.caseId), ['shop']);
  assert.match(result.definitions.find((row) => row.id === 'xinjiang-shop')?.key ?? '', /sense\/updated/);
  const shop = result.impacted[0];
  assert.deepEqual(shop.context, { region: '新疆', period: '2012', channel: '门店' });
  assert.deepEqual(shop.retrieval[0].candidatesBefore, ['glass']);
  assert.deepEqual(shop.retrieval[0].candidatesAfter, []);
});

test('原词检索保留曾使用该叫法的文本，按指定释义查证不把另一地区同形词视为同义', () => {
  const data = withSenses();
  const items = [
    { ...pair('主石晶石。', '主石石英。', 'live'), region: '云南', period: '2015', channel: '直播' },
    { ...pair('配石晶石。', '配石玻璃。', 'shop'), region: '新疆', period: '2012', channel: '门店' },
    { ...pair('链条晶石。', '链条玻璃。', 'old'), period: '1998' }
  ];
  const index = new PassageIndex(items, new Lexicon(data.revision, data.entries, data.senses ?? []),
    (item) => ({ region: item.region, period: item.period, channel: item.channel }));
  const literal = index.search('晶石', { limit: 10 });
  assert.deepEqual(literal.map((hit) => hit.caseId).sort(), ['live','old','shop']);
  const quartz = index.search('晶石', { limit: 10, sense: 'quartz' });
  assert.deepEqual(quartz.map((hit) => hit.caseId), ['live']);
  const glass = index.search('晶石', { limit: 10, sense: 'glass' });
  assert.deepEqual(glass.map((hit) => hit.caseId).sort(), ['old','shop']);
  const region = index.search('晶石', { limit: 10, region: '新疆' });
  assert.deepEqual(region.map((hit) => hit.caseId), ['shop']);
  assert.equal(literal[0].span.text.slice(literal[0].span.start, literal[0].span.end), literal[0].span.text);
});

test('证据包回读语境参与选义的字段和原词位置', () => {
  const data = withSenses();
  const item = { ...pair('主石晶石。', '主石石英。', 'live'), region: '云南', period: '2015', channel: '直播' };
  const report = new Auditor(data).audit(item);
  const packet = collectPacket(report, item);
  const read = readPacket(packet, 'c1', 5);
  assert.deepEqual(packet.context, { region: '云南', period: '2015', channel: '直播' });
  assert.equal(read.verdict.contextUsed?.senses[0], 'yunnan-live');
  assert.deepEqual(read.verdict.contextUsed?.matched, ['region','period','channel']);
  assert.equal(read.listing.refs[0].matchedBy?.[0], 'region');
  assert.equal(read.listing.refs[0].matched.text, '晶石');
  assert.equal(read.listing.excerpts[0].text, '主石晶石');
});

test('时期登记为年份或区间，均可判定是否交叠', () => {
  assert.equal(periodMatches('2010-2020','2015'), true);
  assert.equal(periodMatches('2015','2010-2020'), true);
  assert.equal(periodMatches('2010-2020','2005'), false);
  assert.equal(periodMatches(undefined,'2005'), true);
  assert.equal(periodMatches('2010-2020', undefined), false);
  assert.equal(periodMatches('民国时期','民国时期'), true);
});

test('释义选择在候选为空时如实回报，不做跨地区合并', () => {
  const data = withSenses();
  const chosen = senseUses('晶石', ['glass','quartz'], { region: '辽宁', channel: '直播' },
    data.senses ?? []);
  assert.equal(chosen.fallback, true);
  assert.deepEqual(chosen.candidates, []);
  assert.deepEqual(chosen.rawCandidates, ['glass','quartz']);
});

test('新来件按各自地区、时期和证书引用内容核对', async (t) => {
  const home = await mkdtemp(join(tmpdir(),'stone-sense-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const dictPath = join(home,'dictionary.json');
  const input = join(home,'cases.jsonl');
  const data = withSenses();
  await writeFile(dictPath, JSON.stringify(data));
  const rows = [
    { ...pair('主石晶石。', '主石石英。', 'yunnan'), region: '云南', period: '2015', channel: '直播' },
    { ...pair('主石晶石。', '主石玻璃。', 'xinjiang'), region: '新疆', period: '2012', channel: '门店' },
    { ...pair('主石晶石。','主石“晶石”。','quoted'), region: '云南', period: '2015', channel: '直播' }
  ];
  await writeFile(input, asLines(rows));
  const result = JSON.parse(await searchBatch(input,dictPath,'晶石',
    { limit: 10, sense: 'quartz' })) as { hits: Array<{ caseId: string }> };
  assert.deepEqual([...new Set(result.hits.map((hit) => hit.caseId))].sort(), ['quoted','yunnan']);
  const empty = JSON.parse(await searchBatch(input,dictPath,'晶石',
    { limit: 10, region: '海南' })) as { hits: unknown[] };
  assert.equal(empty.hits.length, 0);
  assert.deepEqual(batchItem({ ...rows[0], sourceId: undefined }), rows[0]);
});

test('证书可按自己的语境取义，转述原话仍按引用处理', () => {
  const data = withSenses();
  const item = {
    ...pair('主石晶石。', '主石定名：晶石。', 'two-contexts'),
    region: '云南', period: '2015', channel: '直播',
    certificateContext: { region: '新疆', channel: '门店' }, samples: [{ region: '云南' }]
  };
  const report = new Auditor(data).audit(item);
  assert.deepEqual(report.listing.claims[0].values, ['quartz']);
  assert.deepEqual(report.certificate.claims[0].values, ['glass']);
  assert.deepEqual(report.input.certificateContext, { region: '新疆', period: '2015', channel: '门店' });
  assert.equal(report.comparisons[0].result, 'contradicted');
  assert.deepEqual(report.input.samples, [{ region: '云南' }]);
  const quoted = {
    ...pair('主石晶石。', '主石，证书注“晶石”。', 'quoted-cert'),
    region: '云南', period: '2015', channel: '直播',
    certificateContext: { region: '新疆', channel: '门店' }
  };
  const mixed = new Auditor(data).audit(quoted);
  assert.equal(mixed.certificate.claims[0].mode, 'quoted');
  assert.deepEqual(mixed.certificate.claims[0].values, ['glass']);
  assert.equal(mixed.comparisons[0].result, 'inconclusive');
  assert.match(mixed.comparisons[0].reason, /缺少/);
  assert.equal(mixed.decision, 'review');
  assert.throws(() => batchItem({ ...item, sourceId: 'live-case' }), /来源/);
  const onlySource = { ...item, region: undefined, period: undefined, channel: undefined,
    sourceId: 'live-case' };
  assert.throws(() => batchItem(onlySource), /代替/);
  const packet = collectPacket(report, item);
  assert.deepEqual(packet.certificateContext, { region: '新疆', period: '2015', channel: '门店' });
});

test('待核对件来源字段互相排斥时拒绝混用', () => {
  const data = withSenses();
  const two = { ...pair('主石晶石。', '主石石英。', 'live'), region: '云南' };
  assert.equal(batchItem(two).region, '云南');
  assert.throws(() => batchItem({ ...two, sourceId: 'live-case' }), /同时指定/);
  assert.throws(() => new Auditor({ ...data, sources: [{ id: 'missing', region: '云南' }] })
    .audit({ ...two, sourceId: 'absent' }), /不存在的来源/);
});

test('只调整来源配置时，回归说明语境变化并保留原词检索', () => {
  const data = withSenses();
  const base = dictionary({ ...data, sources: [{ id: 'live', region: '云南', period: '2012-2018',
    channel: '直播' }] });
  const next = dictionary({ ...base, revision: 'next',
    sources: [{ id: 'live', region: '云南', period: '2012-2018', channel: '批发' }] });
  const item = { ...pair('主石晶石。', '主石石英。', 'live'), sourceId: 'live' };
  const result = impact(base, next, [item]);
  assert.deepEqual(result.definitions.map((row) => row.key), ['source/updated/live']);
  const row = result.impacted[0];
  assert.deepEqual(row.context, { region: '云南', period: '2012-2018', channel: '批发' });
  assert.equal(row.previous, 'consistent');
  assert.equal(row.current, 'review');
  assert.deepEqual(row.retrieval[0].sensesBefore, ['yunnan-live:confirmed']);
  assert.equal(row.retrieval[0].retrievalFallback, true);
  assert.equal(result.rollup.context, 1);
  assert.equal(result.evidence[0].changes.some((change) => change.type === 'context'), true);
  verifyEvidence(new Auditor(next).audit(item), item);
});

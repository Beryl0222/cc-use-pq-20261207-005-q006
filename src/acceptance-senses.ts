import assert from 'node:assert/strict';
import { auditBatch, coverageBatch, regressionBatch, searchBatch } from './io/workbench.js';

const dictionary = 'fixtures/senses.json';
const input = 'fixtures/senses-cases.jsonl';
const rows = (await auditBatch(input,dictionary)).trim().split('\n').map((line) => JSON.parse(line));
const byId = new Map(rows.slice(1).map((row) => [row.report.caseId,row.report]));
assert.equal(rows[0].summary.accepted,4);
assert.equal(rows[0].summary.rejected,0);
const yunnan = byId.get('sense-yunnan');
assert.deepEqual(yunnan.listing.claims[0].values,['quartz']);
assert.deepEqual(yunnan.listing.claims[0].matched,['region','period','channel']);
assert.equal(yunnan.decision,'consistent');
const xinjiang = byId.get('sense-xinjiang');
assert.deepEqual(xinjiang.listing.claims[0].values,['glass']);
assert.equal(xinjiang.decision,'consistent');
const unstated = byId.get('sense-unstated');
assert.ok(unstated.listing.issues.some((issue: { rule: string }) => issue.rule === 'unresolved-sense'));
assert.equal(unstated.decision,'review');
const sample = byId.get('sense-sample');
assert.deepEqual(sample.input.samples,[{ region:'新疆' }]);
assert.deepEqual(sample.listing.claims[0].values,['quartz']);
assert.deepEqual(sample.listing.claims[0].matched,['region','period','channel']);

const literal = JSON.parse(await searchBatch(input,dictionary,'晶石',{ limit:10 })) as { hits: Array<{ caseId: string }> };
assert.equal(literal.hits.length,4);
const quartz = JSON.parse(await searchBatch(input,dictionary,'晶石',{ limit:10, sense:'quartz' })) as { hits: Array<{ caseId: string }> };
assert.deepEqual(quartz.hits.map((hit) => hit.caseId).sort(),['sense-sample','sense-yunnan']);
const glass = JSON.parse(await searchBatch(input,dictionary,'晶石',{ limit:10, sense:'glass' })) as { hits: Array<{ caseId: string }> };
assert.deepEqual(glass.hits.map((hit) => hit.caseId),['sense-xinjiang']);

const coverage = JSON.parse(await coverageBatch(input,dictionary)) as { senses: Array<{ id: string; usageCount: number }>; unresolvedSenses: Array<{ caseId: string }> };
const live = coverage.senses.find((row: { id: string }) => row.id === 'yunnan-live');
assert.equal(live?.usageCount,2);
assert.equal(coverage.unresolvedSenses[0].caseId,'sense-unstated');

const regression = JSON.parse(await regressionBatch(input,dictionary,dictionary)) as { impacted: unknown[] };
assert.equal(regression.impacted.length,0);
process.stdout.write(JSON.stringify(rows[0].summary,null,2) + '\n');

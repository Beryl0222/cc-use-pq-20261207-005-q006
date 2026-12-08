import { Auditor } from './audit.js';
import type { AuditReport, Decision } from './audit.js';
import { changeKey, changesBetween, changesReaching, retrievalShifts } from './dictionary-diff.js';
import type { RetrievalShift } from './dictionary-diff.js';
import { mergeCaseContext } from './context.js';
import { fingerprintDictionary } from './fingerprint.js';
import { Lexicon } from '../text/lexicon.js';
import type { Claim } from '../claims/model.js';
import type { BatchItem, DictionaryData } from '../io/schema.js';
import type { Relation } from '../compare/evidence.js';
import type { UsageContext } from '../text/senses.js';

interface RecordClaim {
  claim: Claim;
  outcome: Relation;
  evidence: Claim[];
}

interface Alignment {
  old: RecordClaim[];
  current: RecordClaim[];
  left: number;
  right: number;
}

interface Delta {
  type: 'added' | 'removed' | 'boundary' | 'meaning' | 'decision' | 'evidence' | 'context';
  old: RecordClaim[];
  current: RecordClaim[];
  contextBefore?: UsageContext;
  contextAfter?: UsageContext;
}

const sameSpan = (a: Claim, b: Claim) => a.span.start === b.span.start && a.span.end === b.span.end;

function includes(a: Claim, b: Claim): boolean {
  return a.span.start < b.span.end && b.span.start < a.span.end;
}

function sorted(report: AuditReport): RecordClaim[] {
  const lineage = new Map(report.certificate.claims.map((claim) => [claim.id, claim]));
  return report.comparisons.map((comparison, index) => ({
    claim: report.listing.claims[index],
    outcome: comparison.result,
    evidence: comparison.evidence.flatMap((id) => {
      const claim = lineage.get(id);
      return claim ? [claim] : [];
    })
  })).sort((a, b) => a.claim.span.start - b.claim.span.start || a.claim.span.end - b.claim.span.end);
}

function keyOf(claim: Claim): string {
  return JSON.stringify([claim.part,claim.feature,claim.mode,claim.values,claim.unit,claim.range,
    claim.senses?.map((use) => [use.senseId, use.code, use.status]) ?? []]);
}

function evidenceFootprint(items: Claim[]): string {
  return JSON.stringify(items.map((e) => [e.span.start,e.span.end,keyOf(e)]).sort());
}

function alignment(old: RecordClaim[], current: RecordClaim[]): Alignment[] {
  const all = [
    ...old.map((value) => ({ side: 'old' as const, value })),
    ...current.map((value) => ({ side: 'current' as const, value }))
  ].sort((a, b) => a.value.claim.span.start - b.value.claim.span.start ||
    a.value.claim.span.end - b.value.claim.span.end);
  const groups: Alignment[] = [];
  for (const { side,value } of all) {
    const span = value.claim.span;
    let group = groups.at(-1);
    if (!group || group.right <= span.start) {
      group = { old: [], current: [], left: span.start, right: span.end };
      groups.push(group);
    }
    group[side].push(value);
    group.right = Math.max(group.right,span.end);
  }
  return groups;
}

function disjointPairs(group: Alignment): boolean {
  return group.old.every((before) => !group.current.some((after) => includes(before.claim, after.claim)));
}

function classify(group: Alignment): Delta[] {
  const before = group.old;
  const after = group.current;
  if (!before.length || !after.length) {
    return [{ type: before.length ? 'removed' : 'added', old: before, current: after }];
  }
  if (disjointPairs(group)) {
    return [{ type: 'removed', old: before, current: [] }, { type: 'added', old: [], current: after }];
  }
  if (before.length !== after.length || before.some((item,i) => !sameSpan(item.claim,after[i].claim))) {
    return [{ type: 'boundary', old: before, current: after }];
  }
  const changes: Delta[] = [];
  for (const [i, prior] of before.entries()) {
    const latest = after[i];
    if (keyOf(prior.claim) !== keyOf(latest.claim)) {
      changes.push({ type:'meaning', old:[prior],current:[latest] });
    }
    if (prior.outcome !== latest.outcome) {
      changes.push({ type:'decision', old:[prior],current:[latest] });
    }
    if (evidenceFootprint(prior.evidence) !== evidenceFootprint(latest.evidence)) {
      changes.push({ type:'evidence', old:[prior],current:[latest] });
    }
  }
  return changes;
}

function sameInput(prior: AuditReport, current: AuditReport): boolean {
  return prior.caseId === current.caseId &&
    prior.input.listingDigest === current.input.listingDigest &&
    prior.input.certificateDigest === current.input.certificateDigest &&
    prior.input.listingVersion === current.input.listingVersion &&
    prior.input.certificateVersion === current.input.certificateVersion;
}

/**
 * A source configuration edit changes the usage context a case is interpreted
 * in without changing its transcript. That is still a dictionary-side change,
 * but the samples and case-supplied context must stay identical.
 */
function sameBasis(prior: AuditReport, current: AuditReport): boolean {
  return sameInput(prior, current) &&
    JSON.stringify(prior.input.samples) === JSON.stringify(current.input.samples);
}

function sameCertificateContext(prior: AuditReport, current: AuditReport): boolean {
  return JSON.stringify(prior.input.certificateContext) === JSON.stringify(current.input.certificateContext);
}

function occurrences(report: AuditReport): Array<{ text: string; values: string[] }> {
  return [...report.listing.claims, ...report.certificate.claims]
    .map((claim) => ({ text: claim.span.text, values: claim.values }));
}

export function regression(old: AuditReport[], current: AuditReport[]) {
  const prior = new Map(old.map((audit) => [audit.caseId, audit]));
  if (prior.size !== old.length || current.length !== old.length ||
    new Set(current.map((audit) => audit.caseId)).size !== current.length) {
    throw new Error('回归检查要求待比较件完全对应');
  }
  const rollup: Record<Delta['type'], number> = {
    added: 0, removed: 0, boundary: 0, meaning: 0, decision: 0, evidence: 0, context: 0
  };
  const transitions: Partial<Record<Decision, Partial<Record<Decision, number>>>> = {};
  const evidence = [];
  for (const report of current) {
    const before = prior.get(report.caseId);
    if (!before || !sameBasis(before,report)) {
      throw new Error('词表回归不能混入商品或证书正文的更换：' + report.caseId);
    }
    const deltas = alignment(sorted(before),sorted(report)).flatMap(classify);
    if (JSON.stringify(before.input.context) !== JSON.stringify(report.input.context) ||
      !sameCertificateContext(before, report)) {
      deltas.push({ type: 'context', old: [], current: [],
        contextBefore: before.input.context, contextAfter: report.input.context });
    }
    const stats = transitions[before.decision] ?? {};
    stats[report.decision] = (stats[report.decision] ?? 0) + 1;
    transitions[before.decision] = stats;
    for (const delta of deltas) {
      rollup[delta.type] += 1;
    }
    if (deltas.length || before.decision !== report.decision) {
      evidence.push({
        caseId:report.caseId, previous:before.decision, current:report.decision,
        lexiconBefore:before.listing.lexiconRevision, lexiconAfter:report.listing.lexiconRevision,
        changes:deltas
      });
    }
  }
  return { cases:current.length, transitions, rollup, evidence };
}

export interface ImpactedCase {
  caseId: string;
  sourceId?: string;
  context: UsageContext;
  previous: Decision;
  current: Decision;
  definitions: string[];
  retrieval: Array<{
    side: RetrievalShift['side'];
    text: string;
    candidatesBefore: string[];
    candidatesAfter: string[];
    sensesBefore: string[];
    sensesAfter: string[];
    /** Before the decision the spelling had no registered alias at all. */
    knownBefore: boolean;
    /** After the decision the spelling no longer has a usable sense here. */
    retrievalFallback: boolean;
  }>;
}

export function impact(before: DictionaryData, after: DictionaryData, inputs: BatchItem[]) {
  const changes = changesBetween(before, after);
  const prior = inputs.map((item) => new Auditor(before).audit(item));
  const current = inputs.map((item) => new Auditor(after).audit(item));
  const beforeMap = new Map(prior.map((report) => [report.caseId, report]));
  const beforeLexicon = new Lexicon(before.revision, before.entries, before.senses ?? []);
  const afterLexicon = new Lexicon(after.revision, after.entries, after.senses ?? []);
  const impacted: ImpactedCase[] = [];
  const covered = new Set<string>();
  for (const report of current) {
    const old = beforeMap.get(report.caseId);
    const input = inputs.find((item) => item.caseId === report.caseId);
    if (!old || !input) {
      continue;
    }
    // Only old文案 whose wording and own usage context touch a changed definition.
    const definitions = changesReaching(changes, occurrences(old), old.input.context, old.input.sourceId);
    const sourceAfter = mergeCaseContext(after, input);
    const shifts = retrievalShifts(input, beforeLexicon, afterLexicon,
      (side) => mergeCaseContext(before, input, side).context,
      (side) => mergeCaseContext(after, input, side).context);
    if (!definitions.length && !shifts.length) {
      continue;
    }
    covered.add(report.caseId);
    impacted.push({
      caseId: report.caseId,
      ...(sourceAfter.sourceId === undefined ? {} : { sourceId: sourceAfter.sourceId }),
      context: sourceAfter.context,
      previous: old.decision,
      current: report.decision,
      definitions: definitions.map(changeKey),
      retrieval: shifts.map((shift) => ({
        side: shift.side, text: shift.text,
        candidatesBefore: shift.before.candidates, candidatesAfter: shift.after.candidates,
        sensesBefore: shift.before.senses, sensesAfter: shift.after.senses,
        knownBefore: shift.before.known, retrievalFallback: shift.after.fallback
      }))
    });
  }
  const detailed = regression(prior, current);
  const reach = new Map<string, string[]>();
  for (const report of prior) {
    const reached = changesReaching(changes, occurrences(report), report.input.context, report.input.sourceId).map(changeKey);
    if (reached.length) {
      reach.set(report.caseId, reached);
    }
  }
  return {
    cases: current.length,
    dictionaryBefore: before.revision,
    dictionaryAfter: after.revision,
    dictionaryDigestBefore: fingerprintDictionary(before),
    dictionaryDigestAfter: fingerprintDictionary(after),
    definitions: changes.map((change) => ({ ...change, key: changeKey(change) })),
    transitions: detailed.transitions,
    rollup: detailed.rollup,
    evidence: detailed.evidence,
    impacted,
    reach: [...reach.entries()].map(([caseId, definitions]) => ({ caseId, definitions })),
    unchanged: current.filter((report) => !covered.has(report.caseId) && !reach.has(report.caseId)).length
  };
}

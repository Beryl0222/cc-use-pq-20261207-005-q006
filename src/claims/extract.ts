import { Source } from '../text/source.js';
import { split } from '../text/segments.js';
import type { Segment } from '../text/segments.js';
import type { Lexicon, Term } from '../text/lexicon.js';
import type { Claim, DocumentKind, DocumentContext, Extraction, Issue } from './model.js';
import { carriesPart, modeAt, partBefore } from './scope.js';
import type { BoundPart } from './scope.js';
import { readMeasures } from './measures.js';
import { contextFields } from '../text/senses.js';
import type { UsageContext } from '../text/senses.js';

interface PositionedClaim {
  claim: Omit<Claim, 'id'>;
  start: number;
  end: number;
}

const alternative = /^(?:或|或者|还是|\/)$/;
const label = /(?:材质|材料|成分|处理|颜色|色泽|产地|来源|重量|尺寸|直径|厚度)[:为是]/;

function contextDetail(context: UsageContext, alias: string): string {
  const applied = (['region','period','channel'] as const)
    .filter((field) => context[field] !== undefined)
    .map((field) => field + '=' + context[field])
    .join('、');
  return '“' + alias + '”在当前语境（' + (applied || '无地区、时期或渠道') + '）中没有已登记的地方释义';
}

function lexicalCandidates(
  source: Source, segment: Segment, tokens: Term[], inherited: BoundPart, issues: Issue[]
): PositionedClaim[] {
  const result: PositionedClaim[] = [];
  for (const term of tokens) {
    if (term.kind === 'part') {
      continue;
    }
    const part = partBefore(source, segment, tokens, term.start, inherited, issues);
    const cue = modeAt(source, segment, term.start);
    const candidateCount = term.candidates.length || (term.unresolved?.length ?? 0);
    if (candidateCount > 1) {
      issues.push({
        rule: 'ambiguous-term', detail: '同一术语存在多个合法义项', span: source.span(term.start, term.end)
      });
    }
    if (term.fallback) {
      issues.push({
        rule: 'unresolved-sense',
        detail: contextDetail(source.context ?? {}, source.value.slice(term.start, term.end)),
        span: source.span(term.start, term.end)
      });
      continue;
    }
    if (term.senses?.some((use) => use.status === 'proposed')) {
      issues.push({
        rule: 'unconfirmed-sense',
        detail: '该词义尚未经词表管理者确认，不能作为确定结论',
        span: source.span(term.start, term.end)
      });
    }
    const claim: PositionedClaim = {
      start: term.start, end: term.end,
      claim: {
        part: part.code, feature: term.kind,
        mode: cue.mode === 'asserted' && term.candidates.length > 1 ? 'alternatives' : cue.mode,
        values: term.candidates,
        span: source.span(term.start, term.end), clause: source.span(segment.start, segment.end),
        scope: part.span, cue: cue.span,
        senses: term.senses, unresolved: term.unresolved, matched: term.matched,
        ...(term.candidates.length > 1 ? { ambiguous: true as const } : {})
      }
    };
    const previous = result.at(-1);
    if (previous && previous.claim.feature === term.kind && previous.claim.part === claim.claim.part &&
      alternative.test(source.value.slice(previous.end, term.start))) {
      if (['asserted','alternatives'].includes(previous.claim.mode) &&
        ['asserted','alternatives'].includes(claim.claim.mode)) {
        previous.claim.mode = 'alternatives';
        previous.claim.values = [...new Set([...previous.claim.values, ...term.candidates])].sort();
        previous.claim.span = source.span(previous.start, term.end);
        previous.claim.senses = [...(previous.claim.senses ?? []), ...(term.senses ?? [])];
        previous.claim.matched = [...new Set([...(previous.claim.matched ?? []), ...(term.matched ?? [])])];
        if (term.candidates.length > 1) {
          previous.claim.ambiguous = true;
        }
        previous.end = term.end;
        continue;
      }
      issues.push({
        rule: 'incompatible-alternatives', detail: '选择项使用了不同的陈述模式',
        span: source.span(previous.start, term.end)
      });
      previous.claim.mode = 'uncertain';
      claim.claim.mode = 'uncertain';
    }
    result.push(claim);
  }
  return result;
}

export function extract(
  kind: DocumentKind, input: string, lexicon: Lexicon, context: DocumentContext = { applied: [] }
): Extraction {
  const source = new Source(input);
  source.context = context;
  const { segments, unclosed } = split(source.value);
  const issues: Issue[] = unclosed.map((index) => ({
    rule: 'unclosed-quote', span: source.span(index, index + 1), detail: '段落中存在未闭合引用'
  }));
  const claims: Claim[] = [];
  let inherited: BoundPart = { code: 'item' };
  for (const segment of segments) {
    const tokens = lexicon.scan(source.value, segment.start, segment.end, context);
    const lexical = lexicalCandidates(source, segment, tokens, inherited, issues);
    const quantities: PositionedClaim[] = readMeasures(source, segment, issues).map((value) => {
      const part = partBefore(source, segment, tokens, value.start, inherited, issues);
      const cue = modeAt(source, segment, value.start);
      return {
        start: value.start, end: value.end,
        claim: {
          part: part.code, feature: value.feature, values: [], mode: cue.mode, unit: value.unit,
          range: value.range, span: source.span(value.start, value.end),
          clause: source.span(segment.start, segment.end), scope: part.span, cue: cue.span
        }
      };
    });
    const current = [...lexical, ...quantities].sort((a, b) => a.start - b.start || a.end - b.end);
    for (const entry of current) {
      claims.push({ id: 'c' + (claims.length + 1), ...entry.claim });
    }
    if (current.length === 0 && label.test(source.value.slice(segment.start, segment.end))) {
      issues.push({
        rule: 'unsupported-reading', detail: '带属性标签的文字没有已支持的读取结果',
        span: source.span(segment.start, segment.end)
      });
    }
    if (carriesPart(segment)) {
      const explicit = tokens.filter((term) =>
        term.kind === 'part' && term.candidates.length === 1 && !term.fallback).at(-1);
      if (explicit) {
        inherited = { code: explicit.code, span: source.span(explicit.start, explicit.end) };
      }
    } else {
      inherited = { code: 'item' };
    }
  }
  if (!claims.length && !issues.some((issue) => issue.rule === 'unresolved-sense')) {
    issues.push({ rule: 'empty-extraction', detail: '没有可比较的具体属性声明' });
  }
  const applied = contextFields(context).filter((field) =>
    claims.some((claim) => claim.matched?.includes(field)));
  return { kind, lexiconRevision: lexicon.revision, context: { ...context, applied }, claims, issues };
}

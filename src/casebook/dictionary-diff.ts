import type { DictionaryData } from '../io/schema.js';
import type { Lexicon, Term } from '../text/lexicon.js';
import type { SenseStatus, UsageContext } from '../text/senses.js';
import { contextFields, periodMatches } from '../text/senses.js';
import { Source } from '../text/source.js';
import type { BatchItem } from '../io/schema.js';

export type ChangeTarget = 'sense' | 'entry' | 'source';
export type ChangeAction = 'added' | 'removed' | 'updated';

export interface DictionaryChange {
  target: ChangeTarget;
  action: ChangeAction;
  id: string;
  alias?: string;
  code?: string;
  statusBefore?: SenseStatus;
  statusAfter?: SenseStatus;
  contextBefore?: UsageContext;
  contextAfter?: UsageContext;
}

export interface CandidateState {
  candidates: string[];
  senses: string[];
  /** The spelling is a registered alias but no registered sense applies here. */
  fallback: boolean;
  /** The spelling is not in the dictionary at all at this position. */
  known: boolean;
}

export interface RetrievalShift {
  caseId: string;
  side: 'listing' | 'certificate';
  text: string;
  before: CandidateState;
  after: CandidateState;
}

function contextOf(value: UsageContext): UsageContext {
  const result: UsageContext = {};
  for (const field of contextFields(value)) {
    result[field] = value[field];
  }
  return result;
}

function senseContext(sense: { region?: string; period?: string; channel?: string }): UsageContext {
  return contextOf(sense);
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function changeKey(change: DictionaryChange): string {
  return [change.target, change.action, change.id].join('/');
}

export function changesBetween(before: DictionaryData, after: DictionaryData): DictionaryChange[] {
  const changes: DictionaryChange[] = [];
  const oldSenses = new Map((before.senses ?? []).map((sense) => [sense.id, sense]));
  const newSenses = new Map((after.senses ?? []).map((sense) => [sense.id, sense]));
  for (const [id, sense] of newSenses) {
    const prior = oldSenses.get(id);
    if (!prior) {
      changes.push({
        target: 'sense', action: 'added', id, alias: sense.alias, code: sense.code,
        statusAfter: sense.status, contextAfter: senseContext(sense)
      });
      continue;
    }
    if (prior.status !== sense.status || prior.alias !== sense.alias || prior.code !== sense.code ||
      !same(senseContext(prior), senseContext(sense)) || !same(prior.evidence, sense.evidence)) {
      changes.push({
        target: 'sense', action: 'updated', id, alias: sense.alias, code: sense.code,
        statusBefore: prior.status, statusAfter: sense.status,
        contextBefore: senseContext(prior), contextAfter: senseContext(sense)
      });
    }
  }
  for (const [id, sense] of oldSenses) {
    if (!newSenses.has(id)) {
      changes.push({
        target: 'sense', action: 'removed', id, alias: sense.alias, code: sense.code,
        statusBefore: sense.status, contextBefore: senseContext(sense)
      });
    }
  }
  const oldEntries = new Map(before.entries.map((entry) => [entry.code, entry]));
  const newEntries = new Map(after.entries.map((entry) => [entry.code, entry]));
  for (const [code, entry] of newEntries) {
    const prior = oldEntries.get(code);
    if (!prior) {
      changes.push({ target: 'entry', action: 'added', id: code, code });
      for (const alias of new Set(entry.aliases)) {
        changes.push({ target: 'entry', action: 'added', id: code + '/' + alias, alias, code });
      }
      continue;
    }
    const added = [...new Set(entry.aliases)].filter((alias) => !prior.aliases.includes(alias));
    const removed = [...new Set(prior.aliases)].filter((alias) => !entry.aliases.includes(alias));
    for (const alias of added) {
      changes.push({ target: 'entry', action: 'added', id: code + '/' + alias, alias, code });
    }
    for (const alias of removed) {
      changes.push({ target: 'entry', action: 'removed', id: code + '/' + alias, alias, code });
    }
  }
  for (const [code, entry] of oldEntries) {
    if (!newEntries.has(code)) {
      changes.push({ target: 'entry', action: 'removed', id: code, code });
      for (const alias of new Set(entry.aliases)) {
        changes.push({ target: 'entry', action: 'removed', id: code + '/' + alias, alias, code });
      }
    }
  }
  const oldSources = new Map((before.sources ?? []).map((source) => [source.id, source]));
  const newSources = new Map((after.sources ?? []).map((source) => [source.id, source]));
  for (const [id, source] of newSources) {
    const prior = oldSources.get(id);
    if (!prior) {
      changes.push({ target: 'source', action: 'added', id, contextAfter: senseContext(source) });
    } else if (!same(senseContext(source), senseContext(prior))) {
      changes.push({ target: 'source', action: 'updated', id,
        contextBefore: senseContext(prior), contextAfter: senseContext(source) });
    }
  }
  for (const [id, source] of oldSources) {
    if (!newSources.has(id)) {
      changes.push({ target: 'source', action: 'removed', id, contextBefore: senseContext(source) });
    }
  }
  return changes;
}

/**
 * A change reaches a text when the text spells its alias or when a reading of
 * the text used its term code. A sense or source change only reaches texts
 * whose usage context it applied to before or applies to now, so editing one
 * channel's usage does not implicate another channel's old copy.
 */
export function changesReaching(
  changes: DictionaryChange[], occurrences: Array<{ text: string; values: string[] }>,
  context: UsageContext = {}, sourceId?: string
): DictionaryChange[] {
  return changes.filter((change) => {
    if (change.target === 'source' && sourceId !== undefined && change.id === sourceId) {
      return true;
    }
    const lexical = (change.alias !== undefined && occurrences.some((row) => row.text.includes(change.alias!))) ||
      (change.code !== undefined && occurrences.some((row) => row.values.includes(change.code!)));
    if (!lexical) {
      return false;
    }
    if (change.target === 'entry') {
      return true;
    }
    return contextApplies(change.contextBefore, context) || contextApplies(change.contextAfter, context);
  });
}

function contextApplies(required: UsageContext | undefined, actual: UsageContext): boolean {
  if (!required || Object.keys(required).length === 0) {
    return true;
  }
  return (['region','period','channel'] as const).every((field) => {
    if (required[field] === undefined) {
      return true;
    }
    return actual[field] !== undefined && (field === 'period'
      ? periodMatches(required[field], actual[field])
      : required[field] === actual[field]);
  });
}

export function state(term: Term | undefined): CandidateState {
  if (!term) {
    return { candidates: [], senses: [], fallback: false, known: false };
  }
  return {
    candidates: [...term.candidates],
    senses: (term.senses ?? []).map((use) => use.senseId + ':' + use.status),
    fallback: term.fallback === true,
    known: true
  };
}

export function termAt(
  lexicon: Lexicon, text: string, start: number, end: number, context: UsageContext
): Term | undefined {
  return lexicon.scan(text, start, end, context).find((term) => term.start === start && term.end === end);
}

function spans(lexicon: Lexicon, value: string, context: UsageContext): Array<{ start: number; end: number }> {
  return lexicon.scan(value, 0, value.length, context)
    .filter((term) => term.kind !== 'part')
    .map((term) => ({ start: term.start, end: term.end }));
}

/**
 * Compare what each lexicon retrieves at the same spellings of a text. Spans
 * are collected from both readings, so a word that stopped being readable
 * still shows the old spellings it used to cover. Sample origins never feed
 * this comparison; only the speaker's usage context does.
 */
export function retrievalShifts(
  item: BatchItem,
  before: Lexicon, after: Lexicon,
  contextBefore: (side: 'listing' | 'certificate') => UsageContext,
  contextAfter: (side: 'listing' | 'certificate') => UsageContext
): RetrievalShift[] {
  const shifts: RetrievalShift[] = [];
  for (const side of ['listing', 'certificate'] as const) {
    const raw = item[side];
    const source = new Source(raw);
    const previous = contextBefore(side);
    const latest = contextAfter(side);
    const positions = new Map<string, { start: number; end: number }>();
    for (const span of [...spans(before, source.value, previous), ...spans(after, source.value, latest)]) {
      positions.set(span.start + ':' + span.end, span);
    }
    for (const span of [...positions.values()].sort((a, b) => a.start - b.start)) {
      const prior = termAt(before, source.value, span.start, span.end, previous);
      const next = termAt(after, source.value, span.start, span.end, latest);
      if (same(state(prior), state(next))) {
        continue;
      }
      shifts.push({
        caseId: item.caseId, side, text: source.span(span.start, span.end).text,
        before: state(prior), after: state(next)
      });
    }
  }
  return shifts;
}

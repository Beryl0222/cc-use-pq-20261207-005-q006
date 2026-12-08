import { Lexicon } from './lexicon.js';
import type { Entry, Term } from './lexicon.js';
import { canonical, Source } from './source.js';
import type { Span } from './source.js';
import { split } from './segments.js';
import { mergedContext } from './senses.js';
import type { UsageContext } from './senses.js';
import type { BatchItem, DictionaryData } from '../io/schema.js';

function contexts(
  item: BatchItem, dictionary: DictionaryData, side: 'listing' | 'certificate' = 'listing'
): UsageContext {
  const base = item.region === undefined && item.period === undefined && item.channel === undefined
    ? mergedContext((dictionary.sources ?? []).find((entry) => entry.id === (item.sourceId ?? item.caseId)))
    : mergedContext({ region: item.region, period: item.period, channel: item.channel });
  return side === 'certificate' && item.certificateContext
    ? { ...base, ...mergedContext(item.certificateContext) }
    : base;
}

interface Usage {
  caseId: string;
  side: 'listing' | 'certificate';
  span: Span;
  candidates: string[];
}

interface AliasHealth {
  alias: string;
  codes: string[];
  usageCount: number;
  examples: Usage[];
  hiddenBy: string[];
}

interface LabelCoverage {
  label: string;
  recognized: number;
  unresolved: number;
  examples: Array<{ caseId: string; side: Usage['side']; span: Span }>;
}

const labelled = new RegExp(
  '(材质|成分|结构|产地|颜色|色泽|外观|处理)[:为是]+', 'g'
);

function aliasCatalogue(entries: Entry[]): Map<string, AliasHealth> {
  const map = new Map<string, AliasHealth>();
  for (const entry of entries) {
    const aliases = [...new Set(entry.aliases.map(canonical))];
    for (const alias of aliases) {
      const before = map.get(alias) ?? { alias, codes: [], usageCount: 0, examples: [], hiddenBy: [] };
      before.codes.push(entry.code);
      map.set(alias, before);
    }
  }
  const list = [...map.keys()];
  for (const [alias, data] of map) {
    data.hiddenBy = list.filter((long) => long !== alias && long.includes(alias)).sort()
      .slice(0, 20);
    data.codes.sort();
  }
  return map;
}

function uses(
  source: Source, terms: Term[], aliases: Map<string, AliasHealth>, caseId: string, side: Usage['side']
): void {
  for (const found of terms) {
    const alias = source.value.slice(found.start, found.end);
    const entry = aliases.get(alias);
    if (!entry) {
      continue;
    }
    entry.usageCount += 1;
    if (entry.examples.length < 3) {
      entry.examples.push({ caseId, side, span: source.span(found.start, found.end), candidates: found.candidates });
    }
  }
}

function labelRanges(text: string, start: number, end: number) {
  const markers = [...text.slice(start, end).matchAll(labelled)];
  return markers.map((marker, index) => ({
    label: marker[1],
    labelStart: start + marker.index!,
    start: start + marker.index! + marker[0].length,
    end: index + 1 < markers.length ? start + markers[index + 1].index! : end
  }));
}

function isLabelMatch(label: string, term: Term): boolean {
  switch (label) {
    case '材质':
    case '成分':
    case '结构':
      return term.kind === 'material';
    case '产地':
      return term.kind === 'origin';
    case '颜色':
    case '色泽':
    case '外观':
      return term.kind === 'appearance';
    default:
      return term.kind === 'treatment';
  }
}

export function vocabularyHealth(items: BatchItem[], dictionary: DictionaryData) {
  const lexicon = new Lexicon(dictionary.revision, dictionary.entries, dictionary.senses ?? []);
  const aliases = aliasCatalogue(dictionary.entries);
  const coverage = new Map<string, LabelCoverage>();
  const unresolvedSenses: Array<{ caseId: string; side: Usage['side']; span: Span; alias: string }> = [];
  for (const item of items) {
    for (const side of ['listing', 'certificate'] as const) {
      const context = contexts(item, dictionary, side);
      const source = new Source(item[side]);
      for (const segment of split(source.value).segments) {
        const terms = lexicon.scan(source.value, segment.start, segment.end, context);
        uses(source, terms, aliases, item.caseId, side);
        for (const term of terms) {
          if (term.fallback && unresolvedSenses.length < 50) {
            unresolvedSenses.push({
              caseId: item.caseId, side,
              span: source.span(term.start, term.end), alias: source.value.slice(term.start, term.end)
            });
          }
        }
        for (const field of labelRanges(source.value, segment.start, segment.end)) {
          const row = coverage.get(field.label) ?? {
            label: field.label, recognized: 0, unresolved: 0, examples: []
          };
          const found = terms.some((term) => field.start <= term.start && term.end <= field.end &&
            term.candidates.length === 1 && isLabelMatch(field.label, term));
          if (found) {
            row.recognized += 1;
          } else {
            row.unresolved += 1;
            if (row.examples.length < 5) {
              row.examples.push({ caseId: item.caseId, side, span: source.span(field.labelStart, field.end) });
            }
          }
          coverage.set(row.label, row);
        }
      }
    }
  }
  return {
    dictionaryRevision: lexicon.revision,
    examinedCases: items.length,
    labels: [...coverage.values()].sort((a, b) => b.unresolved - a.unresolved || a.label.localeCompare(b.label)),
    ambiguous: [...aliases.values()].filter((row) => row.codes.length > 1)
      .sort((a, b) => b.usageCount - a.usageCount || a.alias.localeCompare(b.alias)),
    shadowed: [...aliases.values()].filter((row) => row.hiddenBy.length && row.usageCount === 0)
      .map((row) => ({ alias: row.alias, codes: row.codes, hiddenBy: row.hiddenBy })),
    unresolvedSenses,
    unused: [...aliases.values()].filter((row) => row.usageCount === 0).length,
    senses: senseHealth(items, dictionary)
  };
}

function senseHealth(items: BatchItem[], dictionary: DictionaryData) {
  const senses = dictionary.senses ?? [];
  const lexicon = new Lexicon(dictionary.revision, dictionary.entries, senses);
  const usage = new Map<string, { usageCount: number; examples: Array<{ caseId: string; side: Usage['side']; span: Span }> }>();
  for (const sense of senses) {
    usage.set(sense.id, { usageCount: 0, examples: [] });
  }
  for (const item of items) {
    for (const side of ['listing', 'certificate'] as const) {
      const context = contexts(item, dictionary, side);
      const source = new Source(item[side]);
      for (const segment of split(source.value).segments) {
        for (const term of lexicon.scan(source.value, segment.start, segment.end, context)) {
          for (const use of term.senses ?? []) {
            const row = usage.get(use.senseId);
            if (!row) {
              continue;
            }
            row.usageCount += 1;
            if (row.examples.length < 3) {
              row.examples.push({ caseId: item.caseId, side,
                span: source.span(term.start, term.end) });
            }
          }
        }
      }
    }
  }
  return senses.map((sense) => ({
    id: sense.id, alias: sense.alias, code: sense.code, status: sense.status,
    region: sense.region, period: sense.period, channel: sense.channel,
    usageCount: usage.get(sense.id)?.usageCount ?? 0,
    evidence: sense.evidence.length,
    examples: usage.get(sense.id)?.examples ?? []
  })).sort((a, b) => b.usageCount - a.usageCount || a.id.localeCompare(b.id));
}

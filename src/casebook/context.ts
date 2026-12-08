import type { BatchItem, DictionaryData, SourceConfig } from '../io/schema.js';
import { mergedContext } from '../text/senses.js';
import type { UsageContext } from '../text/senses.js';

/**
 * Resolve the usage context that governs word meanings in a case. Precedence is
 * an explicit case reference to a dictionary source, then the case's own
 * fields, then a source configuration whose id equals the case id. Sample
 * origins describe physical goods, never the speaker's vocabulary, so they are
 * deliberately excluded here.
 */
export function caseSource(dictionary: DictionaryData, input: BatchItem): SourceConfig | undefined {
  const sources = dictionary.sources ?? [];
  if (input.sourceId !== undefined) {
    return sources.find((entry) => entry.id === input.sourceId);
  }
  const hasFields = input.region !== undefined || input.period !== undefined || input.channel !== undefined;
  return hasFields ? undefined : sources.find((entry) => entry.id === input.caseId);
}

export function mergeCaseContext(
  dictionary: DictionaryData, input: BatchItem, side: 'listing' | 'certificate' = 'listing'
): { context: UsageContext; sourceId?: string; samples: UsageContext[] } {
  const own: UsageContext = {};
  for (const field of ['region','period','channel'] as const) {
    if (input[field] !== undefined) {
      own[field] = input[field];
    }
  }
  const samples = (input.samples ?? []).map((sample) =>
    (sample.region === undefined ? {} : { region: sample.region }));
  const source = caseSource(dictionary, input);
  if (!source && input.sourceId !== undefined) {
    throw new Error('待核对件引用了词表中不存在的来源 ' + input.sourceId);
  }
  const fromSource: UsageContext | undefined = source
    ? { region: source.region, period: source.period, channel: source.channel } : undefined;
  const basis = mergedContext(own, fromSource);
  const context = side === 'certificate' && input.certificateContext
    ? { ...basis, ...mergedContext(input.certificateContext) }
    : basis;
  if (!Object.keys(context).length) {
    return { context, samples };
  }
  return {
    context,
    ...(source === undefined ? {} : { sourceId: source.id }),
    samples
  };
}

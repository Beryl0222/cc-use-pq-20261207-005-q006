import { createHash } from 'node:crypto';
import type { DictionaryData } from '../io/schema.js';

export function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, canonical(value)]));
  }
  return value;
}

export function fingerprintDictionary(dictionary: DictionaryData): string {
  const entries = dictionary.entries.map((entry) => ({
    ...entry, aliases: [...new Set(entry.aliases)].sort()
  })).sort((left, right) => left.code.localeCompare(right.code));
  const senses = (dictionary.senses ?? []).map((sense) => ({
    ...sense, evidence: [...sense.evidence]
  })).sort((left, right) => left.id.localeCompare(right.id));
  const sources = [...(dictionary.sources ?? [])].sort((left, right) => left.id.localeCompare(right.id));
  return digest(JSON.stringify(canonical({ revision: dictionary.revision, entries, senses, sources })));
}

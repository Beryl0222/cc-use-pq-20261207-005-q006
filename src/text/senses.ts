export type SenseStatus = 'confirmed' | 'proposed' | 'retracted';

export interface UsageContext {
  region?: string;
  period?: string;
  channel?: string;
}

export type ContextField = keyof UsageContext;

export interface SenseEvidence {
  note: string;
  caseId?: string;
  side?: 'listing' | 'certificate';
  start?: number;
  end?: number;
}

export interface SenseRecord {
  id: string;
  alias: string;
  code: string;
  region?: string;
  period?: string;
  channel?: string;
  status: SenseStatus;
  evidence: SenseEvidence[];
}

export interface SourceConfig extends UsageContext {
  id: string;
}

export interface SenseUse {
  senseId: string;
  code: string;
  status: SenseStatus;
  matched: ContextField[];
}

export interface SenseResolution {
  alias: string;
  rawCandidates: string[];
  candidates: string[];
  uses: SenseUse[];
  matchedBy: ContextField[];
  fallback: boolean;
}

const fieldNames: readonly ContextField[] = ['region', 'period', 'channel'];

const periodRange = /^\s*([0-9]{2,6})\s*(?:-|~|—|–|至|到)\s*([0-9]{2,6})\s*$/u;
const singleYear = /^\s*([0-9]{2,6})\s*$/u;

function numericRange(value: string): [number, number] | undefined {
  const pair = periodRange.exec(value);
  if (pair) {
    const low = Number(pair[1]);
    const high = Number(pair[2]);
    return low <= high ? [low, high] : [high, low];
  }
  const single = singleYear.exec(value);
  if (single) {
    const year = Number(single[1]);
    return [year, year];
  }
  return undefined;
}

/** A registered period may be a year, an inclusive range, or a named usage era. */
export function periodMatches(required: string | undefined, actual: string | undefined): boolean {
  if (required === undefined) {
    return true;
  }
  if (actual === undefined) {
    return false;
  }
  const left = required.trim();
  const right = actual.trim();
  if (left === right) {
    return true;
  }
  const wanted = numericRange(left);
  const given = numericRange(right);
  if (!wanted || !given) {
    return false;
  }
  return Math.max(wanted[0], given[0]) <= Math.min(wanted[1], given[1]);
}

function fieldMatches(field: ContextField, required: string, actual: string | undefined): boolean {
  return field === 'period' ? periodMatches(required, actual) : actual !== undefined && required === actual;
}

export function contextFields(context: UsageContext): ContextField[] {
  return fieldNames.filter((field) => context[field] !== undefined);
}

export function mergedContext(...contexts: Array<UsageContext | undefined>): UsageContext {
  const result: UsageContext = {};
  for (const context of contexts) {
    if (!context) {
      continue;
    }
    for (const field of fieldNames) {
      if (result[field] === undefined && context[field] !== undefined) {
        result[field] = context[field];
      }
    }
  }
  return result;
}

export function usableSense(sense: SenseRecord): boolean {
  return sense.status !== 'retracted';
}

/**
 * Select the most specific registered senses that apply to a spelling in a
 * document. A sense applies only when every dimension it registers is present
 * in the document and agrees; dimensions the sense leaves open are not
 * constrained. A channel-specific usage therefore never leaks into another
 * channel merely because both share a region.
 */
export function senseUses(
  alias: string, candidates: readonly string[], context: UsageContext, senses: readonly SenseRecord[]
): SenseResolution {
  const rawCandidates = [...candidates].sort();
  const registered = senses.filter((sense) => sense.alias === alias);
  if (registered.length === 0) {
    return { alias, rawCandidates, candidates: rawCandidates, uses: [], matchedBy: [], fallback: false };
  }
  const applicable = registered.filter(usableSense);
  const matches: Array<{ sense: SenseRecord; matched: ContextField[] }> = [];
  for (const sense of applicable) {
    const matched: ContextField[] = [];
    let usable = true;
    for (const field of fieldNames) {
      const required = sense[field];
      if (required === undefined) {
        continue;
      }
      if (context[field] === undefined || !fieldMatches(field, required, context[field])) {
        usable = false;
        break;
      }
      matched.push(field);
    }
    if (usable) {
      matches.push({ sense, matched });
    }
  }
  if (matches.length === 0) {
    return { alias, rawCandidates, candidates: [], uses: [], matchedBy: [], fallback: true };
  }
  const specificity = Math.max(...matches.map((row) => row.matched.length));
  const chosen = matches.filter((row) => row.matched.length === specificity);
  if (chosen.some((row) => row.sense.status === 'confirmed')) {
    const codes = [...new Set(chosen.filter((row) => row.sense.status === 'confirmed')
      .map((row) => row.sense.code))].sort();
    const uses = chosen.filter((row) => row.sense.status === 'confirmed').map((row) => ({
      senseId: row.sense.id, code: row.sense.code, status: row.sense.status, matched: row.matched
    }));
    return { alias, rawCandidates, candidates: codes, uses, matchedBy: uses[0].matched, fallback: false };
  }
  const codes = [...new Set(chosen.map((row) => row.sense.code))].sort();
  return {
    alias,
    rawCandidates,
    candidates: codes,
    uses: chosen.map((row) => ({
      senseId: row.sense.id, code: row.sense.code, status: row.sense.status,
      matched: row.matched
    })),
    matchedBy: chosen[0].matched,
    fallback: false
  };
}

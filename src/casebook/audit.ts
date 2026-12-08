import { Lexicon } from '../text/lexicon.js';
import type { Claim, Extraction } from '../claims/model.js';
import { extract } from '../claims/extract.js';
import { compare } from '../compare/evidence.js';
import type { Comparison, Relation } from '../compare/evidence.js';
import { outputFormat } from '../io/schema.js';
import type { BatchItem, DictionaryData } from '../io/schema.js';
import { digest, fingerprintDictionary } from './fingerprint.js';
import { mergeCaseContext } from './context.js';
import type { UsageContext } from '../text/senses.js';

export { digest, fingerprintDictionary };

export type Decision = 'consistent' | 'review' | 'mismatch';
export type FindingTotals = Record<Relation, number>;

export interface AuditReport {
  format: string;
  caseId: string;
  input: {
    listingVersion: string;
    certificateVersion: string;
    listingDigest: string;
    certificateDigest: string;
    dictionaryDigest: string;
    sourceId?: string;
    context: UsageContext;
    certificateContext?: UsageContext;
    samples: Array<UsageContext>;
  };
  listing: Extraction;
  certificate: Extraction;
  comparisons: Comparison[];
  totals: FindingTotals;
  decision: Decision;
}

export function totalsFor(comparisons: Comparison[]): FindingTotals {
  const totals: FindingTotals = { supported: 0, contradicted: 0, inconclusive: 0, unasserted: 0 };
  for (const { result } of comparisons) {
    totals[result] += 1;
  }
  return totals;
}

function decide(totals: FindingTotals, listing: Extraction, cert: Extraction): Decision {
  if (totals.contradicted) {
    return 'mismatch';
  }
  if (totals.inconclusive || totals.supported === 0 || listing.issues.length || cert.issues.length) {
    return 'review';
  }
  return 'consistent';
}

export class Auditor {
  private readonly lexicon: Lexicon;
  readonly dictionaryDigest: string;

  constructor(private readonly dictionary_: DictionaryData) {
    this.lexicon = new Lexicon(dictionary_.revision, dictionary_.entries, dictionary_.senses ?? []);
    this.dictionaryDigest = fingerprintDictionary(dictionary_);
  }

  audit(input: BatchItem): AuditReport {
    const resolved = mergeCaseContext(this.dictionary_, input);
    const listing = extract('listing', input.listing, this.lexicon,
      { ...resolved.context, applied: [] });
    // A certificate may carry its own wording, including text quoted from a
    // different market or era; its sense choice uses that context, never the
    // seller's, and quoted wording stays a quotation rather than an assertion.
    const certificateContext = mergeCaseContext(this.dictionary_, input, 'certificate');
    const certificate = extract('certificate', input.certificate, this.lexicon,
      { ...certificateContext.context, applied: [] });
    const comparisons = compare(listing, certificate, this.lexicon);
    const totals = totalsFor(comparisons);
    return {
      format: outputFormat,
      caseId: input.caseId,
      input: {
        listingVersion: input.listingVersion, certificateVersion: input.certificateVersion,
        listingDigest: digest(input.listing), certificateDigest: digest(input.certificate),
        dictionaryDigest: this.dictionaryDigest, context: resolved.context, samples: resolved.samples,
        ...(resolved.sourceId === undefined ? {} : { sourceId: resolved.sourceId }),
        ...(input.certificateContext === undefined ? {} : { certificateContext: certificateContext.context })
      },
      listing, certificate, comparisons, totals,
      decision: decide(totals, listing, certificate)
    };
  }
}

function validateSpans(source: string, items: Claim[]): void {
  for (const claim of items) {
    for (const span of [claim.span, claim.clause, claim.scope, claim.cue]) {
      if (span && (span.start < 0 || span.end > source.length || span.start >= span.end ||
        source.slice(span.start, span.end) !== span.text)) {
        throw new Error('原文位置与证据文本不相符：' + claim.id);
      }
    }
    if (claim.clause.start > claim.span.start || claim.clause.end < claim.span.end) {
      throw new Error('声明位置超出其所在分句');
    }
  }
}

export function verifyEvidence(report: AuditReport, input: BatchItem): void {
  if (report.caseId !== input.caseId || report.input.listingVersion !== input.listingVersion ||
    report.input.certificateVersion !== input.certificateVersion ||
    report.input.listingDigest !== digest(input.listing) || report.input.certificateDigest !== digest(input.certificate)) {
    throw new Error('校验时提供的文案与证书版本不同');
  }
  const explicit = ['region','period','channel'].filter((field) =>
    input[field as 'region' | 'period' | 'channel'] !== undefined);
  if (explicit.length && report.input.sourceId !== undefined) {
    throw new Error('来源语境与来源编号不能同时生效');
  }
  if (report.input.sourceId !== undefined && report.input.sourceId !== input.sourceId) {
    throw new Error('报告使用的来源与待核对件不一致');
  }
  const samples = (input.samples ?? []).map((sample) =>
    (sample.region === undefined ? {} : { region: sample.region }));
  if (!Array.isArray(report.input.samples) || JSON.stringify(report.input.samples) !== JSON.stringify(samples)) {
    throw new Error('样品产地语境与报告不一致');
  }
  const own: UsageContext = {};
  for (const field of ['region','period','channel'] as const) {
    if (input[field] !== undefined) {
      own[field] = input[field];
    }
  }
  const fromCase = report.input.sourceId === undefined;
  for (const field of ['region','period','channel'] as const) {
    if (fromCase && !explicit.includes(field) && report.input.context[field] !== undefined) {
      throw new Error('报告使用了待核对件未提供的来源语境');
    }
    if (own[field] !== undefined && report.input.context[field] !== own[field]) {
      throw new Error('来源语境与报告不一致');
    }
  }
  validateSpans(input.listing, report.listing.claims);
  validateSpans(input.certificate, report.certificate.claims);
  if (report.listing.claims.length !== report.comparisons.length) {
    throw new Error('每条商品声明都应有核对结果');
  }
  const right = new Map(report.certificate.claims.map((claim) => [claim.id, claim]));
  for (const [i, comparison] of report.comparisons.entries()) {
    const left = report.listing.claims[i];
    if (left.id !== comparison.claimId || left.part !== comparison.part || left.feature !== comparison.feature) {
      throw new Error('核对记录没有指向对应的声明');
    }
    for (const id of comparison.evidence) {
      const cert = right.get(id);
      if (!cert || cert.part !== left.part || cert.feature !== left.feature) {
        throw new Error('核对记录跨部件或属性使用了证据');
      }
    }
  }
}

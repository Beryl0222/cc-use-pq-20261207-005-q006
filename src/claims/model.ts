import type { Feature } from '../text/lexicon.js';
import type { Span } from '../text/source.js';
import type { ContextField, SenseUse, UsageContext } from '../text/senses.js';

export type Mode = 'asserted' | 'denied' | 'uncertain' | 'quoted' | 'alternatives';
export type DocumentKind = 'listing' | 'certificate';
export type Range = Readonly<{ min: number | null; max: number | null; minClosed: boolean; maxClosed: boolean }>;

export interface Claim {
  id: string;
  part: string | null;
  feature: Feature;
  mode: Mode;
  values: string[];
  range?: Range;
  unit?: 'mg' | 'um';
  span: Span;
  clause: Span;
  scope?: Span;
  cue?: Span;
  /** Registered local senses that actually produced this reading. */
  senses?: SenseUse[];
  /** True when one spelling itself left several legal readings open. */
  ambiguous?: true;
  /** Spellings matched in the dictionary that no registered sense could interpret here. */
  unresolved?: string[];
  /** Context dimensions the word-sense choice depended on. */
  matched?: ContextField[];
}

export interface Issue {
  rule: 'unclosed-quote' | 'ambiguous-term' | 'unsupported-reading' |
    'unbound-part' | 'invalid-quantity' | 'incompatible-alternatives' | 'empty-extraction' |
    'unresolved-sense' | 'unconfirmed-sense';
  span?: Span;
  detail: string;
}

export interface DocumentContext extends UsageContext {
  sourceId?: string;
  /** Context fields that an interpretation actually relied on; samples never appear here. */
  applied: ContextField[];
}

export interface Extraction {
  kind: DocumentKind;
  lexiconRevision: string;
  context?: DocumentContext;
  claims: Claim[];
  issues: Issue[];
}

export interface Quantity {
  feature: 'mass' | 'size';
  range: Range;
  unit: 'mg' | 'um';
  start: number;
  end: number;
}

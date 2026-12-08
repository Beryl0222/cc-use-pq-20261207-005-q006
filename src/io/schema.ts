import type { Entry } from '../text/lexicon.js';
import { kinds } from '../text/lexicon.js';
import type { SenseRecord, SenseStatus, SenseEvidence, UsageContext, SourceConfig } from '../text/senses.js';
export type { SourceConfig };

export interface BatchItem {
  caseId: string;
  listing: string;
  certificate: string;
  listingVersion: string;
  certificateVersion: string;
  sourceId?: string;
  region?: string;
  period?: string;
  channel?: string;
  /** Usage context of the certificate's own wording, including anything it quotes. */
  certificateContext?: UsageContext;
  samples?: Array<{ region?: string }>;
}
export interface DictionaryData {
  revision: string;
  entries: Entry[];
  senses?: SenseRecord[];
  sources?: Array<UsageContext & { id: string }>;
}

export const outputFormat = 'stone-audit-1';
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + '须为 JSON 对象');
  }
  return value as Record<string, unknown>;
}

export function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    throw new Error('未识别的字段 ' + unknown.join('、'));
  }
}

export function lineText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) || /[\uD800-\uDFFF]/u.test(value)) {
    throw new Error(label + '缺失、太长或含有不支持的字符');
  }
  return value;
}

export function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !namePattern.test(value)) {
    throw new Error(label + '须由字母数字开头，且仅使用字母、数字、点、连字符或下划线');
  }
  return value;
}

export function integer(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(label + '超出整数范围');
  }
  return value;
}

export function oneOf<const T extends readonly string[]>(value: unknown, values: T, label: string): T[number] {
  if (typeof value !== 'string' || !values.includes(value)) {
    throw new Error(label + '不在允许值内');
  }
  return value;
}

function contextValue(value: unknown, label: string): string {
  return lineText(value, label, 40);
}

export function usageContext(value: unknown, label: string, required = false): UsageContext {
  const raw = record(value, label);
  keys(raw, ['region','period','channel']);
  const result: UsageContext = {};
  for (const field of ['region','period','channel'] as const) {
    if (raw[field] === undefined) {
      if (required) {
        throw new Error(label + '缺少' + field);
      }
      continue;
    }
    result[field] = contextValue(raw[field], label + field);
  }
  return result;
}

function evidence(value: unknown, label: string): SenseEvidence {
  const raw = record(value, label);
  keys(raw, ['note','caseId','side','start','end']);
  const note = lineText(raw.note, label + '说明', 600);
  if (raw.caseId === undefined) {
    if (raw.side !== undefined || raw.start !== undefined || raw.end !== undefined) {
      throw new Error(label + '的原文位置缺少核对件编号');
    }
    return { note };
  }
  const caseId = identifier(raw.caseId, label + '核对件');
  const side = oneOf(raw.side, ['listing','certificate'] as const, label + '原文侧');
  const start = integer(raw.start, 0, 19_999, label + '起始位置');
  const end = integer(raw.end, start + 1, 20_000, label + '结束位置');
  return { note, caseId, side, start, end };
}

const senseStatuses = ['confirmed','proposed','retracted'] as const;

function sense(value: unknown): SenseRecord {
  const raw = record(value, '地方释义');
  keys(raw, ['id','alias','code','region','period','channel','status','evidence']);
  if (!Array.isArray(raw.evidence) || raw.evidence.length === 0 || raw.evidence.length > 20) {
    throw new Error('地方释义须附一至二十条释义证据');
  }
  const recordValue: SenseRecord = {
    id: identifier(raw.id, '释义编号'),
    alias: lineText(raw.alias, '释义别名', 60),
    code: identifier(raw.code, '释义术语'),
    status: oneOf(raw.status, senseStatuses, '释义状态'),
    evidence: raw.evidence.map((item) => evidence(item, '释义证据'))
  };
  const context = usageContext({ region: raw.region, period: raw.period, channel: raw.channel }, '释义语境');
  Object.assign(recordValue, context);
  return recordValue;
}

export function sourceConfig(value: unknown): SourceConfig {
  const raw = record(value, '来源配置');
  keys(raw, ['id','region','period','channel']);
  return { id: identifier(raw.id, '来源编号'),
    ...usageContext({ region: raw.region, period: raw.period, channel: raw.channel }, '来源语境') };
}

export function dictionary(value: unknown): DictionaryData {
  const raw = record(value, '词表');
  keys(raw, ['revision','entries','senses','sources']);
  const revision = identifier(raw.revision, '词表版本');
  if (!Array.isArray(raw.entries)) {
    throw new Error('词表条目须为数组');
  }
  const entries: Entry[] = raw.entries.map((value) => {
    const item = record(value, '术语');
    keys(item, ['kind','code','aliases','parent']);
    if (!Array.isArray(item.aliases)) {
      throw new Error('术语别名须为数组');
    }
    return {
      kind: oneOf(item.kind, kinds, '术语类别'),
      code: identifier(item.code, '术语编号'),
      aliases: item.aliases.map((alias) => lineText(alias, '别名', 60)),
      parent: item.parent === undefined ? undefined : identifier(item.parent, '上位术语')
    };
  });
  if (!entries.some((entry) => entry.kind === 'part' && entry.code === 'item')) {
    throw new Error('词表须含整件饰品 item');
  }
  const senses = raw.senses === undefined ? [] : (() => {
    if (!Array.isArray(raw.senses) || raw.senses.length > 2000) {
      throw new Error('地方释义须为不超过两千项的数组');
    }
    return raw.senses.map(sense);
  })();
  if (new Set(senses.map((item) => item.id)).size !== senses.length) {
    throw new Error('地方释义编号重复');
  }
  const sources = raw.sources === undefined ? [] : (() => {
    if (!Array.isArray(raw.sources) || raw.sources.length > 1000) {
      throw new Error('来源配置须为不超过一千项的数组');
    }
    return raw.sources.map(sourceConfig);
  })();
  if (new Set(sources.map((item) => item.id)).size !== sources.length) {
    throw new Error('来源编号重复');
  }
  return { revision, entries, ...(raw.senses === undefined ? {} : { senses }),
    ...(raw.sources === undefined ? {} : { sources }) };
}

export function batchItem(value: unknown): BatchItem {
  const raw = record(value, '待核对件');
  keys(raw, ['caseId','listing','certificate','listingVersion','certificateVersion',
    'sourceId','region','period','channel','certificateContext','samples']);
  const result: BatchItem = {
    caseId: identifier(raw.caseId, '核对件编号'),
    listing: lineText(raw.listing, '商品说明', 20_000),
    certificate: lineText(raw.certificate, '原鉴定结论', 20_000),
    listingVersion: identifier(raw.listingVersion, '商品说明版本'),
    certificateVersion: identifier(raw.certificateVersion, '鉴定结论版本')
  };
  if (raw.sourceId !== undefined) {
    result.sourceId = identifier(raw.sourceId, '来源编号');
  }
  const context = usageContext({ region: raw.region, period: raw.period, channel: raw.channel }, '来源语境');
  Object.assign(result, context);
  if (raw.samples !== undefined) {
    if (!Array.isArray(raw.samples) || raw.samples.length > 50) {
      throw new Error('样品产地须为不超过五十项的数组');
    }
    result.samples = raw.samples.map((item: unknown) => {
      const sample = record(item, '样品');
      keys(sample, ['region']);
      return sample.region === undefined
        ? {}
        : { region: contextValue(sample.region, '样品产地') };
    });
  }
  const fields = Object.keys(context).length;
  if (raw.sourceId !== undefined && fields) {
    throw new Error('待核对件不能同时指定来源编号与自己的来源语境');
  }
  if (raw.certificateContext !== undefined) {
    if (raw.sourceId !== undefined) {
      throw new Error('证书不能用来源编号代替它自己的语境');
    }
    result.certificateContext = usageContext(raw.certificateContext, '证书语境');
  }
  return result;
}

export type { SenseStatus };


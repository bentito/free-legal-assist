import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type * as OrtTypes from 'onnxruntime-node';
import {
  ConfidentialEntityCategory,
  Matter,
  MatterConfidentialEntity,
  MatterDocument,
} from '../../../shared/types';
import { MatterRosterEntity } from './PiiScrubberVault';
import { WordPieceTokenizer } from './WordPieceTokenizer';

export const PINNED_PII_MODEL_DIR_NAME = 'bert-small-pii-detection-int8';
export const PINNED_PII_MODEL_FILE = 'model_int8.onnx';
export const PINNED_PII_MODEL_SHA256 =
  '40e94266f077c088d3dda3e12fe7be8faa1cae862c3e3fe84b799439c509095a';
export const PINNED_PII_CONFIG_SHA256 =
  '0e4a9201c26b524b3b406dce8b2e1ccc178680775f9c579c351af1d9e3cc0ed7';
export const PINNED_PII_TOKENIZER_SHA256 =
  'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66';

interface LoadedOnnxBundle {
  ort: typeof OrtTypes;
  session: OrtTypes.InferenceSession;
  tokenizer: WordPieceTokenizer;
  id2label: Record<number, string>;
  modelDir: string;
}

interface RawSpan {
  label: string;
  start: number;
  end: number;
  score: number;
  text: string;
}

const US_STATES_AND_JURISDICTIONS = new Set([
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire',
  'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio',
  'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota',
  'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia',
  'wisconsin', 'wyoming', 'district of columbia', 'washington d.c.', 'd.c.', 'dc',
  'united states', 'united states of america', 'usa', 'u.s.', 'u.s.a.', 'federal',
  'puerto rico', 'guam',
]);

const GENERIC_LEGAL_WORD_BLOCKLIST = new Set([
  'good', 'bad', 'good-faith', 'faith', 'state', 'court', 'rule', 'rules', 'order',
  'notice', 'motion', 'count', 'brief', 'exhibit', 'exhibits', 'record', 'holding',
  'issue', 'law', 'act', 'code', 'section', 'article', 'title', 'defendant',
  'plaintiff', 'petitioner', 'respondent', 'appellant', 'appellee', 'counsel',
  'prosecutor', 'defense', 'amendment', 'clause', 'claim', 'hearing', 'trial',
  'verdict', 'appeal', 'bail', 'warrant', 'stop', 'search', 'seizure', 'agreement',
  'contract', 'complaint', 'affidavit', 'deposition', 'memorandum', 'statute',
  'constitution', 'probation', 'parole', 'sentence', 'relief', 'damages',
  'summary', 'judgment', 'dismissal', 'suppression', 'discovery', 'evidence',
  'testimony', 'officer', 'trooper', 'judge', 'sheriff', 'deputy', 'miranda',
  'terry', 'sprague', 'bauder', 'savva', 'oakes',
]);

const PUBLIC_LEGAL_ORG_PATTERN =
  /\b(?:supreme court|superior court|circuit court|district court|court of appeals|appellate court|court of chancery|probate court|family court|criminal division|civil division|bankruptcy court|federal court|courtlistener|bluebook|lexharness|public defender|state's attorney|attorney general|department of justice|u\.s\. attorney|united states attorney|legislature|congress|senate|house of representatives|fourth amendment|article 11|vermont constitution|u\.s\. constitution|good-faith|good faith|exclusionary rule|probable cause|reasonable suspicion|plain view|due process|equal protection)\b/i;

const SOVEREIGN_PARTY_PATTERN =
  /^(?:state of [a-z\s]+|commonwealth of [a-z\s]+|people of (?:the state of )?[a-z\s]+|united states(?: of america)?|u\.s\.)$/i;

const ALLOWED_LEGAL_URL_DOMAINS = [
  'courtlistener.com',
  'law.cornell.edu',
  'supremecourt.gov',
  'uscourts.gov',
  'ecfr.gov',
  'congress.gov',
];

const GENERIC_BATES_PREFIX_SET = new Set([
  'EX', 'DOC', 'STATE', 'DEF', 'PLF', 'AUTH', 'WP', 'BATES', 'REC',
  'TR', 'DEP', 'BWC', 'AFF', 'EXH', 'MOT', 'VT', 'US', 'FED',
]);

const IDENTIFYING_CALENDAR_DATE_PATTERN =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:,?\s+\d{4})?\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b/i;

const ABSTRACT_TIME_OR_DURATION_PATTERN =
  /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$|^\d+\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)$|^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|tonight|morning|afternoon|evening|night)$/i;

const MONETARY_OR_DIGIT_PATTERN = /(?:\$|USD|EUR|GBP|\d)/i;

export const LEGAL_CITATION_REGEXES: RegExp[] = [
  /\b\d{4}\s+VT\s+\d+(?:,\s*¶+\s*\d+)?\b/gi,
  /\b\d+\s+Vt\.\s+\d+(?:\s*\(\d{4}\))?\b/gi,
  /\b\d+\s+U\.S\.\s+\d+(?:\s*\(\d{4}\))?\b/gi,
  /\b\d+\s+A\.(?:2d|3d)\s+\d+(?:\s*\([^)]{2,25}\))?\b/gi,
  /\b\d+\s+F\.(?:2d|3d|4th)\s+\d+(?:\s*\([^)]{2,25}\))?\b/gi,
  /\b\d+\s+F\.\s*Supp\.(?:\s*(?:2d|3d))?\s+\d+(?:\s*\([^)]{2,25}\))?\b/gi,
  /\b\d+\s+S\.\s*Ct\.\s+\d+(?:\s*\(\d{4}\))?\b/gi,
  /\b\d+\s+L\.\s*Ed\.(?:\s*2d)?\s+\d+(?:\s*\(\d{4}\))?\b/gi,
  /\b\d+\s+(?:N\.E\.|N\.W\.|S\.E\.|S\.W\.|P\.|So\.)(?:\s*(?:2d|3d))?\s+\d+(?:\s*\([^)]{2,25}\))?\b/gi,
  /\b\d+\s+(?:Cal\.\s*Rptr\.|N\.Y\.S\.)(?:\s*(?:2d|3d))?\s+\d+(?:\s*\([^)]{2,25}\))?\b/gi,
  /\b\d+\s+V\.S\.A\.\s*§+\s*\d+[a-z]?(?:\([a-z0-9]+\))*\b/gi,
  /\b\d+\s+U\.S\.C\.?\s*§+\s*[0-9A-Za-z-]+(?:\([a-z0-9]+\))*\b/gi,
  /\b\d+\s+C\.F\.R\.?\s*§+\s*\d+(?:\.\d+)*(?:\([a-z0-9]+\))*\b/gi,
  /\bV\.R\.Cr\.P\.\s*\d+(?:\([a-z0-9]+\))*\b/gi,
  /\b(?:Fed\.\s*R\.\s*(?:Civ|Crim|App|Bankr)\.\s*P\.|Fed\.\s*R\.\s*Evid\.|F\.R\.C\.P\.|F\.R\.Cr\.P\.|F\.R\.E\.)\s*\d+(?:\([a-z0-9]+\))*\b/gi,
  /\bVt\.\s*Const\.\s*ch\.\s*I,\s*art\.\s*11\b/gi,
  /\bU\.S\.\s*Const\.\s*amend\.\s*[IVX]+\b/gi,
];

const KNOWN_PRECEDENT_CASE_PATTERN =
  /\b(?:State|People|Commonwealth|United States)\s+v\.\s+[A-Z][a-zA-Z.'-]+(?:\s+[A-Z][a-zA-Z.'-]+)?(?=\s*,\s*\d{1,4}\s+(?:VT|Vt\.|U\.S\.|A\.|F\.|S\.\s*Ct\.|N\.E\.|N\.W\.|S\.E\.|S\.W\.|P\.|So\.))|\b(?:State v\. (?:Sprague|Bauder|Savva|Oakes|Cunningham|Lussier|Caron|Melo)|Terry v\. Ohio|Miranda v\. Arizona|Abry Partners V, L\.P\. v\. F & W Acquisition LLC|Express Scripts, Inc\. v\. Bracket Holdings Corp\.)\b/g;

const GENERAL_CITED_CASE_PATTERN =
  /\b[A-Z][A-Za-z0-9.&',-]+(?:\s+[A-Z][A-Za-z0-9.&',-]+){0,4}\s+v\.\s+[A-Z][A-Za-z0-9.&',-]+(?:\s+[A-Z][A-Za-z0-9.&',-]+){0,4}(?=\s*,\s*\d{1,4}\s+(?:VT|Vt\.|U\.S\.|A\.|F\.|S\.\s*Ct\.|L\.\s*Ed\.|N\.E\.|N\.W\.|S\.E\.|S\.W\.|P\.|So\.|Cal\.\s*Rptr\.|N\.Y\.S\.))/g;

const TIMESTAMP_HMS_REGEX = /\b(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d\b/g;

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function softmax(logits: Float32Array, offset: number, size: number): { maxIdx: number; prob: number } {
  let maxVal = -Infinity;
  let maxIdx = 0;
  for (let i = 0; i < size; i++) {
    const v = logits[offset + i];
    if (v > maxVal) {
      maxVal = v;
      maxIdx = i;
    }
  }
  let sumExp = 0;
  for (let i = 0; i < size; i++) {
    sumExp += Math.exp(logits[offset + i] - maxVal);
  }
  return { maxIdx, prob: sumExp > 0 ? 1 / sumExp : 0 };
}

function isGenericBatesStamp(stamp: string): boolean {
  const inner = stamp.slice(1, -1); // strip [ ]
  const match = /^([A-Z0-9_-]+)-\d{3,6}$/.exec(inner);
  if (!match) return false;
  if (/^BATES_\d+$/.test(match[1])) return true;
  const parts = match[1].split(/[_-]+/).filter(Boolean);
  return parts.length > 0 && parts.every((p) => GENERIC_BATES_PREFIX_SET.has(p) || p.length === 2 && ['VT', 'TN', 'DE', 'NY', 'CA', 'US', 'TX', 'FL'].includes(p));
}

export function computeShieldedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const pushMatches = (regex: RegExp) => {
    const cloned = new RegExp(regex.source, regex.flags);
    let m: RegExpExecArray | null;
    while ((m = cloned.exec(text)) !== null) {
      ranges.push([m.index, m.index + m[0].length]);
      if (m[0].length === 0) cloned.lastIndex++;
    }
  };

  // 1. Preserve H:M:S timestamps verbatim (explicitly requested)
  pushMatches(TIMESTAMP_HMS_REGEX);

  // 2. Legal citations across federal, Vermont, and regional reporters
  for (const re of LEGAL_CITATION_REGEXES) {
    pushMatches(re);
  }

  // 3. Cited precedent case names (never client captions)
  pushMatches(KNOWN_PRECEDENT_CASE_PATTERN);
  pushMatches(GENERAL_CITED_CASE_PATTERN);

  // 4. Existing redaction placeholder tokens ([CLIENT_DEFENDANT_1], [DATE_REDACTED_1], etc.)
  pushMatches(/\[[A-Z][A-Z0-9_]+_\d+\]/g);

  // 5. Generic Bates stamps only (custom party prefixes like [THORNE-0014] are NOT shielded)
  const batesRe = /\[[A-Z0-9_-]+-\d{3,6}\]/g;
  let bm: RegExpExecArray | null;
  while ((bm = batesRe.exec(text)) !== null) {
    if (isGenericBatesStamp(bm[0])) {
      ranges.push([bm.index, bm.index + bm[0].length]);
    }
  }

  return ranges;
}

function overlapsAnyRange(start: number, end: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([rs, re]) => start < re && end > rs);
}

function expandToWordBounds(text: string, start: number, end: number): [number, number] {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  while (s > 0 && /[\p{L}\p{N}]/u.test(text[s - 1])) s--;
  while (e < text.length && /[\p{L}\p{N}]/u.test(text[e])) e++;
  // Trim trailing whitespace and punctuation (including sentence-ending periods)
  while (e > s && /[\s,;:'")\]?!.]/.test(text[e - 1])) e--;
  while (s < e && /[\s,;:'"(\[]/.test(text[s])) s++;
  return [s, e];
}

function isAllowedPublicUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`);
    const host = u.hostname.toLowerCase();
    if (ALLOWED_LEGAL_URL_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) {
      return true;
    }
    if (host.startsWith('legislature.') && host.endsWith('.gov')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class OnnxPiiClassifier {
  private static sharedBundles = new Map<string, Promise<LoadedOnnxBundle>>();
  private resolvedModelDir: string | null = null;
  private isLoadedFlag = false;

  constructor(private explicitModelDir?: string) {}

  public static resetForTesting(): void {
    OnnxPiiClassifier.sharedBundles.clear();
  }

  private resolveModelDir(): string {
    if (this.explicitModelDir) {
      if (!fs.existsSync(this.explicitModelDir)) {
        throw new Error(
          `Local ONNX PII engine unavailable: configured model directory not found at "${this.explicitModelDir}". Cloud dispatch is blocked to protect client confidentiality.`
        );
      }
      return this.explicitModelDir;
    }

    const candidates = [
      process.resourcesPath
        ? path.join(process.resourcesPath, 'models', PINNED_PII_MODEL_DIR_NAME)
        : undefined,
      process.resourcesPath
        ? path.join(process.resourcesPath, 'resources', 'models', PINNED_PII_MODEL_DIR_NAME)
        : undefined,
      path.join(process.cwd(), 'resources', 'models', PINNED_PII_MODEL_DIR_NAME),
      path.join(__dirname, '../../../../resources', 'models', PINNED_PII_MODEL_DIR_NAME),
      path.join(__dirname, '../../../resources', 'models', PINNED_PII_MODEL_DIR_NAME),
    ].filter(Boolean) as string[];

    const found = candidates.find(
      (dir) =>
        fs.existsSync(path.join(dir, PINNED_PII_MODEL_FILE)) &&
        fs.existsSync(path.join(dir, 'config.json')) &&
        fs.existsSync(path.join(dir, 'tokenizer.json'))
    );

    if (!found) {
      throw new Error(
        `Local ONNX PII engine unavailable: pinned model "${PINNED_PII_MODEL_DIR_NAME}" was not found. Run "npm run fetch:pii-model" or reinstall LexHarness. Cloud dispatch is blocked to protect client confidentiality.`
      );
    }
    return found;
  }

  private async ensureLoaded(): Promise<LoadedOnnxBundle> {
    const modelDir = this.resolveModelDir();
    this.resolvedModelDir = modelDir;

    let bundlePromise = OnnxPiiClassifier.sharedBundles.get(modelDir);
    if (!bundlePromise) {
      bundlePromise = (async () => {
        const modelPath = path.join(modelDir, PINNED_PII_MODEL_FILE);
        const configPath = path.join(modelDir, 'config.json');
        const tokenizerPath = path.join(modelDir, 'tokenizer.json');

        if (
          !fs.existsSync(modelPath) ||
          !fs.existsSync(configPath) ||
          !fs.existsSync(tokenizerPath)
        ) {
          throw new Error(
            `Local ONNX PII engine unavailable: missing required model files in "${modelDir}". Cloud dispatch is blocked to protect client confidentiality.`
          );
        }

        // Verify pinned SHA-256 checksums before loading weights
        const modelHash = sha256File(modelPath);
        if (modelHash !== PINNED_PII_MODEL_SHA256) {
          throw new Error(
            `Local ONNX PII engine unavailable: checksum verification failed for "${PINNED_PII_MODEL_FILE}". Cloud dispatch is blocked to protect client confidentiality.`
          );
        }
        const configHash = sha256File(configPath);
        if (configHash !== PINNED_PII_CONFIG_SHA256) {
          throw new Error(
            `Local ONNX PII engine unavailable: checksum verification failed for "config.json". Cloud dispatch is blocked to protect client confidentiality.`
          );
        }
        const tokenizerHash = sha256File(tokenizerPath);
        if (tokenizerHash !== PINNED_PII_TOKENIZER_SHA256) {
          throw new Error(
            `Local ONNX PII engine unavailable: checksum verification failed for "tokenizer.json". Cloud dispatch is blocked to protect client confidentiality.`
          );
        }

        let ort: typeof OrtTypes;
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          ort = require('onnxruntime-node') as typeof OrtTypes;
        } catch (err) {
          throw new Error(
            `Local ONNX PII engine unavailable: failed to load onnxruntime-node (${(err as Error).message}). Cloud dispatch is blocked to protect client confidentiality.`
          );
        }

        const configRaw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
          id2label?: Record<string, string>;
        };
        const id2label: Record<number, string> = {};
        for (const [k, v] of Object.entries(configRaw.id2label || {})) {
          id2label[Number(k)] = String(v);
        }

        const tokenizer = new WordPieceTokenizer(tokenizerPath);

        let session: OrtTypes.InferenceSession;
        try {
          session = await ort.InferenceSession.create(modelPath, {
            executionProviders: ['cpu'],
            graphOptimizationLevel: 'all',
          });
        } catch (err) {
          throw new Error(
            `Local ONNX PII engine unavailable: failed to initialize inference session (${(err as Error).message}). Cloud dispatch is blocked to protect client confidentiality.`
          );
        }

        return { ort, session, tokenizer, id2label, modelDir };
      })();

      // If initialization fails, evict cached rejection so retry after repair can succeed
      bundlePromise.catch(() => {
        OnnxPiiClassifier.sharedBundles.delete(modelDir);
      });
      OnnxPiiClassifier.sharedBundles.set(modelDir, bundlePromise);
    }

    const bundle = await bundlePromise;
    this.isLoadedFlag = true;
    return bundle;
  }

  private mapOnnxLabelToEntity(
    rawLabel: string,
    text: string
  ): { category: MatterRosterEntity['category']; tokenPrefix: string; minScore: number } | null {
    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();

    switch (rawLabel) {
      case 'PERSON':
        if (
          lower.length < 3 ||
          !/^\p{Lu}/u.test(trimmed) ||
          GENERIC_LEGAL_WORD_BLOCKLIST.has(lower) ||
          US_STATES_AND_JURISDICTIONS.has(lower)
        ) {
          return null;
        }
        return { category: 'WITNESS_NAME', tokenPrefix: 'PERSON_REDACTED', minScore: 0.68 };
      case 'TITLE':
        return null; // Handled cleanly by officer/judge title detector
      case 'ORGANIZATION':
        if (
          trimmed.length < 3 ||
          !/[A-Za-z]{2,}/.test(trimmed) ||
          GENERIC_LEGAL_WORD_BLOCKLIST.has(lower) ||
          PUBLIC_LEGAL_ORG_PATTERN.test(trimmed) ||
          SOVEREIGN_PARTY_PATTERN.test(trimmed) ||
          US_STATES_AND_JURISDICTIONS.has(lower)
        ) {
          return null;
        }
        return { category: 'ORGANIZATION', tokenPrefix: 'CONFIDENTIAL_ORG', minScore: 0.70 };
      case 'LOCATION':
      case 'COORDINATE':
        if (
          trimmed.length < 3 ||
          GENERIC_LEGAL_WORD_BLOCKLIST.has(lower) ||
          US_STATES_AND_JURISDICTIONS.has(lower) ||
          PUBLIC_LEGAL_ORG_PATTERN.test(trimmed) ||
          SOVEREIGN_PARTY_PATTERN.test(trimmed)
        ) {
          return null;
        }
        return { category: 'LOCATION', tokenPrefix: 'LOCATION_REDACTED', minScore: 0.68 };
      case 'DATE_TIME':
        if (
          ABSTRACT_TIME_OR_DURATION_PATTERN.test(trimmed) ||
          !IDENTIFYING_CALENDAR_DATE_PATTERN.test(trimmed)
        ) {
          return null;
        }
        return { category: 'DATE', tokenPrefix: 'DATE_REDACTED', minScore: 0.65 };
      case 'FINANCIAL':
        if (!MONETARY_OR_DIGIT_PATTERN.test(trimmed) || trimmed.length < 2) {
          return null;
        }
        return { category: 'FINANCIAL', tokenPrefix: 'AMOUNT_REDACTED', minScore: 0.65 };
      case 'US_SSN':
      case 'US_ITIN':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'SSN_REDACTED', minScore: 0.55 };
      case 'US_DRIVER_LICENSE':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'DL_NUMBER', minScore: 0.55 };
      case 'US_PASSPORT':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'PASSPORT_REDACTED', minScore: 0.55 };
      case 'US_LICENSE_PLATE':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'PLATE_REDACTED', minScore: 0.60 };
      case 'US_BANK_NUMBER':
      case 'CREDIT_CARD':
      case 'IBAN_CODE':
        return { category: 'FINANCIAL', tokenPrefix: 'ACCOUNT_REDACTED', minScore: 0.55 };
      case 'PHONE_NUMBER':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'PHONE_REDACTED', minScore: 0.55 };
      case 'EMAIL_ADDRESS':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'EMAIL_REDACTED', minScore: 0.55 };
      case 'IP_ADDRESS':
      case 'MAC_ADDRESS':
      case 'IMEI':
      case 'PASSWORD':
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'DEVICE_ID_REDACTED', minScore: 0.55 };
      case 'URL':
        if (isAllowedPublicUrl(trimmed)) return null;
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'URL_REDACTED', minScore: 0.65 };
      case 'AGE':
        if (!/\d/.test(trimmed)) return null;
        return { category: 'CONFIDENTIAL_TERM', tokenPrefix: 'AGE_REDACTED', minScore: 0.60 };
      default:
        return null;
    }
  }

  private async runOnnxSpans(bundle: LoadedOnnxBundle, text: string): Promise<RawSpan[]> {
    const chunks = bundle.tokenizer.encodeChunks(text, 512, 64);
    const spans: RawSpan[] = [];
    const inputNames = new Set(bundle.session.inputNames);

    for (const chunk of chunks) {
      const seqLen = chunk.inputIds.length;
      const feeds: Record<string, OrtTypes.Tensor> = {
        input_ids: new bundle.ort.Tensor(
          'int64',
          BigInt64Array.from(chunk.inputIds, (n) => BigInt(n)),
          [1, seqLen]
        ),
        attention_mask: new bundle.ort.Tensor(
          'int64',
          BigInt64Array.from(chunk.attentionMask, (n) => BigInt(n)),
          [1, seqLen]
        ),
      };
      if (inputNames.has('token_type_ids')) {
        feeds.token_type_ids = new bundle.ort.Tensor(
          'int64',
          BigInt64Array.from(chunk.tokenTypeIds, (n) => BigInt(n)),
          [1, seqLen]
        );
      }

      let outputMap: Record<string, OrtTypes.Tensor>;
      try {
        outputMap = await bundle.session.run(feeds);
      } catch (err) {
        throw new Error(
          `Local ONNX PII engine unavailable: inference failed (${(err as Error).message}). Cloud dispatch is blocked to protect client confidentiality.`
        );
      }

      const logitsTensor = outputMap[bundle.session.outputNames[0]];
      const logitsData = logitsTensor.data as Float32Array;
      const numLabels = logitsTensor.dims[2] ?? Object.keys(bundle.id2label).length;

      let active: { label: string; start: number; end: number; scoreSum: number; count: number } | null = null;

      const flushActive = () => {
        if (!active) return;
        const [ws, we] = expandToWordBounds(text, active.start, active.end);
        const spanText = text.slice(ws, we).trim();
        if (spanText.length >= 2) {
          spans.push({
            label: active.label,
            start: ws,
            end: we,
            score: active.scoreSum / active.count,
            text: spanText,
          });
        }
        active = null;
      };

      for (let i = 1; i < seqLen - 1; i++) {
        const [tokStart, tokEnd] = chunk.offsets[i];
        if (tokEnd <= tokStart) {
          flushActive();
          continue;
        }
        const { maxIdx, prob } = softmax(logitsData, i * numLabels, numLabels);
        const tag = bundle.id2label[maxIdx] || 'O';

        if (tag === 'O' || !tag.includes('-')) {
          flushActive();
          continue;
        }

        const dashIdx = tag.indexOf('-');
        const prefix = tag.slice(0, dashIdx);
        const entityType = tag.slice(dashIdx + 1);

        if (prefix === 'B') {
          flushActive();
          active = { label: entityType, start: tokStart, end: tokEnd, scoreSum: prob, count: 1 };
        } else if (prefix === 'I') {
          if (active && active.label === entityType && tokStart - active.end <= 2) {
            active.end = tokEnd;
            active.scoreSum += prob;
            active.count += 1;
          } else {
            flushActive();
            active = { label: entityType, start: tokStart, end: tokEnd, scoreSum: prob, count: 1 };
          }
        }
      }
      flushActive();
    }

    return spans;
  }

  /**
   * Fail-closed contextual PII extraction using the pinned built-in ONNX model
   * plus titled officer/judge extraction, while strictly shielding H:M:S timestamps,
   * multi-jurisdiction citations, precedent case names, and per-matter allowlisted terms.
   */
  public async extractContextualEntities(
    text: string,
    options?: { allowlist?: Set<string> }
  ): Promise<MatterRosterEntity[]> {
    // Always verify/load ONNX session fail-closed before processing any turn.
    const bundle = await this.ensureLoaded();
    if (!text || text.trim().length === 0) return [];

    const allowlist = options?.allowlist ?? new Set<string>();
    const shieldedRanges = computeShieldedRanges(text);
    const entities: MatterRosterEntity[] = [];

    const isAllowlisted = (val: string): boolean =>
      allowlist.has(val.trim().replace(/\.+$/, '').toLowerCase());

    // 1. High-precision Law Enforcement Officer extraction (preserves semantic LAW_ENFORCEMENT_WITNESS tags)
    const nonNameOfficerWords = new Set([
      'state', 'states', 'attorney', 'clerk', 'court', 'general', 'prosecutor',
      'counsel', 'secretary', 'director', 'commissioner', 'superintendent', 'office',
    ]);
    const officerRegex =
      /\b(?:Trooper|Officer|Deputy|Sheriff|Corporal|Sergeant|Detective|Lieutenant|Sgt\.|Ofc\.|Trp\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    const rawOfficers: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = officerRegex.exec(text)) !== null) {
      if (overlapsAnyRange(match.index, match.index + match[0].length, shieldedRanges)) continue;
      const fullTitle = match[0].trim();
      const nameParts = fullTitle.split(/\s+/).slice(1);
      if (nameParts.some((p) => nonNameOfficerWords.has(p.toLowerCase()))) continue;
      if (!isAllowlisted(fullTitle) && !rawOfficers.includes(fullTitle)) {
        rawOfficers.push(fullTitle);
      }
    }
    const sortedOfficers = [...rawOfficers].sort(
      (a, b) => b.split(/\s+/).length - a.split(/\s+/).length
    );
    for (const fullTitle of sortedOfficers) {
      const words = fullTitle.split(/\s+/);
      const lastName = words[words.length - 1];
      const alreadyCoveredByFullName = entities.some((e) => {
        if (e.category !== 'OFFICER_NAME') return false;
        const eWords = e.name.split(/\s+/);
        return (
          eWords.length >= 3 &&
          words.length === 2 &&
          eWords[eWords.length - 1].toLowerCase() === lastName.toLowerCase()
        );
      });
      if (!alreadyCoveredByFullName && !entities.some((e) => e.name === fullTitle)) {
        entities.push({
          name: fullTitle,
          category: 'OFFICER_NAME',
          tokenPrefix: 'LAW_ENFORCEMENT_WITNESS',
        });
      }
    }

    // 2. High-precision Judicial Officer extraction
    const judgeRegex =
      /\b(?:Judge|Honorable|Hon\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+|\s+[A-Z]\.?)*)\b/g;
    while ((match = judgeRegex.exec(text)) !== null) {
      if (overlapsAnyRange(match.index, match.index + match[0].length, shieldedRanges)) continue;
      const fullJudge = match[0].trim();
      if (!isAllowlisted(fullJudge) && !entities.some((e) => e.name === fullJudge)) {
        entities.push({
          name: fullJudge,
          category: 'JUDGE_NAME',
          tokenPrefix: 'JUDGE_NAME',
        });
      }
    }

    // 3. Real ONNX INT8 token-classification pass
    const onnxSpans = await this.runOnnxSpans(bundle, text);
    for (const span of onnxSpans) {
      if (overlapsAnyRange(span.start, span.end, shieldedRanges)) continue;
      if (isAllowlisted(span.text)) continue;

      // Never redact partial public court names (e.g. "Vermont Superior" right before " Court")
      const trailingCtx = text.slice(span.end, span.end + 20);
      if (
        (span.label === 'ORGANIZATION' || span.label === 'LOCATION') &&
        /^\s+(?:Court|Division|Tribunal|Circuit|Chancery)\b/i.test(trailingCtx)
      ) {
        continue;
      }

      const mapped = this.mapOnnxLabelToEntity(span.label, span.text);
      if (!mapped || span.score < mapped.minScore) continue;

      // Skip bare surname/fragment already covered by a titled officer or judge entry
      const coveredByTitled = entities.some(
        (e) =>
          (e.category === 'OFFICER_NAME' || e.category === 'JUDGE_NAME') &&
          e.name.toLowerCase().includes(span.text.toLowerCase())
      );
      if (coveredByTitled) continue;

      if (
        !entities.some(
          (e) => e.name.toLowerCase() === span.text.toLowerCase()
        )
      ) {
        entities.push({
          name: span.text,
          category: mapped.category,
          tokenPrefix: mapped.tokenPrefix,
        });
      }
    }

    return entities;
  }

  /**
   * Scans uploaded/synced case documents locally with the pinned ONNX model
   * to auto-populate a matter's Confidential Roster with unlisted people, private
   * organizations, and specific identifying locations.
   */
  public async scanDocumentsForRoster(
    matter: Matter,
    docs: MatterDocument[]
  ): Promise<MatterConfidentialEntity[]> {
    const allowlist = new Set<string>(
      (matter.confidentialEntities || [])
        .filter((e) => e.mode === 'allow')
        .map((e) => e.name.trim().replace(/\.+$/, '').toLowerCase())
    );

    const clientLower = (matter.clientName || '').trim().toLowerCase();
    const discovered: MatterConfidentialEntity[] = [];
    const seen = new Set<string>();

    const relevantDocs = docs.filter(
      (d) =>
        d.category !== 'STATUTE_AUTHORITY' &&
        d.extractionStatus !== 'scanned_no_text'
    );
    for (const doc of relevantDocs) {
      const sampleText = `${doc.title}\n${doc.summary}\n${doc.content}`.slice(0, 120000);
      if (!sampleText.trim()) continue;
      const ents = await this.extractContextualEntities(sampleText, { allowlist });
      for (const ent of ents) {
        const lower = ent.name.trim().toLowerCase();
        if (!lower || lower.length < 3 || seen.has(lower)) continue;
        if (clientLower && clientLower !== 'client' && (lower === clientLower || clientLower.includes(lower))) {
          continue;
        }
        // Only auto-populate stable roster categories (dates/amounts/structured regexes are handled live)
        if (
          ent.category === 'WITNESS_NAME' ||
          ent.category === 'OFFICER_NAME' ||
          ent.category === 'JUDGE_NAME' ||
          ent.category === 'ORGANIZATION' ||
          ent.category === 'LOCATION'
        ) {
          seen.add(lower);
          discovered.push({
            id: `scan-${crypto.createHash('sha1').update(`${ent.category}:${lower}`).digest('hex').slice(0, 10)}`,
            name: ent.name,
            category: ent.category as ConfidentialEntityCategory,
            mode: 'redact',
            source: 'document_scan',
          });
        }
      }
    }

    return discovered;
  }

  public isReady(): boolean {
    return this.isLoadedFlag;
  }

  public getResolvedModelDir(): string | null {
    return this.resolvedModelDir;
  }
}

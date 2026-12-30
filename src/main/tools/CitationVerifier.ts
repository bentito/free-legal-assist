import {
  CitationAuditEntry,
  CitationKind,
  MatterDocument,
  OpinionSegmentRole,
} from '../../shared/types';
import { LegalDatabase } from '../db/database';

export interface ExtractedCitation {
  id: string;
  rawCitation: string;
  normalizedCitation: string;
  parallelCitations: string[];
  citationKind: CitationKind;
  draftCaseName?: string;
  draftProposition: string;
  draftQuotes: string[];
  pinpoint?: string;
  startIndex: number;
  endIndex: number;
}

export interface OpinionSegment {
  role: OpinionSegmentRole;
  author?: string;
  text: string;
}

export interface CachedLookupEntry {
  status: number;
  clusters: CourtListenerClusterSummary[];
}

export interface CourtListenerSubOpinion {
  id?: number;
  type?: string;
  author_str?: string;
  per_curiam?: boolean;
  plain_text?: string;
  html_with_citations?: string;
  html_lawbox?: string;
  html_columbia?: string;
  html?: string;
}

export interface CourtListenerClusterSummary {
  id: number;
  case_name?: string;
  case_name_full?: string;
  court?: string;
  court_id?: string;
  date_filed?: string;
  absolute_url?: string;
  syllabus?: string;
  headnotes?: string;
  disposition?: string;
  citations?: Array<{ volume?: number; reporter?: string; page?: string }>;
  sub_opinions?: Array<string | CourtListenerSubOpinion>;
}

export interface CachedClusterOpinions {
  clusterId: number;
  caseName?: string;
  court?: string;
  year?: string;
  absoluteUrl?: string;
  syllabus?: string;
  disposition?: string;
  segments: OpinionSegment[];
  opinionBreakdownSummary: string;
  hasFullText: boolean;
}

export interface CitationVerificationContext {
  entryId: string;
  majorityExcerpt?: string;
  separateExcerpts: Array<{ role: OpinionSegmentRole; author?: string; text: string }>;
  syllabusOrDisposition?: string;
  localCorpusExcerpt?: string;
  hasFullOpinionText: boolean;
}

export interface CitationVerificationResult {
  entries: CitationAuditEntry[];
  contexts: Record<string, CitationVerificationContext>;
  dossier: string;
  summary: string;
  rawOutput: string;
  usedLiveCourtListener: boolean;
  rateLimited: boolean;
}

const COURTLISTENER_BASE_URL = 'https://www.courtlistener.com';
const MAX_LOOKUP_BATCH = 250;
const DEFAULT_MAX_OPINION_FETCHES = 12;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

function createFetchSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function buildLookupKeys(citation: string): string[] {
  const norm = normalizeSpaces(citation).toLowerCase();
  if (!norm) return [];
  const compact = norm.replace(/\.\s+(?=[0-9a-z])/g, '.');
  return compact !== norm ? [norm, compact] : [norm];
}

const CASE_NAME_STOPWORDS = new Set([
  'v',
  'vs',
  'state',
  'of',
  'the',
  'in',
  're',
  'united',
  'states',
  'commonwealth',
  'people',
  'city',
  'town',
  'county',
  'inc',
  'llc',
  'lp',
  'llp',
  'corp',
  'co',
  'ltd',
  'company',
  'dept',
  'department',
  'ex',
  'parte',
  'a',
  'an',
  'and',
  'for',
  'to',
  'on',
  'et',
  'al',
  'matter',
]);

const PROPOSITION_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'into',
  'under',
  'when',
  'where',
  'which',
  'while',
  'were',
  'been',
  'being',
  'have',
  'has',
  'had',
  'does',
  'did',
  'not',
  'but',
  'also',
  'than',
  'then',
  'they',
  'their',
  'there',
  'what',
  'such',
  'only',
  'must',
  'may',
  'can',
  'could',
  'would',
  'should',
  'shall',
  'will',
  'about',
  'above',
  'after',
  'before',
  'court',
  'held',
  'hold',
  'holding',
  'case',
  'state',
  'vermont',
]);

const CASE_REPORTER_PATTERN =
  /\b(\d{1,4})\s+(U\.S\.|S\.\s*Ct\.|L\.\s*Ed\.\s*2d|F\.\s*4th|F\.\s*3d|F\.\s*2d|F\.\s*Supp\.\s*3d|F\.\s*Supp\.\s*2d|F\.\s*Supp\.|A\.\s*3d|A\.\s*2d|N\.E\.\s*3d|N\.E\.\s*2d|N\.W\.\s*2d|P\.\s*3d|P\.\s*2d|S\.E\.\s*2d|S\.W\.\s*3d|S\.W\.\s*2d|So\.\s*3d|So\.\s*2d|Vt\.|Cal\.\s*App\.\s*5th|Cal\.\s*App\.\s*4th|Cal\.\s*5th|Cal\.\s*4th|Cal\.\s*3d|Cal\.\s*2d|Cal\.|N\.Y\.\s*3d|N\.Y\.\s*2d|N\.Y\.|Del\.)\s+(\d{1,5})\b/g;

const NEUTRAL_CASE_PATTERN =
  /\b((?:19|20)\d{2})\s+(VT|ME|NH|ND|SD|WY|MT|NM|OK|OH|IL|WI|LA|MS|UT|CO)\s+(\d{1,4})\b/g;

const STATUTE_PATTERNS: RegExp[] = [
  /\b\d+\s+V\.S\.A\.\s*§§?\s*\d+[A-Za-z0-9()–-]*/g,
  /\b\d+\s+U\.S\.C\.\s*§§?\s*\d+[A-Za-z0-9()–-]*/g,
  /\b(?:T\.C\.A\.|Tenn\.\s+Code\s+Ann\.)\s*§§?\s*[\d-]+[A-Za-z0-9()–-]*/g,
  /\b\d+\s+Del\.\s*C\.\s*§§?\s*\d+[A-Za-z0-9()–-]*/g,
  /\b\d+\s+[A-Z][A-Za-z.]+\s+(?:Code|Stat\.|Gen\.\s*Laws)\s*§§?\s*[\d.-]+[A-Za-z0-9()–-]*/g,
];

const RULE_PATTERNS: RegExp[] = [
  /\b(?:V\.R\.Cr\.P\.|V\.R\.C\.P\.|V\.R\.E\.|V\.R\.A\.P\.|Fed\.\s*R\.\s*(?:Civ|Crim|Evid|App)\.\s*P\.)\s+\d+[A-Za-z0-9()]*/g,
];

const CONSTITUTION_PATTERNS: RegExp[] = [
  /\bVt\.\s*Const\.\s*ch\.\s*[IVX]+,\s*art\.\s*\d+/gi,
  /\bU\.S\.\s*Const\.\s*(?:amend\.|art\.)\s*[IVX\d]+(?:,\s*§\s*\d+)?/gi,
];

function normalizeSpaces(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function normalizeForQuoteSearch(text: string): string {
  return (text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[^\w\s'-]/g, '')
    .trim()
    .toLowerCase();
}

function cleanMarkdownInline(text: string): string {
  return (text || '')
    .replace(/`+/g, '')
    .replace(/\*{1,3}/g, '')
    .replace(/_{1,2}/g, '')
    .trim();
}

function extractPinpoint(afterText: string): string | undefined {
  const m = afterText.match(
    /^\s*,?\s*(¶{1,2}\s*\d+(?:\s*[–-]\s*\d+)?|at\s+\d+(?:\s*[–-]\s*\d+)?|\d+(?:\s*[–-]\s*\d+)?(?=\s*(?:[,.;)\]]|$)))/i
  );
  if (!m) return undefined;
  const candidate = normalizeSpaces(m[1]);
  // Avoid mistaking a following year like "(1977)" or reporter volume like "175 Vt." as a pinpoint
  if (/^\d{4}$/.test(candidate)) return undefined;
  if (/^\d+$/.test(candidate) && /^\s*,?\s*\d+\s+[A-Z]/.test(afterText)) {
    return undefined;
  }
  return candidate;
}

function extractCaseNameBefore(text: string, startIndex: number): string | undefined {
  const prefix = text.slice(Math.max(0, startIndex - 140), startIndex);
  // Stop at the last hard boundary (newline, semicolon, bullet, sentence break outside abbreviations)
  const boundaryParts = prefix.split(/(?:\n|;|\|)/);
  let clause = boundaryParts[boundaryParts.length - 1] || '';
  clause = cleanMarkdownInline(clause);
  // Trim trailing comma/spaces
  clause = clause.replace(/[\s,]+$/, '');

  const vMatch = clause.match(
    /([A-Z][A-Za-z0-9'.&\- ]{1,65}\s+v\.\s+[A-Z][A-Za-z0-9'.&\- ]{1,65})$/
  );
  if (vMatch) {
    const cleaned = normalizeSpaces(
      vMatch[1].replace(/^(?:See|Cf\.|Under|In|Compare|E\.g\.|Contra|But\s+see)\s+/i, '')
    );
    if (cleaned.length >= 5) return cleaned;
  }

  const inReMatch = clause.match(/((?:In\s+re|Ex\s+parte)\s+[A-Z][A-Za-z0-9'.&\- ]{1,60})$/);
  if (inReMatch) {
    return normalizeSpaces(inReMatch[1]);
  }
  return undefined;
}

function extractPropositionWindowBounds(
  text: string,
  startIndex: number,
  endIndex: number
): { left: number; right: number; proposition: string } {
  // Expand to sentence boundaries around the citation, bounded to ~450 chars
  let left = startIndex;
  let sentenceBreaksLeft = 0;
  while (left > 0 && startIndex - left < 260) {
    const ch = text[left - 1];
    if (ch === '\n') break;
    if ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[left] || '')) {
      // Skip common legal abbreviations like v., U.S., Vt., §, ¶, No.
      const before = text.slice(Math.max(0, left - 8), left);
      if (!/(?:\bv|U\.S|Vt|Supp|App|Fed|Cal|Del|No|St|Art|Ch|Cr|Civ|Dr|Mr|Ms|Cf|Id|et|al)$/i.test(before)) {
        sentenceBreaksLeft++;
        if (sentenceBreaksLeft >= 1 && startIndex - left > 40) break;
      }
    }
    left--;
  }

  let right = endIndex;
  while (right < text.length && right - endIndex < 260) {
    const ch = text[right];
    if (ch === '\n') break;
    if ((ch === '.' || ch === '!' || ch === '?') && (!text[right + 1] || /\s/.test(text[right + 1]))) {
      const before = text.slice(Math.max(0, right - 6), right);
      if (!/(?:\bv|U\.S|Vt|Supp|App|Fed|Cal|Del|No|St|Art|Ch|Cr|Civ|Id|Cf|F|A|P|S|N)$/i.test(before)) {
        right++;
        break;
      }
    }
    right++;
  }

  const rawWindow = cleanMarkdownInline(text.slice(left, right));
  const compacted = normalizeSpaces(rawWindow);
  const proposition =
    compacted.length <= 460 ? compacted : `${compacted.slice(0, 457).trimEnd()}...`;
  return { left, right, proposition };
}

const NON_CASE_QUOTE_SPEAKER_RE =
  /(?:\b(?:trooper|officer|corporal|detective|sergeant|witness|deponent|plaintiff|defendant|affiant|victim|suspect|mr\.|ms\.|mrs\.|dr\.)\b[^.!?;]{0,65}\b(?:told|said|stated|testified|admitted|wrote|replied|asked|claimed|reported|conceded|swore)\b|\b(?:body[- ]worn camera|bwc|dashcam|affidavit|deposition|transcript|police report|email|letter|memorandum|contract|msa|agreement)\b[^.!?;]{0,65}\b(?:captures?|shows?|states?|reads?|records?|told|said|stated|testified)\b|\b(?:instruction|prompt|inquiry|question|request)\s*\(\s*$)/i;

const CASE_QUOTE_ATTRIBUTION_RE =
  /\b(?:held|holding|ruled|ruling|concluded|concluding|opinion|court|justice|judge|dissent(?:ing)?|concur(?:ring|rence)?|explained|explaining|observed|observing|noted|noting|stated\s+that)\b[^.!?;]{0,28}$/i;

function spanDistance(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  if (aEnd <= bStart) return bStart - aEnd;
  if (bEnd <= aStart) return aStart - bEnd;
  return 0;
}

function hasHardClauseBoundary(segment: string): boolean {
  if (!segment) return false;
  if (/[;\n]/.test(segment)) return true;
  // Detect sentence break like "[STATE-BWC-0009]. In his" or "rule. However," without tripping on legal abbreviations
  const re = /([A-Za-z0-9\]\)])([.!?])\s+(?=[A-Z\u201C"])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    if (m[2] !== '.') return true;
    const before = segment.slice(Math.max(0, m.index - 7), m.index + 1);
    if (!/(?:\bv|U\.S|Vt|Supp|App|Fed|Cal|Del|No|St|Art|Ch|Cr|Civ|Dr|Mr|Ms|Cf|Id|et|al|F|A|P|S|N|R|C|E)$/i.test(before)) {
      return true;
    }
  }
  return false;
}

function extractAttributedQuotesForCitation(
  text: string,
  citeStart: number,
  citeEnd: number,
  winLeft: number,
  winRight: number,
  otherCitationSpans: Array<{ startIndex: number; endIndex: number }>
): string[] {
  const quotes: string[] = [];
  const seen = new Set<string>();
  const slice = text.slice(winLeft, winRight);
  const regex = /(?:\u201C([^\u201D]{12,320})\u201D|"([^"]{12,320})")/g;
  let m: RegExpExecArray | null;

  while ((m = regex.exec(slice)) !== null) {
    const qStart = winLeft + m.index;
    const qEnd = qStart + m[0].length;
    const q = normalizeSpaces(m[1] || m[2] || '');
    const key = normalizeForQuoteSearch(q);
    if (q.length < 12 || seen.has(key)) continue;

    // 0. Skip quotes that enclose/contain the citation itself (e.g., quoted user instructions or block quotes)
    if (qStart <= citeStart && qEnd >= citeEnd) continue;

    // 1. Do not cross a semicolon, newline, or sentence break between the citation and the quote
    const betweenText =
      qStart >= citeEnd
        ? text.slice(citeEnd, qStart)
        : citeStart >= qEnd
          ? text.slice(qEnd, citeStart)
          : '';
    if (hasHardClauseBoundary(betweenText)) continue;

    // 2. Skip if another citation in the SAME sentence/clause sits between this citation and the quote, or is strictly closer
    const myDist = spanDistance(citeStart, citeEnd, qStart, qEnd);
    const closerOther = otherCitationSpans.some((other) => {
      if (other.endIndex < winLeft || other.startIndex > winRight) return false;
      const otherBetween =
        qStart >= other.endIndex
          ? text.slice(other.endIndex, qStart)
          : other.startIndex >= qEnd
            ? text.slice(qEnd, other.startIndex)
            : '';
      if (hasHardClauseBoundary(otherBetween)) return false;

      const otherDist = spanDistance(other.startIndex, other.endIndex, qStart, qEnd);
      if (otherDist < myDist) return true;
      if (qStart >= citeEnd && other.startIndex >= citeEnd && other.endIndex <= qStart) {
        return true;
      }
      if (citeStart >= qEnd && other.startIndex >= qEnd && other.endIndex <= citeStart) {
        return true;
      }
      return false;
    });
    if (closerOther) continue;

    // 3. Skip quotes explicitly attributed to a witness/officer/BWC/exhibit rather than the cited opinion
    const leadIn = cleanMarkdownInline(text.slice(Math.max(winLeft, qStart - 110), qStart));
    if (NON_CASE_QUOTE_SPEAKER_RE.test(leadIn) && !CASE_QUOTE_ATTRIBUTION_RE.test(leadIn)) {
      continue;
    }

    seen.add(key);
    quotes.push(q);
  }
  return quotes;
}

export function extractCitationsFromDraft(draftText: string): ExtractedCitation[] {
  const text = draftText || '';
  if (!text.trim()) return [];

  interface RawMatch {
    rawCitation: string;
    normalizedCitation: string;
    citationKind: CitationKind;
    startIndex: number;
    endIndex: number;
  }

  const candidates: RawMatch[] = [];

  const collect = (pattern: RegExp, kind: CitationKind) => {
    const re = new RegExp(pattern.source, pattern.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const raw = m[0];
      candidates.push({
        rawCitation: raw,
        normalizedCitation: normalizeSpaces(raw),
        citationKind: kind,
        startIndex: m.index,
        endIndex: m.index + raw.length,
      });
    }
  };

  collect(NEUTRAL_CASE_PATTERN, 'CASE');
  collect(CASE_REPORTER_PATTERN, 'CASE');
  for (const p of STATUTE_PATTERNS) collect(p, 'STATUTE');
  for (const p of RULE_PATTERNS) collect(p, 'RULE');
  for (const p of CONSTITUTION_PATTERNS) collect(p, 'CONSTITUTION');

  // Sort by startIndex asc, longer match first on ties
  candidates.sort((a, b) =>
    a.startIndex !== b.startIndex ? a.startIndex - b.startIndex : b.endIndex - a.endIndex
  );

  // Drop overlapping matches
  const nonOverlapping: RawMatch[] = [];
  for (const c of candidates) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (prev && c.startIndex < prev.endIndex) continue;
    nonOverlapping.push(c);
  }

  // First pass: group parallel citations into contiguous spans before attributing quotes
  const groupedSpans: Array<{
    rawCitation: string;
    normalizedCitation: string;
    parallelCitations: string[];
    citationKind: CitationKind;
    pinpoint?: string;
    startIndex: number;
    endIndex: number;
  }> = [];

  for (let i = 0; i < nonOverlapping.length; i++) {
    const match = nonOverlapping[i];
    const prevSpan = groupedSpans[groupedSpans.length - 1];

    // Check if this CASE match is a parallel reporter citation immediately following the previous CASE match
    if (match.citationKind === 'CASE' && prevSpan && prevSpan.citationKind === 'CASE') {
      const between = text.slice(prevSpan.endIndex, match.startIndex);
      if (/^[\s,]*(?:¶{1,2}\s*\d+(?:\s*[–-]\s*\d+)?[\s,]*)?(?:at\s+\d+(?:\s*[–-]\s*\d+)?[\s,]*)?$/.test(between)) {
        if (
          match.normalizedCitation.toLowerCase() !== prevSpan.normalizedCitation.toLowerCase() &&
          !prevSpan.parallelCitations.some(
            (p) => p.toLowerCase() === match.normalizedCitation.toLowerCase()
          )
        ) {
          prevSpan.parallelCitations.push(match.normalizedCitation);
        }
        prevSpan.endIndex = match.endIndex;
        if (!prevSpan.pinpoint) {
          prevSpan.pinpoint = extractPinpoint(text.slice(match.endIndex, match.endIndex + 28));
        }
        continue;
      }
    }

    groupedSpans.push({
      rawCitation: match.rawCitation,
      normalizedCitation: match.normalizedCitation,
      parallelCitations: [],
      citationKind: match.citationKind,
      pinpoint: extractPinpoint(text.slice(match.endIndex, match.endIndex + 28)),
      startIndex: match.startIndex,
      endIndex: match.endIndex,
    });
  }

  // Second pass: attribute propositions/quotes using full knowledge of sibling citation spans, then deduplicate
  const grouped: Array<{
    rawCitation: string;
    normalizedCitation: string;
    parallelCitations: string[];
    citationKind: CitationKind;
    draftCaseName?: string;
    draftProposition: string;
    draftQuotes: string[];
    pinpoint?: string;
    startIndex: number;
    endIndex: number;
  }> = [];

  const byKey = new Map<string, number>();

  for (let i = 0; i < groupedSpans.length; i++) {
    const span = groupedSpans[i];
    const otherSpans = groupedSpans.filter((_, idx) => idx !== i);
    const bounds = extractPropositionWindowBounds(text, span.startIndex, span.endIndex);
    const quotes = extractAttributedQuotesForCitation(
      text,
      span.startIndex,
      span.endIndex,
      bounds.left,
      bounds.right,
      otherSpans
    );
    const caseName =
      span.citationKind === 'CASE' ? extractCaseNameBefore(text, span.startIndex) : undefined;

    const allKeys = [span.normalizedCitation, ...span.parallelCitations].map((c) =>
      c.toLowerCase()
    );
    let existingIdx: number | undefined;
    for (const k of allKeys) {
      if (byKey.has(k)) {
        existingIdx = byKey.get(k);
        break;
      }
    }

    if (existingIdx !== undefined) {
      const existing = grouped[existingIdx];
      if (!existing.draftCaseName && caseName) existing.draftCaseName = caseName;
      if (!existing.pinpoint && span.pinpoint) existing.pinpoint = span.pinpoint;
      for (const p of span.parallelCitations) {
        if (
          p.toLowerCase() !== existing.normalizedCitation.toLowerCase() &&
          !existing.parallelCitations.some((ep) => ep.toLowerCase() === p.toLowerCase())
        ) {
          existing.parallelCitations.push(p);
        }
      }
      const hadQuotes = existing.draftQuotes.length > 0;
      for (const q of quotes) {
        if (!existing.draftQuotes.some((eq) => normalizeForQuoteSearch(eq) === normalizeForQuoteSearch(q))) {
          existing.draftQuotes.push(q);
        }
      }
      if (!hadQuotes && quotes.length > 0) {
        existing.draftProposition = bounds.proposition;
      }
      for (const k of allKeys) byKey.set(k, existingIdx);
      continue;
    }

    const entry = {
      rawCitation: span.rawCitation,
      normalizedCitation: span.normalizedCitation,
      parallelCitations: [...span.parallelCitations],
      citationKind: span.citationKind,
      draftCaseName: caseName,
      draftProposition: bounds.proposition,
      draftQuotes: quotes,
      pinpoint: span.pinpoint,
      startIndex: span.startIndex,
      endIndex: span.endIndex,
    };
    const nextIdx = grouped.length;
    for (const k of allKeys) byKey.set(k, nextIdx);
    grouped.push(entry);
  }

  return grouped.map((g, idx) => ({
    id: `cit-${idx + 1}`,
    ...g,
  }));
}

export function stripOpinionHtml(html: string): string {
  if (!html) return '';
  const withBreaks = html
    .replace(/<\/(?:p|div|h[1-6]|li|blockquote|tr)>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = withBreaks
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&sect;/gi, '§')
    .replace(/&para;/gi, '¶')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });

  return decoded
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function mapCourtListenerOpinionType(
  rawType?: string,
  perCuriam?: boolean
): OpinionSegmentRole {
  const t = (rawType || '').toLowerCase().replace(/[\s_-]+/g, '');
  if (!t) {
    return perCuriam ? 'MAJORITY_OR_LEAD' : 'COMBINED_UNSPLIT';
  }
  if (t.includes('concurrenceinpart') || t.includes('concurringinpart')) {
    return 'CONCURRENCE_IN_PART';
  }
  if (t.includes('dissent')) {
    return 'DISSENT';
  }
  if (t.includes('concur')) {
    return 'CONCURRENCE';
  }
  if (t.includes('plurality') || t.startsWith('025')) {
    return 'PLURALITY';
  }
  if (t.includes('lead') || t.startsWith('020') || t.includes('majority')) {
    return 'MAJORITY_OR_LEAD';
  }
  if (t.includes('combined') || t.startsWith('010')) {
    return 'COMBINED_UNSPLIT';
  }
  return perCuriam ? 'MAJORITY_OR_LEAD' : 'UNKNOWN';
}

const SEPARATE_OPINION_HEADER_RE =
  /^(?:¶\s*\d+\.?\s*)?(?:(?:(?:CHIEF\s+)?JUSTICE|JUDGE)\s+([A-Z][A-Za-z'-]+)(?:\s*,\s*[^.\n]{0,60}?)?|(?:([A-Z][A-Za-z'-]+),\s+(?:C\.?\s*J\.?|J\.?)))\s*,?\s+(concurring\s+in\s+part\s+and\s+dissenting\s+in\s+part|dissenting\s+in\s+part|dissenting|concurring)\b/i;

const GENERIC_OPINION_HEADER_RE =
  /^(CONCURRING\s+AND\s+DISSENTING\s+OPINION|DISSENTING\s+OPINION|CONCURRING\s+OPINION|OPINION\s+OF\s+([A-Z][A-Za-z'-]+),?\s+(?:C\.?\s*J\.?|J\.?),?\s+(DISSENTING|CONCURRING))\b/i;

function classifyHeaderPhrase(phrase: string): OpinionSegmentRole {
  const lower = phrase.toLowerCase();
  if (lower.includes('concurring') && lower.includes('dissenting')) {
    return 'CONCURRENCE_IN_PART';
  }
  if (lower.includes('dissent')) {
    return 'DISSENT';
  }
  return 'CONCURRENCE';
}

export function splitCombinedOpinion(plainText: string): OpinionSegment[] {
  const cleaned = (plainText || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  const paragraphs = cleaned
    .split(/\n{2,}|\n(?=(?:¶\s*\d+\.?\s*)?(?:(?:CHIEF\s+)?JUSTICE|JUDGE|[A-Z][A-Za-z'-]+,\s+(?:C\.?J\.?|J\.?)|DISSENTING\s+OPINION|CONCURRING\s+OPINION))/i)
    .map((p) => p.trim())
    .filter(Boolean);

  const segments: OpinionSegment[] = [];
  let currentRole: OpinionSegmentRole | null = null;
  let currentAuthor: string | undefined;
  let currentChunks: string[] = [];

  const flush = () => {
    if (currentChunks.length === 0) return;
    segments.push({
      role: currentRole ?? 'MAJORITY_OR_LEAD',
      ...(currentAuthor ? { author: currentAuthor } : {}),
      text: currentChunks.join('\n\n'),
    });
    currentChunks = [];
  };

  let foundBoundary = false;

  for (const para of paragraphs) {
    const firstLine = para.split('\n')[0].trim();
    const m1 = firstLine.match(SEPARATE_OPINION_HEADER_RE);
    const m2 = !m1 ? firstLine.match(GENERIC_OPINION_HEADER_RE) : null;

    if (m1) {
      foundBoundary = true;
      flush();
      currentRole = classifyHeaderPhrase(m1[3]);
      currentAuthor = (m1[1] || m1[2] || '').trim() || undefined;
      currentChunks.push(para);
      continue;
    }

    if (m2) {
      foundBoundary = true;
      flush();
      currentRole = classifyHeaderPhrase(m2[3] || m2[1]);
      currentAuthor = (m2[2] || '').trim() || undefined;
      currentChunks.push(para);
      continue;
    }

    currentChunks.push(para);
  }

  flush();

  if (!foundBoundary) {
    return [{ role: 'COMBINED_UNSPLIT', text: cleaned }];
  }

  return segments;
}

export function extractCaseNameTokens(name?: string): string[] {
  if (!name) return [];
  return cleanMarkdownInline(name)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !CASE_NAME_STOPWORDS.has(tok));
}

export function detectCaseNameMismatch(
  draftCaseName?: string,
  canonicalCaseName?: string
): boolean {
  if (!draftCaseName || !canonicalCaseName) return false;
  const draftTokens = extractCaseNameTokens(draftCaseName);
  const canonTokens = new Set(extractCaseNameTokens(canonicalCaseName));
  if (draftTokens.length === 0 || canonTokens.size === 0) return false;
  return !draftTokens.some((t) => canonTokens.has(t));
}

function buildOpinionBreakdownSummary(segments: OpinionSegment[]): string {
  if (segments.length === 0) return 'No opinion text retrieved';
  const roleLabel = (role: OpinionSegmentRole): string => {
    switch (role) {
      case 'MAJORITY_OR_LEAD':
        return 'Lead/Majority';
      case 'PLURALITY':
        return 'Plurality';
      case 'CONCURRENCE':
        return 'Concurrence';
      case 'CONCURRENCE_IN_PART':
        return 'Concurrence in part / Dissent in part';
      case 'DISSENT':
        return 'Dissent';
      case 'COMBINED_UNSPLIT':
        return 'Combined opinion (no separate opinion headers detected)';
      case 'LOCAL_CORPUS':
        return 'Local authority compendium';
      default:
        return 'Opinion';
    }
  };
  return segments
    .map((s) => (s.author ? `${roleLabel(s.role)} (${s.author})` : roleLabel(s.role)))
    .join(' + ');
}

function extractKeywords(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !PROPOSITION_STOPWORDS.has(w));
}

function selectBestPassage(
  text: string,
  proposition: string,
  quotes: string[],
  pinpoint: string | undefined,
  maxChars: number
): { excerpt: string; score: number } {
  const cleaned = (text || '').trim();
  if (!cleaned) return { excerpt: '', score: 0 };

  const paragraphs = cleaned
    .split(/\n{2,}|\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (paragraphs.length === 0) return { excerpt: '', score: 0 };

  const normQuotes = quotes.map(normalizeForQuoteSearch).filter(Boolean);
  const keywords = Array.from(new Set(extractKeywords(proposition)));
  const pinNumMatch = pinpoint?.match(/(\d+)/);
  const pinParaToken = pinNumMatch ? `¶ ${pinNumMatch[1]}` : null;

  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i];
    const normP = normalizeForQuoteSearch(p);
    let score = 0;
    for (const nq of normQuotes) {
      if (nq && normP.includes(nq)) score += 100;
    }
    if (pinParaToken && p.includes(pinParaToken)) {
      score += 20;
    }
    const lowerP = p.toLowerCase();
    for (const kw of keywords) {
      if (lowerP.includes(kw)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  let excerpt = paragraphs[bestIdx];
  if (excerpt.length < maxChars * 0.65 && bestIdx + 1 < paragraphs.length) {
    excerpt = `${excerpt}\n\n${paragraphs[bestIdx + 1]}`;
  }
  if (excerpt.length > maxChars) {
    excerpt = `${excerpt.slice(0, maxChars - 3).trimEnd()}...`;
  }
  return { excerpt, score: Math.max(0, bestScore) };
}

export function alignCitationToOpinions(
  extracted: ExtractedCitation,
  segments: OpinionSegment[],
  opts?: { syllabus?: string; disposition?: string; hasFullOpinionText?: boolean }
): {
  quoteMatchLocation: OpinionSegmentRole | 'NOT_FOUND_IN_OPINION' | 'NO_QUOTE';
  matchedOpinionRole: OpinionSegmentRole;
  matchedOpinionAuthor?: string;
  majorityExcerpt?: string;
  separateExcerpts: Array<{ role: OpinionSegmentRole; author?: string; text: string }>;
  syllabusOrDisposition?: string;
  supportingExcerpt?: string;
} {
  const hasFullOpinionText = opts?.hasFullOpinionText ?? segments.length > 0;
  const syllabusOrDisposition = [
    opts?.syllabus ? `Syllabus: ${normalizeSpaces(opts.syllabus).slice(0, 450)}` : '',
    opts?.disposition ? `Disposition: ${normalizeSpaces(opts.disposition).slice(0, 200)}` : '',
  ]
    .filter(Boolean)
    .join('\n') || undefined;

  const isSeparateRole = (r: OpinionSegmentRole) =>
    r === 'DISSENT' ||
    r === 'CONCURRENCE' ||
    r === 'CONCURRENCE_IN_PART' ||
    r === 'PLURALITY';

  const majoritySegments = segments.filter((s) => !isSeparateRole(s.role));
  const separateSegments = segments.filter((s) => isSeparateRole(s.role));

  // 1. Deterministic verbatim quote matching across every labeled segment
  let quoteMatchLocation: OpinionSegmentRole | 'NOT_FOUND_IN_OPINION' | 'NO_QUOTE' =
    extracted.draftQuotes.length === 0 ? 'NO_QUOTE' : 'NOT_FOUND_IN_OPINION';
  let quoteMatchedAuthor: string | undefined;

  if (extracted.draftQuotes.length > 0 && hasFullOpinionText) {
    const normalizedSegments = segments.map((s) => ({
      ...s,
      normText: normalizeForQuoteSearch(s.text),
    }));
    const normQuotes = extracted.draftQuotes
      .map(normalizeForQuoteSearch)
      .filter((q) => q.length >= 10);

    let matchedInMajority: OpinionSegment | null = null;
    let matchedInSeparate: OpinionSegment | null = null;

    for (const nq of normQuotes) {
      const majHit = normalizedSegments.find(
        (s) => !isSeparateRole(s.role) && s.normText.includes(nq)
      );
      if (majHit) {
        matchedInMajority = majHit;
        break;
      }
      const sepHit = normalizedSegments.find(
        (s) => isSeparateRole(s.role) && s.normText.includes(nq)
      );
      if (sepHit && !matchedInSeparate) {
        matchedInSeparate = sepHit;
      }
    }

    if (matchedInMajority) {
      quoteMatchLocation = matchedInMajority.role;
      quoteMatchedAuthor = matchedInMajority.author;
    } else if (matchedInSeparate) {
      quoteMatchLocation = matchedInSeparate.role;
      quoteMatchedAuthor = matchedInSeparate.author;
    } else {
      quoteMatchLocation = 'NOT_FOUND_IN_OPINION';
    }
  } else if (extracted.draftQuotes.length > 0 && !hasFullOpinionText) {
    quoteMatchLocation = 'UNKNOWN';
  }

  // 2. Select best passage from Majority/Lead (or combined/local)
  let bestMaj: { excerpt: string; score: number; role: OpinionSegmentRole; author?: string } | null =
    null;
  for (const seg of majoritySegments) {
    const picked = selectBestPassage(
      seg.text,
      extracted.draftProposition,
      extracted.draftQuotes,
      extracted.pinpoint,
      900
    );
    if (!bestMaj || picked.score > bestMaj.score) {
      bestMaj = { ...picked, role: seg.role, author: seg.author };
    }
  }

  // 3. Independently select best passage from each Concurrence/Dissent/Plurality segment
  const separateExcerpts: Array<{
    role: OpinionSegmentRole;
    author?: string;
    text: string;
    score: number;
  }> = [];
  for (const seg of separateSegments) {
    const picked = selectBestPassage(
      seg.text,
      extracted.draftProposition,
      extracted.draftQuotes,
      extracted.pinpoint,
      700
    );
    if (picked.excerpt) {
      separateExcerpts.push({
        role: seg.role,
        author: seg.author,
        text: picked.excerpt,
        score: picked.score,
      });
    }
  }
  separateExcerpts.sort((a, b) => b.score - a.score);

  let matchedOpinionRole: OpinionSegmentRole = bestMaj?.role ?? 'UNKNOWN';
  let matchedOpinionAuthor: string | undefined = bestMaj?.author;
  let supportingExcerpt: string | undefined = bestMaj?.excerpt || undefined;

  if (
    quoteMatchLocation === 'DISSENT' ||
    quoteMatchLocation === 'CONCURRENCE' ||
    quoteMatchLocation === 'CONCURRENCE_IN_PART' ||
    quoteMatchLocation === 'PLURALITY'
  ) {
    matchedOpinionRole = quoteMatchLocation;
    matchedOpinionAuthor = quoteMatchedAuthor;
    const hit = separateExcerpts.find((s) => s.role === quoteMatchLocation);
    if (hit) supportingExcerpt = hit.text;
  } else if (!bestMaj && separateExcerpts.length > 0) {
    matchedOpinionRole = separateExcerpts[0].role;
    matchedOpinionAuthor = separateExcerpts[0].author;
    supportingExcerpt = separateExcerpts[0].text;
  }

  return {
    quoteMatchLocation,
    matchedOpinionRole,
    matchedOpinionAuthor,
    majorityExcerpt: bestMaj?.excerpt || undefined,
    separateExcerpts: separateExcerpts.map(({ role, author, text }) => ({
      role,
      author,
      text,
    })),
    syllabusOrDisposition,
    supportingExcerpt,
  };
}

export function formatCitationDossierForCritic(
  entries: CitationAuditEntry[],
  contexts: Record<string, CitationVerificationContext>
): string {
  if (entries.length === 0) return '';
  const blocks: string[] = [];

  for (const entry of entries) {
    const ctx = contexts[entry.id];
    const lines: string[] = [
      `#### [${entry.id}] ${entry.normalizedCitation} (${entry.citationKind})`,
      `- Axis 1 (Authority Exists): ${entry.existenceStatus} — ${entry.existenceDetail}`,
    ];
    if (entry.canonicalCaseName) {
      lines.push(
        `- Canonical Case: ${entry.canonicalCaseName}${entry.court ? ` (${entry.court}` : ''}${entry.year ? `${entry.court ? ', ' : ' ('}${entry.year})` : entry.court ? ')' : ''}${entry.caseNameMismatch ? ' [WARNING: CASE NAME MISMATCH WITH DRAFT]' : ''}`
      );
    }
    if (entry.opinionBreakdownSummary) {
      lines.push(`- Opinion Structure: ${entry.opinionBreakdownSummary}`);
    }
    lines.push(`- Draft Proposition: ${entry.draftProposition}`);
    if (entry.draftQuotes && entry.draftQuotes.length > 0) {
      lines.push(`- Draft Verbatim Quote(s): ${entry.draftQuotes.map((q) => `"${q}"`).join(' | ')}`);
      lines.push(`- Deterministic Quote Match Location: ${entry.quoteMatchLocation || 'UNKNOWN'}`);
    }
    if (ctx?.syllabusOrDisposition) {
      lines.push(`- ${ctx.syllabusOrDisposition}`);
    }
    if (ctx?.localCorpusExcerpt) {
      lines.push(`- [LOCAL_CORPUS ${entry.localSourceBates || ''}]:\n${ctx.localCorpusExcerpt}`);
    }
    if (ctx?.majorityExcerpt) {
      lines.push(`- [MAJORITY/LEAD EXCERPT]:\n${ctx.majorityExcerpt}`);
    }
    for (const sep of ctx?.separateExcerpts || []) {
      const tag = `${sep.role}${sep.author ? ` — ${sep.author}` : ''}`;
      lines.push(`- [${tag}]:\n${sep.text}`);
    }
    blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n---\n\n');
}

function formatAbsoluteCourtListenerUrl(absUrl?: string, clusterId?: number): string | undefined {
  if (absUrl && absUrl.startsWith('http')) return absUrl;
  if (absUrl && absUrl.startsWith('/')) return `${COURTLISTENER_BASE_URL}${absUrl}`;
  if (clusterId) return `${COURTLISTENER_BASE_URL}/opinion/${clusterId}/`;
  return undefined;
}

function extractYearFromDate(dateStr?: string): string | undefined {
  const m = (dateStr || '').match(/\b((?:18|19|20)\d{2})\b/);
  return m ? m[1] : undefined;
}

function pickBestCluster(
  clusters: CourtListenerClusterSummary[],
  draftCaseName?: string,
  citationYear?: string
): CourtListenerClusterSummary | null {
  if (!clusters || clusters.length === 0) return null;
  if (clusters.length === 1) return clusters[0];

  const draftTokens = extractCaseNameTokens(draftCaseName);
  let best = clusters[0];
  let bestScore = -1;

  for (const cl of clusters) {
    let score = 0;
    const canonTokens = new Set(extractCaseNameTokens(cl.case_name || cl.case_name_full));
    for (const dt of draftTokens) {
      if (canonTokens.has(dt)) score += 3;
    }
    if (citationYear && extractYearFromDate(cl.date_filed) === citationYear) {
      score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      best = cl;
    }
  }
  return best;
}

export class CitationVerifier {
  private fetchImpl?: typeof fetch;
  private allowLiveInTest: boolean;
  private maxLiveOpinionFetches: number;
  private fetchTimeoutMs: number;

  constructor(
    private db: LegalDatabase,
    options?: {
      fetchImpl?: typeof fetch;
      allowLiveInTest?: boolean;
      maxLiveOpinionFetches?: number;
      fetchTimeoutMs?: number;
    }
  ) {
    this.fetchImpl = options?.fetchImpl;
    this.allowLiveInTest = Boolean(options?.allowLiveInTest);
    this.maxLiveOpinionFetches = options?.maxLiveOpinionFetches ?? DEFAULT_MAX_OPINION_FETCHES;
    this.fetchTimeoutMs = options?.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  }

  private getEffectiveFetch(): typeof fetch | null {
    if (this.fetchImpl) return this.fetchImpl;
    if (
      process.env.VITEST &&
      !this.allowLiveInTest &&
      process.env.TEST_LIVE_COURTLISTENER !== '1'
    ) {
      return null;
    }
    return typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
  }

  private verifyQuotesAgainstLocalCorpus(
    quotes: string[],
    docContent: string
  ): 'LOCAL_CORPUS' | 'NOT_FOUND_IN_OPINION' | 'NO_QUOTE' {
    if (!quotes || quotes.length === 0) return 'NO_QUOTE';
    const normDoc = normalizeForQuoteSearch(docContent);
    const normQuotes = quotes.map(normalizeForQuoteSearch).filter((q) => q.length >= 10);
    if (normQuotes.length === 0) return 'NO_QUOTE';
    const allFound = normQuotes.every((nq) => normDoc.includes(nq));
    return allFound ? 'LOCAL_CORPUS' : 'NOT_FOUND_IN_OPINION';
  }

  private findInLocalAuthorityCorpus(
    extracted: ExtractedCitation,
    authorityDocs: MatterDocument[]
  ): { doc: MatterDocument; excerpt: string } | null {
    // Match strictly on citation identifiers (normalized + parallel citations) — never on case name alone,
    // so a fabricated reporter paired with a real local case name cannot bypass NOT_FOUND.
    const needles = [
      extracted.normalizedCitation,
      ...extracted.parallelCitations,
    ]
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);

    for (const doc of authorityDocs) {
      const content = doc.content || '';
      const lower = content.toLowerCase();
      const matchedNeedle = needles.find((n) => lower.includes(n.toLowerCase()));
      if (!matchedNeedle) continue;

      const idx = lower.indexOf(matchedNeedle.toLowerCase());
      const start = Math.max(0, content.lastIndexOf('\n\n', idx));
      const nextBreak = content.indexOf('\n\n', idx + matchedNeedle.length);
      const end = nextBreak > -1 ? Math.min(content.length, nextBreak + 320) : Math.min(content.length, idx + 600);
      const excerpt = content.slice(start, end).trim().slice(0, 900);
      return { doc, excerpt };
    }
    return null;
  }

  private parseEmbeddedOrFetchedOpinions(
    cluster: CourtListenerClusterSummary,
    rawOpinions: CourtListenerSubOpinion[]
  ): CachedClusterOpinions {
    const segments: OpinionSegment[] = [];

    for (const op of rawOpinions) {
      const role = mapCourtListenerOpinionType(op.type, op.per_curiam);
      const rawText =
        (op.plain_text && op.plain_text.trim()) ||
        stripOpinionHtml(op.html_with_citations || op.html_lawbox || op.html_columbia || op.html || '');
      if (!rawText) continue;

      if (role === 'COMBINED_UNSPLIT' || role === 'UNKNOWN') {
        const split = splitCombinedOpinion(rawText);
        if (split.length > 0) {
          segments.push(...split);
        }
      } else {
        segments.push({
          role,
          ...(op.author_str ? { author: op.author_str.trim() } : {}),
          text: rawText,
        });
      }
    }

    return {
      clusterId: cluster.id,
      caseName: cluster.case_name || cluster.case_name_full,
      court: cluster.court || cluster.court_id,
      year: extractYearFromDate(cluster.date_filed),
      absoluteUrl: formatAbsoluteCourtListenerUrl(cluster.absolute_url, cluster.id),
      syllabus: cluster.syllabus,
      disposition: cluster.disposition,
      segments,
      opinionBreakdownSummary: buildOpinionBreakdownSummary(segments),
      hasFullText: segments.length > 0,
    };
  }

  private async fetchClusterOpinions(
    cluster: CourtListenerClusterSummary,
    fetchFn: typeof fetch,
    token: string,
    liveFetchCounter: { count: number; rateLimited: boolean }
  ): Promise<CachedClusterOpinions | null> {
    const cacheKey = `cluster:${cluster.id}`;
    const cached = this.db.getCitationCache<CachedClusterOpinions>(cacheKey);
    if (cached) return cached;

    // 1. Fast path: sub_opinions already embedded with text (saves API calls & supports compact payloads)
    const embeddedObjs = (cluster.sub_opinions || []).filter(
      (s): s is CourtListenerSubOpinion => typeof s === 'object' && s !== null
    );
    const hasEmbeddedText = embeddedObjs.some(
      (op) =>
        Boolean(op.plain_text?.trim()) ||
        Boolean(op.html_with_citations?.trim()) ||
        Boolean(op.html_lawbox?.trim()) ||
        Boolean(op.html_columbia?.trim()) ||
        Boolean(op.html?.trim())
    );
    if (hasEmbeddedText) {
      const parsed = this.parseEmbeddedOrFetchedOpinions(cluster, embeddedObjs);
      this.db.setCitationCache(cacheKey, parsed);
      return parsed;
    }

    if (liveFetchCounter.rateLimited || liveFetchCounter.count >= this.maxLiveOpinionFetches) {
      return null;
    }

    liveFetchCounter.count++;
    const headers = {
      Authorization: `Token ${token}`,
      Accept: 'application/json',
    };

    try {
      const opUrl = `${COURTLISTENER_BASE_URL}/api/rest/v4/opinions/?cluster=${encodeURIComponent(
        String(cluster.id)
      )}&fields=id,type,author_str,per_curiam,plain_text,html_with_citations,html_lawbox,html_columbia,html`;
      const opRes = await fetchFn(opUrl, {
        method: 'GET',
        headers,
        signal: createFetchSignal(this.fetchTimeoutMs),
      });
      if (opRes.status === 429) {
        liveFetchCounter.rateLimited = true;
        return null;
      }
      if (!opRes.ok) {
        return null;
      }
      const opData = (await opRes.json()) as
        | { results?: CourtListenerSubOpinion[] }
        | CourtListenerSubOpinion[];
      const rawOpinions = Array.isArray(opData) ? opData : opData.results || [];

      let enrichedCluster: CourtListenerClusterSummary = cluster;
      if (
        (!cluster.syllabus || !cluster.case_name || !cluster.absolute_url) &&
        !liveFetchCounter.rateLimited
      ) {
        try {
          const clUrl = `${COURTLISTENER_BASE_URL}/api/rest/v4/clusters/${encodeURIComponent(
            String(cluster.id)
          )}/?fields=id,case_name,date_filed,syllabus,headnotes,disposition,absolute_url`;
          const clRes = await fetchFn(clUrl, {
            method: 'GET',
            headers,
            signal: createFetchSignal(this.fetchTimeoutMs),
          });
          if (clRes.status === 429) {
            liveFetchCounter.rateLimited = true;
          } else if (clRes.ok) {
            const clJson = (await clRes.json()) as Partial<CourtListenerClusterSummary>;
            enrichedCluster = { ...cluster, ...clJson };
          }
        } catch {
          // Best-effort cluster metadata enrichment
        }
      }

      const parsed = this.parseEmbeddedOrFetchedOpinions(enrichedCluster, rawOpinions);
      if (parsed.hasFullText) {
        this.db.setCitationCache(cacheKey, parsed);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private buildLocalCorpusEntry(params: {
    ext: ExtractedCitation;
    localMatch: { doc: MatterDocument; excerpt: string };
    existenceDetail: string;
    nowIso: string;
  }): {
    entry: CitationAuditEntry;
    context: CitationVerificationContext;
  } {
    const { ext, localMatch, existenceDetail, nowIso } = params;
    const quoteMatchLocation = this.verifyQuotesAgainstLocalCorpus(
      ext.draftQuotes,
      localMatch.doc.content || ''
    );
    const isMisquoted = quoteMatchLocation === 'NOT_FOUND_IN_OPINION';
    const entry: CitationAuditEntry = {
      id: ext.id,
      rawCitation: ext.rawCitation,
      normalizedCitation: ext.normalizedCitation,
      parallelCitations: ext.parallelCitations.length > 0 ? ext.parallelCitations : undefined,
      citationKind: ext.citationKind,
      draftCaseName: ext.draftCaseName,
      draftProposition: ext.draftProposition,
      draftQuotes: ext.draftQuotes,
      pinpoint: ext.pinpoint,
      existenceStatus: 'VERIFIED_LOCAL_CORPUS',
      existenceDetail,
      localSourceBates: localMatch.doc.batesRange,
      hasFullOpinionText: true,
      holdingMatch: isMisquoted ? 'MISQUOTED' : 'UNVERIFIED',
      matchedOpinionRole: 'LOCAL_CORPUS',
      holdingRationale: isMisquoted
        ? 'Draft quote could not be matched verbatim in the local authority text.'
        : 'Matched in local STATUTE_AUTHORITY corpus; pending Citation Auditor review.',
      supportingExcerpt: localMatch.excerpt,
      quoteMatchLocation,
      opinionBreakdownSummary: `Local corpus (${localMatch.doc.batesRange})`,
      verifiedAt: nowIso,
    };
    const context: CitationVerificationContext = {
      entryId: ext.id,
      localCorpusExcerpt: localMatch.excerpt,
      separateExcerpts: [],
      hasFullOpinionText: true,
    };
    return { entry, context };
  }

  private async buildVerifiedClusterEntry(params: {
    ext: ExtractedCitation;
    bestCluster: CourtListenerClusterSummary;
    existenceDetailPrefix?: string;
    canCallCourtListener: boolean;
    token: string | null;
    fetchFn: typeof fetch | null;
    liveFetchCounter: { count: number; rateLimited: boolean };
    nowIso: string;
  }): Promise<{
    entry: CitationAuditEntry;
    context: CitationVerificationContext;
  }> {
    const {
      ext,
      bestCluster,
      existenceDetailPrefix,
      canCallCourtListener,
      token,
      fetchFn,
      liveFetchCounter,
      nowIso,
    } = params;

    const canonicalName = bestCluster.case_name || bestCluster.case_name_full;
    const caseNameMismatch = detectCaseNameMismatch(ext.draftCaseName, canonicalName);
    const court = bestCluster.court || bestCluster.court_id;
    const year = extractYearFromDate(bestCluster.date_filed);
    const courtListenerUrl = formatAbsoluteCourtListenerUrl(
      bestCluster.absolute_url,
      bestCluster.id
    );

    let opinionInfo: CachedClusterOpinions | null = null;
    if (canCallCourtListener && token && fetchFn) {
      opinionInfo = await this.fetchClusterOpinions(
        bestCluster,
        fetchFn,
        token,
        liveFetchCounter
      );
    }

    const baseDetail = caseNameMismatch
      ? `Citation resolves to "${canonicalName}", which does NOT match draft case name "${ext.draftCaseName}".`
      : existenceDetailPrefix ||
        `Verified on CourtListener (${canonicalName || ext.normalizedCitation}).`;

    if (opinionInfo && opinionInfo.hasFullText) {
      const aligned = alignCitationToOpinions(ext, opinionInfo.segments, {
        syllabus: opinionInfo.syllabus,
        disposition: opinionInfo.disposition,
        hasFullOpinionText: true,
      });

      const isSeparateQuoteHit =
        aligned.quoteMatchLocation === 'DISSENT' ||
        aligned.quoteMatchLocation === 'CONCURRENCE' ||
        aligned.quoteMatchLocation === 'CONCURRENCE_IN_PART' ||
        aligned.quoteMatchLocation === 'PLURALITY';

      return {
        entry: {
          id: ext.id,
          rawCitation: ext.rawCitation,
          normalizedCitation: ext.normalizedCitation,
          parallelCitations: ext.parallelCitations.length > 0 ? ext.parallelCitations : undefined,
          citationKind: 'CASE',
          draftCaseName: ext.draftCaseName,
          draftProposition: ext.draftProposition,
          draftQuotes: ext.draftQuotes,
          pinpoint: ext.pinpoint,
          existenceStatus: 'VERIFIED',
          existenceDetail: baseDetail,
          canonicalCaseName: opinionInfo.caseName || canonicalName,
          court: opinionInfo.court || court,
          year: opinionInfo.year || year,
          clusterId: bestCluster.id,
          courtListenerUrl: opinionInfo.absoluteUrl || courtListenerUrl,
          caseNameMismatch,
          hasFullOpinionText: true,
          holdingMatch: isSeparateQuoteHit
            ? 'DISSENT_OR_CONCURRENCE_ONLY'
            : aligned.quoteMatchLocation === 'NOT_FOUND_IN_OPINION'
              ? 'MISQUOTED'
              : 'UNVERIFIED',
          matchedOpinionRole: aligned.matchedOpinionRole,
          matchedOpinionAuthor: aligned.matchedOpinionAuthor,
          holdingRationale: isSeparateQuoteHit
            ? `Quoted language appears only in the ${aligned.quoteMatchLocation.toLowerCase().replace(/_/g, ' ')}${aligned.matchedOpinionAuthor ? ` (${aligned.matchedOpinionAuthor})` : ''}, not the majority holding.`
            : aligned.quoteMatchLocation === 'NOT_FOUND_IN_OPINION'
              ? 'Draft quote could not be matched verbatim in the retrieved opinion text.'
              : 'Opinion retrieved; pending Citation Auditor holding-alignment scoring.',
          supportingExcerpt: aligned.supportingExcerpt,
          quoteMatchLocation: aligned.quoteMatchLocation,
          opinionBreakdownSummary: opinionInfo.opinionBreakdownSummary,
          verifiedAt: nowIso,
        },
        context: {
          entryId: ext.id,
          majorityExcerpt: aligned.majorityExcerpt,
          separateExcerpts: aligned.separateExcerpts,
          syllabusOrDisposition: aligned.syllabusOrDisposition,
          hasFullOpinionText: true,
        },
      };
    }

    return {
      entry: {
        id: ext.id,
        rawCitation: ext.rawCitation,
        normalizedCitation: ext.normalizedCitation,
        parallelCitations: ext.parallelCitations.length > 0 ? ext.parallelCitations : undefined,
        citationKind: 'CASE',
        draftCaseName: ext.draftCaseName,
        draftProposition: ext.draftProposition,
        draftQuotes: ext.draftQuotes,
        pinpoint: ext.pinpoint,
        existenceStatus: 'VERIFIED',
        existenceDetail: baseDetail,
        canonicalCaseName: canonicalName,
        court,
        year,
        clusterId: bestCluster.id,
        courtListenerUrl,
        caseNameMismatch,
        hasFullOpinionText: false,
        holdingMatch: 'UNVERIFIED',
        matchedOpinionRole: 'UNKNOWN',
        holdingRationale: liveFetchCounter.rateLimited
          ? 'Case exists on CourtListener, but opinion text fetch was rate-limited (HTTP 429).'
          : 'Case exists on CourtListener, but full opinion text was unavailable for holding verification.',
        quoteMatchLocation: ext.draftQuotes.length > 0 ? 'UNKNOWN' : 'NO_QUOTE',
        verifiedAt: nowIso,
      },
      context: {
        entryId: ext.id,
        separateExcerpts: [],
        hasFullOpinionText: false,
      },
    };
  }

  async verifyDraftCitations(
    matterId: string,
    draftText: string,
    docsOverride?: MatterDocument[]
  ): Promise<CitationVerificationResult> {
    const extracted = extractCitationsFromDraft(draftText);
    const docs = docsOverride ?? this.db.listDocuments(matterId);
    const authorityDocs = docs.filter((d) => d.category === 'STATUTE_AUTHORITY');
    const nowIso = new Date().toISOString();

    if (extracted.length === 0) {
      return {
        entries: [],
        contexts: {},
        dossier: '',
        summary: 'No legal citations detected in draft.',
        rawOutput: 'No case citations, statutes, or court rules were extracted from the draft.',
        usedLiveCourtListener: false,
        rateLimited: false,
      };
    }

    const token = this.db.getCourtListenerToken();
    const fetchFn = token ? this.getEffectiveFetch() : null;
    const canCallCourtListener = Boolean(token && fetchFn);

    const caseCitations = extracted.filter((e) => e.citationKind === 'CASE');
    const lookupResults = new Map<string, CachedLookupEntry>();
    let usedLiveCourtListener = false;
    let rateLimited = false;
    let lookupErrorReason: string | null = null;

    if (canCallCourtListener && token && fetchFn && caseCitations.length > 0) {
      const uncached: string[] = [];
      const seenUncached = new Set<string>();
      for (const c of caseCitations) {
        const citeForms = [c.normalizedCitation, ...c.parallelCitations];
        for (const form of citeForms) {
          const keys = buildLookupKeys(form);
          let cachedHit: CachedLookupEntry | null = null;
          for (const k of keys) {
            const hit = this.db.getCitationCache<CachedLookupEntry>(`lookup:${k}`);
            if (hit) {
              cachedHit = hit;
              break;
            }
          }
          if (cachedHit) {
            for (const k of keys) lookupResults.set(k, cachedHit);
          } else if (keys[0] && !seenUncached.has(keys[0])) {
            seenUncached.add(keys[0]);
            uncached.push(form);
          }
        }
      }

      // PII-safe batch lookup: send ONLY extracted normalized citation strings (never draft prose)
      for (let i = 0; i < uncached.length; i += MAX_LOOKUP_BATCH) {
        const batch = uncached.slice(i, i + MAX_LOOKUP_BATCH);
        try {
          usedLiveCourtListener = true;
          const res = await fetchFn(
            `${COURTLISTENER_BASE_URL}/api/rest/v4/citation-lookup/`,
            {
              method: 'POST',
              headers: {
                Authorization: `Token ${token}`,
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
              },
              body: new URLSearchParams({ text: batch.join('\n') }).toString(),
              signal: createFetchSignal(this.fetchTimeoutMs),
            }
          );

          if (res.status === 429) {
            rateLimited = true;
            lookupErrorReason = 'CourtListener API rate limit exceeded (HTTP 429).';
            break;
          }
          if (res.status === 401 || res.status === 403) {
            lookupErrorReason = `CourtListener API authentication failed (HTTP ${res.status}).`;
            break;
          }
          if (!res.ok) {
            lookupErrorReason = `CourtListener API returned HTTP ${res.status}.`;
            break;
          }

          const payload = (await res.json()) as Array<{
            citation?: string;
            normalized_citations?: string[];
            status?: number;
            clusters?: CourtListenerClusterSummary[];
          }>;

          if (Array.isArray(payload)) {
            for (const item of payload) {
              const entry: CachedLookupEntry = {
                status: Number(item.status ?? 404),
                clusters: Array.isArray(item.clusters) ? item.clusters : [],
              };
              const keysToStore = new Set<string>();
              if (item.citation) {
                for (const k of buildLookupKeys(item.citation)) keysToStore.add(k);
              }
              for (const nc of item.normalized_citations || []) {
                for (const k of buildLookupKeys(nc)) keysToStore.add(k);
              }
              for (const k of keysToStore) {
                lookupResults.set(k, entry);
                if (entry.status === 200 || entry.status === 404) {
                  this.db.setCitationCache(`lookup:${k}`, entry);
                }
              }
            }
          }
        } catch (err) {
          lookupErrorReason = `CourtListener unreachable: ${(err as Error).message}`;
          break;
        }
      }
    }

    const entries: CitationAuditEntry[] = [];
    const contexts: Record<string, CitationVerificationContext> = {};
    const liveFetchCounter = { count: 0, rateLimited };

    for (const ext of extracted) {
      const localMatch = this.findInLocalAuthorityCorpus(ext, authorityDocs);

      if (ext.citationKind !== 'CASE') {
        if (localMatch) {
          const built = this.buildLocalCorpusEntry({
            ext,
            localMatch,
            existenceDetail: `Matched in local authority compendium (${localMatch.doc.batesRange}).`,
            nowIso,
          });
          entries.push(built.entry);
          contexts[ext.id] = built.context;
        } else {
          entries.push({
            id: ext.id,
            rawCitation: ext.rawCitation,
            normalizedCitation: ext.normalizedCitation,
            citationKind: ext.citationKind,
            draftProposition: ext.draftProposition,
            draftQuotes: ext.draftQuotes,
            pinpoint: ext.pinpoint,
            existenceStatus: 'OFFLINE_UNCHECKED',
            existenceDetail:
              'Not present in local STATUTE_AUTHORITY corpus; requires statutory/rule check.',
            hasFullOpinionText: false,
            holdingMatch: 'UNVERIFIED',
            matchedOpinionRole: 'UNKNOWN',
            holdingRationale: 'Authority text was not retrieved for automated holding verification.',
            quoteMatchLocation: ext.draftQuotes.length > 0 ? 'UNKNOWN' : 'NO_QUOTE',
            verifiedAt: nowIso,
          });
          contexts[ext.id] = {
            entryId: ext.id,
            separateExcerpts: [],
            hasFullOpinionText: false,
          };
        }
        continue;
      }

      // Case citation: check CourtListener result across primary + parallel citation forms (preferring 200 > 300 > 404)
      let lookupHit: CachedLookupEntry | undefined;
      for (const form of [ext.normalizedCitation, ...ext.parallelCitations]) {
        for (const k of buildLookupKeys(form)) {
          const candidate = lookupResults.get(k);
          if (!candidate) continue;
          if (!lookupHit) {
            lookupHit = candidate;
          } else if (candidate.status === 200 && lookupHit.status !== 200) {
            lookupHit = candidate;
          } else if (candidate.status === 300 && lookupHit.status !== 200 && lookupHit.status !== 300) {
            lookupHit = candidate;
          }
        }
      }
      const citationYear = ext.normalizedCitation.match(/\b((?:18|19|20)\d{2})\b/)?.[1];

      if (lookupHit && lookupHit.status === 200 && lookupHit.clusters.length > 0) {
        const bestCluster = pickBestCluster(lookupHit.clusters, ext.draftCaseName, citationYear)!;
        const built = await this.buildVerifiedClusterEntry({
          ext,
          bestCluster,
          canCallCourtListener,
          token,
          fetchFn,
          liveFetchCounter,
          nowIso,
        });
        if (liveFetchCounter.rateLimited) rateLimited = true;
        entries.push(built.entry);
        contexts[ext.id] = built.context;
        continue;
      }

      if (lookupHit && lookupHit.status === 300) {
        const bestCluster = pickBestCluster(lookupHit.clusters, ext.draftCaseName, citationYear);
        const exactDisambiguated = Boolean(
          bestCluster &&
            ext.draftCaseName &&
            !detectCaseNameMismatch(
              ext.draftCaseName,
              bestCluster.case_name || bestCluster.case_name_full
            )
        );

        if (exactDisambiguated && bestCluster) {
          const built = await this.buildVerifiedClusterEntry({
            ext,
            bestCluster,
            existenceDetailPrefix: `Disambiguated multiple CourtListener matches to ${bestCluster.case_name || bestCluster.case_name_full || ext.normalizedCitation}.`,
            canCallCourtListener,
            token,
            fetchFn,
            liveFetchCounter,
            nowIso,
          });
          if (liveFetchCounter.rateLimited) rateLimited = true;
          entries.push(built.entry);
          contexts[ext.id] = built.context;
        } else {
          entries.push({
            id: ext.id,
            rawCitation: ext.rawCitation,
            normalizedCitation: ext.normalizedCitation,
            parallelCitations: ext.parallelCitations.length > 0 ? ext.parallelCitations : undefined,
            citationKind: 'CASE',
            draftCaseName: ext.draftCaseName,
            draftProposition: ext.draftProposition,
            draftQuotes: ext.draftQuotes,
            pinpoint: ext.pinpoint,
            existenceStatus: 'AMBIGUOUS',
            existenceDetail: `Citation matched ${lookupHit.clusters.length} distinct CourtListener clusters; verify manually.`,
            canonicalCaseName: bestCluster?.case_name || bestCluster?.case_name_full,
            court: bestCluster?.court || bestCluster?.court_id,
            year: extractYearFromDate(bestCluster?.date_filed),
            clusterId: bestCluster?.id,
            courtListenerUrl: bestCluster
              ? formatAbsoluteCourtListenerUrl(bestCluster.absolute_url, bestCluster.id)
              : undefined,
            hasFullOpinionText: false,
            holdingMatch: 'UNVERIFIED',
            matchedOpinionRole: 'UNKNOWN',
            holdingRationale:
              'Multiple matching CourtListener opinions found; cannot automatically verify holding.',
            quoteMatchLocation: ext.draftQuotes.length > 0 ? 'UNKNOWN' : 'NO_QUOTE',
            verifiedAt: nowIso,
          });
          contexts[ext.id] = {
            entryId: ext.id,
            separateExcerpts: [],
            hasFullOpinionText: false,
          };
        }
        continue;
      }

      if (lookupHit && (lookupHit.status === 404 || lookupHit.status === 400)) {
        if (localMatch) {
          const built = this.buildLocalCorpusEntry({
            ext,
            localMatch,
            existenceDetail: `Not returned by CourtListener (HTTP ${lookupHit.status}), but matched local authority compendium (${localMatch.doc.batesRange}).`,
            nowIso,
          });
          entries.push(built.entry);
          contexts[ext.id] = built.context;
        } else {
          entries.push({
            id: ext.id,
            rawCitation: ext.rawCitation,
            normalizedCitation: ext.normalizedCitation,
            parallelCitations: ext.parallelCitations.length > 0 ? ext.parallelCitations : undefined,
            citationKind: 'CASE',
            draftCaseName: ext.draftCaseName,
            draftProposition: ext.draftProposition,
            draftQuotes: ext.draftQuotes,
            pinpoint: ext.pinpoint,
            existenceStatus: 'NOT_FOUND',
            existenceDetail: `CourtListener citation-lookup returned status ${lookupHit.status} (no matching opinion found) and citation is absent from local matter authorities.`,
            hasFullOpinionText: false,
            holdingMatch: 'UNVERIFIED',
            matchedOpinionRole: 'UNKNOWN',
            holdingRationale: 'Authority does not exist in CourtListener or local matter corpus.',
            quoteMatchLocation: ext.draftQuotes.length > 0 ? 'NOT_FOUND_IN_OPINION' : 'NO_QUOTE',
            verifiedAt: nowIso,
          });
          contexts[ext.id] = {
            entryId: ext.id,
            separateExcerpts: [],
            hasFullOpinionText: false,
          };
        }
        continue;
      }

      // Offline / no token / rate-limited / network error fallback
      if (localMatch) {
        const built = this.buildLocalCorpusEntry({
          ext,
          localMatch,
          existenceDetail: `Verified offline against local authority compendium (${localMatch.doc.batesRange}).`,
          nowIso,
        });
        entries.push(built.entry);
        contexts[ext.id] = built.context;
      } else {
        const offlineReason = lookupErrorReason
          ? `${lookupErrorReason} Not found in local STATUTE_AUTHORITY corpus.`
          : !token
            ? 'No CourtListener API token configured — unchecked online and absent from local STATUTE_AUTHORITY corpus.'
            : 'Offline — unchecked against CourtListener and absent from local STATUTE_AUTHORITY corpus.';
        entries.push({
          id: ext.id,
          rawCitation: ext.rawCitation,
          normalizedCitation: ext.normalizedCitation,
          parallelCitations: ext.parallelCitations.length > 0 ? ext.parallelCitations : undefined,
          citationKind: 'CASE',
          draftCaseName: ext.draftCaseName,
          draftProposition: ext.draftProposition,
          draftQuotes: ext.draftQuotes,
          pinpoint: ext.pinpoint,
          existenceStatus: 'OFFLINE_UNCHECKED',
          existenceDetail: offlineReason,
          hasFullOpinionText: false,
          holdingMatch: 'UNVERIFIED',
          matchedOpinionRole: 'UNKNOWN',
          holdingRationale: 'Authority could not be retrieved online or from local matter corpus.',
          quoteMatchLocation: ext.draftQuotes.length > 0 ? 'UNKNOWN' : 'NO_QUOTE',
          verifiedAt: nowIso,
        });
        contexts[ext.id] = {
          entryId: ext.id,
          separateExcerpts: [],
          hasFullOpinionText: false,
        };
      }
    }

    const counts = {
      total: entries.length,
      verifiedOnline: entries.filter((e) => e.existenceStatus === 'VERIFIED').length,
      verifiedLocal: entries.filter((e) => e.existenceStatus === 'VERIFIED_LOCAL_CORPUS').length,
      notFound: entries.filter((e) => e.existenceStatus === 'NOT_FOUND').length,
      ambiguous: entries.filter((e) => e.existenceStatus === 'AMBIGUOUS').length,
      offline: entries.filter((e) => e.existenceStatus === 'OFFLINE_UNCHECKED').length,
    };

    const summaryParts: string[] = [];
    if (counts.verifiedOnline > 0) summaryParts.push(`${counts.verifiedOnline} CourtListener`);
    if (counts.verifiedLocal > 0) summaryParts.push(`${counts.verifiedLocal} local corpus`);
    if (counts.notFound > 0) summaryParts.push(`${counts.notFound} not found`);
    if (counts.ambiguous > 0) summaryParts.push(`${counts.ambiguous} ambiguous`);
    if (counts.offline > 0) summaryParts.push(`${counts.offline} offline/unchecked`);

    const summary = `Audited ${counts.total} citation(s): ${summaryParts.join(', ')}.`;
    const rawLines = entries.map((e) => {
      const linkPart = e.courtListenerUrl ? ` | ${e.courtListenerUrl}` : '';
      const namePart = e.canonicalCaseName ? ` | ${e.canonicalCaseName}` : '';
      const mismatchPart = e.caseNameMismatch ? ' [CASE NAME MISMATCH]' : '';
      const holdingPart =
        e.holdingMatch !== 'UNVERIFIED' ? ` | Holding: ${e.holdingMatch}` : '';
      return `- [${e.id}] ${e.normalizedCitation} (${e.citationKind}) — ${e.existenceStatus}${namePart}${mismatchPart}${holdingPart}${linkPart}\n  ${e.existenceDetail}`;
    });

    return {
      entries,
      contexts,
      dossier: formatCitationDossierForCritic(entries, contexts),
      summary,
      rawOutput: `${summary}\n\n${rawLines.join('\n')}`,
      usedLiveCourtListener,
      rateLimited,
    };
  }

  async verifyText(matterId: string, text: string): Promise<CitationVerificationResult> {
    return this.verifyDraftCitations(matterId, text);
  }
}

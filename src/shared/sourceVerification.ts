import {
  DocumentPageAnchor,
  MatterDocument,
  ParsedDocumentPage,
  QuoteFidelityResult,
  QuoteMatchType,
} from './types';

// Common legal Bates stamp pattern: e.g., STATE-BWC-0009, DEF-DEP-0018, EX-0003, PROD-0001, PLT-0042, THORNE-0014
export const BATES_CODE_SOURCE = '[A-Z]{2,10}(?:-[A-Z0-9]{1,12})*-\\d{2,6}';

const BATES_CODE_REGEX = new RegExp(`\\b(${BATES_CODE_SOURCE})\\b`, 'i');

// Matches any bracketed record pinpoint containing a general Bates code OR explicit page/paragraph/timestamp/depo-line anchor
export const BRACKETED_RECORD_PINPOINT_SOURCE =
  `\\[(?:[^\\]\\n]{0,60}\\b${BATES_CODE_SOURCE}[^\\]\\n]{0,80}|[^\\]\\n]{2,80}(?:\\b(?:[Pp][Pp]?\\.?|[Pp][Aa][Gg][Ee])\\s*\\d+|¶¶?\\s*\\d+|\\b(?:[Pp][Aa][Rr][Aa]\\.?|[Pp][Aa][Rr][Aa][Gg][Rr][Aa][Pp][Hh])\\s*\\d+|\\b\\d{1,2}:\\d{2}:\\d{2}\\b|\\b\\d{1,4}:\\d{1,2}(?:[–-]\\d{1,2})?\\b)[^\\]\\n]{0,40})\\]`;

// Matches a bare (unbracketed) general Bates code with optional range/page/paragraph/timestamp suffix
export const BARE_BATES_WITH_PINPOINT_SOURCE =
  `${BATES_CODE_SOURCE}(?:[–-]${BATES_CODE_SOURCE}|[–-]\\d{2,6})?(?:,\\s*(?:[Pp][Pp]?\\.?\\s*\\d+(?:[–-]\\d+)?|¶¶?\\s*\\d+(?:[–-]\\d+)?|\\d{1,2}:\\d{2}:\\d{2}))?`;

export const LINE_HAS_RECORD_PINPOINT_REGEX = new RegExp(
  `\\b${BATES_CODE_SOURCE}\\b|${BRACKETED_RECORD_PINPOINT_SOURCE}`,
  'i'
);

const EXPLICIT_BATES_MARKER_REGEX =
  /\[BATES:\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)(?:\s*\|\s*(?:PAGE\s*(\d+)|([^|\]]+)))?(?:\s*\|\s*([^\]]+))?\]/i;

const EXPLICIT_PAGE_HEADER_REGEX =
  /^(?:---\s*)?(?:\[\s*)?(?:PAGE|P\.)\s*(\d+)(?:\s*of\s*\d+)?(?:\s*\])?(?:\s*---)?$/i;

/**
 * Splits a chronology citation field into individual clickable pinpoint segments.
 * Handles semicolon separators (`;`) as well as comparison separators (` vs. `, ` vs `, ` v. ` when contrasting exhibits).
 */
export function splitChronologyCitations(sourceCitation: string): string[] {
  if (!sourceCitation || !sourceCitation.trim()) return [];
  return sourceCitation
    .split(/\s*;\s*|\s+\bvs\.?\s+/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Derives an appropriate document-level Bates range from parsed page labels if present,
 * otherwise picks the next unused `EX-XXXX` label based on existing matter documents.
 */
export function computeAutoBatesRange(
  existingDocs: Pick<MatterDocument, 'batesRange'>[],
  parsedPages?: Array<{ batesLabel?: string }>
): string {
  const embeddedLabels = (parsedPages || [])
    .map((p) => p.batesLabel?.trim().toUpperCase())
    .filter((l): l is string => Boolean(l));
  if (embeddedLabels.length > 0) {
    const first = embeddedLabels[0];
    const last = embeddedLabels[embeddedLabels.length - 1];
    if (first === last) return first;
    const firstParsed = parseBatesRange(first);
    const lastParsed = parseBatesRange(last);
    if (
      firstParsed &&
      lastParsed &&
      firstParsed.prefix === lastParsed.prefix &&
      lastParsed.startNum >= firstParsed.startNum
    ) {
      return `${first} to ${last}`;
    }
    return first;
  }

  let maxExNum = 0;
  for (const doc of existingDocs) {
    const m = /\bEX-(\d{2,6})\b/gi;
    let hit: RegExpExecArray | null;
    while ((hit = m.exec(doc.batesRange || '')) !== null) {
      const n = parseInt(hit[1], 10);
      if (Number.isFinite(n) && n > maxExNum) maxExNum = n;
    }
  }
  const nextNum = Math.max(maxExNum + 1, existingDocs.length + 1);
  return `EX-${String(nextNum).padStart(4, '0')}`;
}

export interface ParsedBatesRange {
  prefix: string;
  startNum: number;
  endNum: number;
  padWidth: number;
}

/**
 * Parses a Bates range string such as:
 * - "STATE-BWC-0001 to STATE-BWC-0014"
 * - "DEF-DEP-0001-DEF-DEP-0032"
 * - "EX-0003"
 */
export function parseBatesRange(batesRange?: string): ParsedBatesRange | null {
  const raw = (batesRange || '').trim();
  if (!raw) return null;

  const rangeMatch =
    /^([A-Z0-9]+(?:-[A-Z0-9]+)*?)-(\d{2,6})\s*(?:to|–|—|-)\s*(?:([A-Z0-9]+(?:-[A-Z0-9]+)*?)-)?(\d{2,6})$/i.exec(
      raw
    );
  if (rangeMatch) {
    const prefix = rangeMatch[1].toUpperCase();
    const startStr = rangeMatch[2];
    const endPrefix = rangeMatch[3] ? rangeMatch[3].toUpperCase() : prefix;
    const endStr = rangeMatch[4];
    if (endPrefix === prefix) {
      const startNum = parseInt(startStr, 10);
      const endNum = parseInt(endStr, 10);
      if (Number.isFinite(startNum) && Number.isFinite(endNum) && endNum >= startNum) {
        return {
          prefix,
          startNum,
          endNum,
          padWidth: startStr.length,
        };
      }
    }
  }

  const singleMatch = /^([A-Z0-9]+(?:-[A-Z0-9]+)*?)-(\d{2,6})$/i.exec(raw);
  if (singleMatch) {
    const num = parseInt(singleMatch[2], 10);
    return {
      prefix: singleMatch[1].toUpperCase(),
      startNum: num,
      endNum: num,
      padWidth: singleMatch[2].length,
    };
  }

  return null;
}

export function extractFirstBatesLabel(text: string): string | undefined {
  const explicit = EXPLICIT_BATES_MARKER_REGEX.exec(text);
  if (explicit?.[1]) return explicit[1].toUpperCase();
  const general = BATES_CODE_REGEX.exec(text);
  if (general?.[1]) return general[1].toUpperCase();
  return undefined;
}

export function formatBatesForPage(
  range: ParsedBatesRange | null,
  pageNumber: number
): string | undefined {
  if (!range) return undefined;
  const candidate = range.startNum + Math.max(0, pageNumber - 1);
  if (candidate <= range.endNum) {
    return `${range.prefix}-${String(candidate).padStart(range.padWidth, '0')}`;
  }
  if (range.startNum === range.endNum) {
    return `${range.prefix}-${String(range.startNum).padStart(range.padWidth, '0')}`;
  }
  return undefined;
}

function countNonEmptyParagraphs(text: string): number {
  const paras = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length > 0) return paras.length;
  const lines = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return Math.max(1, lines.length);
}

function detectSectionTitle(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines.slice(0, 4)) {
    const mdHeading = /^#{1,6}\s+(.+)$/.exec(line);
    if (mdHeading) {
      return mdHeading[1].replace(/\*\*/g, '').trim().slice(0, 100);
    }
    const batesHeader = EXPLICIT_BATES_MARKER_REGEX.exec(line);
    if (batesHeader) {
      const candidate = (batesHeader[4] || batesHeader[3] || '').trim();
      if (candidate && !/^PAGE\s*\d+$/i.test(candidate)) {
        return candidate.slice(0, 100);
      }
    }
    if (
      line.length >= 6 &&
      line.length <= 90 &&
      line === line.toUpperCase() &&
      /[A-Z]{3,}/.test(line) &&
      !line.startsWith('[')
    ) {
      return line;
    }
  }
  return undefined;
}

/**
 * Derives structured per-page / per-section anchors from document content when
 * explicit binary page boundaries (e.g., PDF `/Type /Page` objects or Word page breaks)
 * were not supplied. Preserves embedded `[BATES: ... | PAGE N]`, form feeds (`\f`),
 * `--- Page N ---` headers, and Bates range offsets.
 */
export function deriveDocumentPagesFromContent(
  content: string,
  options?: {
    batesRange?: string;
    pageCount?: number;
    maxCharsPerVirtualPage?: number;
  }
): ParsedDocumentPage[] {
  const normalized = (content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const parsedRange = parseBatesRange(options?.batesRange);

  if (!normalized) {
    return [
      {
        pageNumber: 1,
        batesLabel: formatBatesForPage(parsedRange, 1),
        paragraphStart: 1,
        paragraphEnd: 1,
        text: '',
      },
    ];
  }

  // Strategy 1: Explicit form-feed page breaks (\f)
  if (normalized.includes('\f')) {
    const rawPages = normalized.split('\f');
    const pages: ParsedDocumentPage[] = [];
    let runningPara = 1;
    rawPages.forEach((rawText, idx) => {
      const trimmed = rawText.trim();
      if (!trimmed && rawPages.length > 1) return;
      const paraCount = countNonEmptyParagraphs(trimmed);
      const pageNum = pages.length + 1;
      pages.push({
        pageNumber: pageNum,
        batesLabel:
          extractFirstBatesLabel(trimmed) || formatBatesForPage(parsedRange, pageNum),
        sectionTitle: detectSectionTitle(trimmed),
        paragraphStart: runningPara,
        paragraphEnd: runningPara + paraCount - 1,
        text: trimmed,
      });
      runningPara += paraCount;
      void idx;
    });
    if (pages.length > 0) return pages;
  }

  // Strategy 2: Embedded [BATES: ... | PAGE N] or explicit `--- Page N ---` markers
  const lines = normalized.split('\n');
  interface MarkerSegment {
    pageNumber?: number;
    batesLabel?: string;
    sectionTitle?: string;
    lines: string[];
  }

  const markerSegments: MarkerSegment[] = [];
  let foundExplicitPageOrBatesBreak = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const batesMarker = EXPLICIT_BATES_MARKER_REGEX.exec(trimmed);
    const pageHeader = EXPLICIT_PAGE_HEADER_REGEX.exec(trimmed);

    const isInlineBatesBreak =
      batesMarker !== null &&
      (trimmed.startsWith('[BATES:') ||
        /^¶\s*\d+\.\s*\[BATES:/i.test(trimmed) ||
        /^\d+\.\s*\[BATES:/i.test(trimmed));

    if (isInlineBatesBreak && batesMarker) {
      foundExplicitPageOrBatesBreak = true;
      const batesLabel = batesMarker[1].toUpperCase();
      let explicitPage = batesMarker[2] ? parseInt(batesMarker[2], 10) : undefined;
      if (!explicitPage && parsedRange) {
        const batesNumMatch = /-(\d+)$/.exec(batesLabel);
        if (
          batesNumMatch &&
          batesLabel.startsWith(`${parsedRange.prefix}-`)
        ) {
          const offset = parseInt(batesNumMatch[1], 10) - parsedRange.startNum + 1;
          if (offset >= 1 && offset <= 5000) {
            explicitPage = offset;
          }
        }
      }
      const titleCandidate = (batesMarker[4] || batesMarker[3] || '').trim();
      const sectionTitle =
        titleCandidate && !/^PAGE\s*\d+$/i.test(titleCandidate)
          ? titleCandidate.slice(0, 100)
          : undefined;

      // If this is the first marker and there was preamble text before it, attach preamble or start first segment
      if (markerSegments.length === 0) {
        markerSegments.push({
          pageNumber: explicitPage,
          batesLabel,
          sectionTitle,
          lines: [line],
        });
      } else if (
        markerSegments.length === 1 &&
        !markerSegments[0].batesLabel &&
        markerSegments[0].lines.every((l) => !l.trim())
      ) {
        markerSegments[0] = {
          pageNumber: explicitPage,
          batesLabel,
          sectionTitle,
          lines: [line],
        };
      } else {
        markerSegments.push({
          pageNumber: explicitPage,
          batesLabel,
          sectionTitle,
          lines: [line],
        });
      }
      continue;
    }

    if (pageHeader) {
      foundExplicitPageOrBatesBreak = true;
      const explicitPage = parseInt(pageHeader[1], 10);
      markerSegments.push({
        pageNumber: explicitPage,
        lines: [],
      });
      continue;
    }

    if (markerSegments.length === 0) {
      markerSegments.push({ lines: [line] });
    } else {
      markerSegments[markerSegments.length - 1].lines.push(line);
    }
  }

  if (foundExplicitPageOrBatesBreak && markerSegments.length > 0) {
    const pages: ParsedDocumentPage[] = [];
    let runningPara = 1;
    let lastPageNum = 0;

    for (const seg of markerSegments) {
      const segText = seg.lines.join('\n').trim();
      if (!segText) continue;
      let pageNum = seg.pageNumber;
      if (!pageNum || pageNum <= 0) {
        pageNum = lastPageNum + 1;
      }
      // Guarantee monotonically increasing page numbers if duplicate
      if (pages.some((p) => p.pageNumber === pageNum)) {
        pageNum = Math.max(lastPageNum + 1, pageNum + 1);
      }
      lastPageNum = pageNum;
      const paraCount = countNonEmptyParagraphs(segText);
      pages.push({
        pageNumber: pageNum,
        batesLabel:
          seg.batesLabel ||
          extractFirstBatesLabel(segText) ||
          formatBatesForPage(parsedRange, pageNum),
        sectionTitle: seg.sectionTitle || detectSectionTitle(segText),
        paragraphStart: runningPara,
        paragraphEnd: runningPara + paraCount - 1,
        text: segText,
      });
      runningPara += paraCount;
    }

    if (pages.length > 0) return pages;
  }

  // Strategy 3: Split long content cleanly along paragraph/heading boundaries (~1800 chars per virtual page)
  const maxChars = options?.maxCharsPerVirtualPage ?? 1800;
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (normalized.length <= maxChars || paragraphs.length <= 1) {
    const paraCount = Math.max(1, paragraphs.length);
    return [
      {
        pageNumber: 1,
        batesLabel:
          extractFirstBatesLabel(normalized) || formatBatesForPage(parsedRange, 1),
        sectionTitle: detectSectionTitle(normalized),
        paragraphStart: 1,
        paragraphEnd: paraCount,
        text: normalized,
      },
    ];
  }

  const pages: ParsedDocumentPage[] = [];
  let bucket: string[] = [];
  let bucketChars = 0;
  let bucketParaStart = 1;
  let paraIdx = 0;

  const flushBucket = () => {
    if (bucket.length === 0) return;
    const text = bucket.join('\n\n').trim();
    const pageNum = pages.length + 1;
    pages.push({
      pageNumber: pageNum,
      batesLabel:
        extractFirstBatesLabel(text) || formatBatesForPage(parsedRange, pageNum),
      sectionTitle: detectSectionTitle(text),
      paragraphStart: bucketParaStart,
      paragraphEnd: bucketParaStart + bucket.length - 1,
      text,
    });
    bucket = [];
    bucketChars = 0;
  };

  for (const para of paragraphs) {
    paraIdx++;
    const isMajorHeading = /^#{1,2}\s+/.test(para);
    if (
      bucket.length > 0 &&
      (bucketChars + para.length + 2 > maxChars ||
        (isMajorHeading && bucketChars >= maxChars * 0.45))
    ) {
      flushBucket();
      bucketParaStart = paraIdx;
    }
    if (bucket.length === 0) {
      bucketParaStart = paraIdx;
    }
    bucket.push(para);
    bucketChars += para.length + 2;
  }
  flushBucket();

  return pages;
}

/**
 * Normalizes text for exact/near-exact quote matching (normalizes smart quotes,
 * dashes, and collapses whitespace).
 */
export function normalizeForQuoteMatch(text: string): string {
  return (text || '')
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeContentWords(text: string): string[] {
  const stopWords = new Set([
    'the',
    'and',
    'for',
    'that',
    'with',
    'from',
    'this',
    'have',
    'were',
    'was',
    'are',
    'not',
    'but',
    'had',
    'has',
    'his',
    'her',
    'its',
    'their',
    'there',
    'when',
    'where',
    'what',
    'which',
    'who',
    'whom',
    'into',
    'onto',
    'upon',
    'about',
    'then',
    'than',
    'they',
    'them',
    'been',
    'being',
    'would',
    'could',
    'should',
    'also',
    'just',
  ]);
  return normalizeForQuoteMatch(text)
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stopWords.has(w));
}

export function findNormalizedSpanInText(
  haystack: string,
  rawNeedle: string
): { start: number; end: number } | null {
  if (!haystack || !rawNeedle) return null;
  const trimmedNeedle = rawNeedle.trim();
  if (trimmedNeedle.length < 3) return null;

  const lowerHay = haystack.toLowerCase();
  const lowerNeedle = trimmedNeedle.toLowerCase();
  const directIdx = lowerHay.indexOf(lowerNeedle);
  if (directIdx !== -1) {
    return { start: directIdx, end: directIdx + lowerNeedle.length };
  }

  const normNeedle = normalizeForQuoteMatch(trimmedNeedle).toLowerCase();
  if (!normNeedle || normNeedle.length < 4) return null;

  // Build normalized string with char-index map back to original `haystack`
  const normChars: string[] = [];
  const origIndices: number[] = [];
  let prevWasSpace = false;

  for (let i = 0; i < haystack.length; i++) {
    let ch = haystack[i];
    if (ch === '\u201C' || ch === '\u201D' || ch === '\u201E' || ch === '\u201F') {
      ch = '"';
    } else if (ch === '\u2018' || ch === '\u2019' || ch === '\u201A' || ch === '\u201B') {
      ch = "'";
    } else if (ch === '\u2013' || ch === '\u2014') {
      ch = '-';
    }

    if (/\s/.test(ch)) {
      if (normChars.length === 0 || prevWasSpace) continue;
      normChars.push(' ');
      origIndices.push(i);
      prevWasSpace = true;
    } else {
      normChars.push(ch.toLowerCase());
      origIndices.push(i);
      prevWasSpace = false;
    }
  }

  const normHaystack = normChars.join('');
  const matchIdx = normHaystack.indexOf(normNeedle);
  if (matchIdx === -1) return null;

  const startOrig = origIndices[matchIdx];
  const endNormIdx = matchIdx + normNeedle.length - 1;
  const endOrig =
    endNormIdx < origIndices.length ? origIndices[endNormIdx] + 1 : haystack.length;
  return { start: startOrig, end: endOrig };
}

/**
 * Maps a normalized substring match back to the original slice of `haystack`
 * so the renderer can highlight the exact original characters.
 */
function findExactSliceInOriginal(haystack: string, rawNeedle: string): string | null {
  const normNeedle = normalizeForQuoteMatch(rawNeedle);
  if (normNeedle.length < 4) return null;
  const span = findNormalizedSpanInText(haystack, rawNeedle);
  if (!span) return null;
  return haystack.slice(span.start, span.end);
}

/**
 * Splits a quote containing ellipses (`...`, `…`, `[...]`) into non-empty clauses
 * and checks if all clauses appear in order in the haystack.
 */
function matchEllipsisQuote(haystack: string, rawNeedle: string): string | null {
  const parts = rawNeedle
    .split(/(?:\[\s*(?:\.\.\.|…)\s*\]|\.{3,}|…)/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 6);
  if (parts.length < 2) return null;

  let searchFrom = 0;
  let firstStart = -1;
  let lastEnd = -1;
  const lowerHaystack = normalizeForQuoteMatch(haystack).toLowerCase();

  for (const part of parts) {
    const normPart = normalizeForQuoteMatch(part).toLowerCase();
    const idx = lowerHaystack.indexOf(normPart, searchFrom);
    if (idx === -1) return null;
    if (firstStart === -1) firstStart = idx;
    lastEnd = idx + normPart.length;
    searchFrom = lastEnd;
  }

  if (firstStart !== -1 && lastEnd - firstStart <= rawNeedle.length * 3 + 200) {
    // Return first matched clause from original text for reliable highlight
    return findExactSliceInOriginal(haystack, parts[0]) || parts[0];
  }
  return null;
}

function getDocumentPages(doc: MatterDocument): DocumentPageAnchor[] {
  if (doc.pages && doc.pages.length > 0) {
    return doc.pages;
  }
  return deriveDocumentPagesFromContent(doc.content, {
    batesRange: doc.batesRange,
    pageCount: doc.pageCount,
  }).map((p) => ({
    id: `${doc.id}-p${p.pageNumber}`,
    documentId: doc.id,
    pageNumber: p.pageNumber,
    batesLabel: p.batesLabel,
    sectionTitle: p.sectionTitle,
    paragraphStart: p.paragraphStart,
    paragraphEnd: p.paragraphEnd,
    text: p.text,
  }));
}

/**
 * Evaluates whether a quoted string is an EXACT quote, NEAR_EXACT quote,
 * PARAPHRASE, or NOT_FOUND against the active matter's exhibit pages.
 */
export function evaluateQuoteFidelity(
  rawQuote: string,
  documents: MatterDocument[],
  preferredDocId?: string,
  preferredPageNumber?: number
): QuoteFidelityResult {
  const quote = rawQuote
    .replace(/^["'\u201C\u2018*`]+|["'\u201D\u2019*`]+$/g, '')
    .trim();

  if (!quote || quote.length < 6 || documents.length === 0) {
    return {
      quote,
      matchType: 'NOT_FOUND',
      similarityScore: 0,
      detail: 'No exhibit text available to verify quote.',
    };
  }

  // Prefer underlying evidentiary sources over WORK_PRODUCT drafts to avoid circular self-matches
  const nonWorkProduct = documents.filter(
    (d) => d.category !== 'WORK_PRODUCT' || d.id === preferredDocId
  );
  const candidatePool = nonWorkProduct.length > 0 ? nonWorkProduct : documents;

  // Order candidate documents: preferred doc first, then primary exhibits/depositions/pleadings
  const orderedDocs = [...candidatePool].sort((a, b) => {
    if (preferredDocId) {
      if (a.id === preferredDocId && b.id !== preferredDocId) return -1;
      if (b.id === preferredDocId && a.id !== preferredDocId) return 1;
    }
    const aWp = a.category === 'WORK_PRODUCT' ? 1 : 0;
    const bWp = b.category === 'WORK_PRODUCT' ? 1 : 0;
    return aWp - bWp;
  });

  // 1. Exact substring pass across all candidate pages
  for (const doc of orderedDocs) {
    const pages = getDocumentPages(doc);
    const orderedPages =
      preferredDocId === doc.id && preferredPageNumber
        ? [...pages].sort((a, b) =>
            a.pageNumber === preferredPageNumber
              ? -1
              : b.pageNumber === preferredPageNumber
              ? 1
              : a.pageNumber - b.pageNumber
          )
        : pages;

    for (const page of orderedPages) {
      const exactSlice = findExactSliceInOriginal(page.text, quote);
      if (exactSlice) {
        return {
          quote,
          matchType: 'EXACT',
          similarityScore: 1,
          documentId: doc.id,
          documentTitle: doc.title,
          pageNumber: page.pageNumber,
          batesLabel: page.batesLabel || doc.batesRange,
          matchedExcerpt: exactSlice,
          detail: `Exact verbatim match in ${doc.title} (p. ${page.pageNumber}${page.batesLabel ? `, ${page.batesLabel}` : ''}).`,
        };
      }
    }
  }

  // 2. Ellipsis-tolerant near-exact pass
  for (const doc of orderedDocs) {
    const pages = getDocumentPages(doc);
    const orderedPages =
      preferredDocId === doc.id && preferredPageNumber
        ? [...pages].sort((a, b) =>
            a.pageNumber === preferredPageNumber
              ? -1
              : b.pageNumber === preferredPageNumber
              ? 1
              : a.pageNumber - b.pageNumber
          )
        : pages;
    for (const page of orderedPages) {
      const ellipsisMatch = matchEllipsisQuote(page.text, quote);
      if (ellipsisMatch) {
        return {
          quote,
          matchType: 'NEAR_EXACT',
          similarityScore: 0.94,
          documentId: doc.id,
          documentTitle: doc.title,
          pageNumber: page.pageNumber,
          batesLabel: page.batesLabel || doc.batesRange,
          matchedExcerpt: ellipsisMatch,
          detail: `Near-exact quote (with ellipsis omission) in ${doc.title} (p. ${page.pageNumber}${page.batesLabel ? `, ${page.batesLabel}` : ''}).`,
        };
      }
    }
  }

  // 3. Token-overlap scoring across sentences/lines to distinguish NEAR_EXACT vs PARAPHRASE vs NOT_FOUND
  const quoteTokens = tokenizeContentWords(quote);
  if (quoteTokens.length === 0) {
    return {
      quote,
      matchType: 'NOT_FOUND',
      similarityScore: 0,
      detail: 'Quote too short or lacks substantive terms to match against exhibits.',
    };
  }
  const uniqueQuoteTokens = Array.from(new Set(quoteTokens));

  let bestScore = 0;
  let bestAdjusted = 0;
  let bestDoc: MatterDocument | undefined;
  let bestPage: DocumentPageAnchor | undefined;
  let bestExcerpt: string | undefined;

  for (const doc of orderedDocs) {
    const pages = getDocumentPages(doc);
    for (const page of pages) {
      // Split into sentence-like / line segments plus sliding 2-line windows
      const rawUnits = page.text
        .split(/(?<=[.!?])\s+|\n+/)
        .map((u) => u.trim())
        .filter((u) => u.length >= 10);

      const candidates: string[] = [...rawUnits];
      for (let i = 0; i + 1 < rawUnits.length; i++) {
        candidates.push(`${rawUnits[i]} ${rawUnits[i + 1]}`);
      }

      for (const unit of candidates) {
        const unitTokens = new Set(tokenizeContentWords(unit));
        if (unitTokens.size === 0) continue;
        let hitCount = 0;
        for (const qt of uniqueQuoteTokens) {
          if (unitTokens.has(qt)) hitCount++;
        }
        const containment = hitCount / uniqueQuoteTokens.length;
        // Slight penalty when candidate unit is drastically longer than quote
        const lengthRatio = Math.min(1, (quote.length + 60) / Math.max(quote.length + 60, unit.length * 0.6));
        const score = containment * (0.85 + 0.15 * lengthRatio);

        // Give a tiny tie-breaker preference to the preferred document
        const adjusted =
          score + (preferredDocId && doc.id === preferredDocId ? 0.02 : 0);
        if (adjusted > bestAdjusted) {
          bestAdjusted = adjusted;
          bestScore = Math.min(0.99, score);
          bestDoc = doc;
          bestPage = page;
          bestExcerpt = unit;
        }
      }
    }
  }

  let matchType: QuoteMatchType = 'NOT_FOUND';
  let detail = 'Quoted wording not found in any indexed matter exhibit.';
  if (bestScore >= 0.84 && bestDoc && bestPage) {
    matchType = 'NEAR_EXACT';
    detail = `Near-exact wording (${Math.round(bestScore * 100)}% match — minor punctuation or word variance) in ${bestDoc.title} (p. ${bestPage.pageNumber}${bestPage.batesLabel ? `, ${bestPage.batesLabel}` : ''}).`;
  } else if (bestScore >= 0.42 && bestDoc && bestPage) {
    matchType = 'PARAPHRASE';
    detail = `Paraphrase (${Math.round(bestScore * 100)}% overlap — not verbatim) of ${bestDoc.title} (p. ${bestPage.pageNumber}${bestPage.batesLabel ? `, ${bestPage.batesLabel}` : ''}). Verify exact wording before filing.`;
  }

  return {
    quote,
    matchType,
    similarityScore: Number(bestScore.toFixed(2)),
    documentId: matchType === 'NOT_FOUND' ? undefined : bestDoc?.id,
    documentTitle: matchType === 'NOT_FOUND' ? undefined : bestDoc?.title,
    pageNumber: matchType === 'NOT_FOUND' ? undefined : bestPage?.pageNumber,
    batesLabel:
      matchType === 'NOT_FOUND'
        ? undefined
        : bestPage?.batesLabel || bestDoc?.batesRange,
    matchedExcerpt: matchType === 'NOT_FOUND' ? undefined : bestExcerpt,
    detail,
  };
}

export interface ParsedPinpointComponents {
  raw: string;
  batesLabels: string[];
  pageNumber?: number;
  paragraphNumber?: number;
  timestamp?: string;
  docHint?: string;
}

/**
 * Parses a source pinpoint string such as:
 * - "[EX-0003, p. 14]"
 * - "[STATE-BWC-0009, 23:21:10]"
 * - "[Keller Dep. 18:4–21, DEF-DEP-0018]"
 * - "[Affidavit ¶¶ 1–3, STATE-0001]"
 * - "STATE-0003"
 */
export function parseSourcePinpoint(rawInput: string): ParsedPinpointComponents {
  const cleaned = (rawInput || '')
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/^\[+|\]+$/g, '')
    .trim();

  const batesLabels: string[] = [];
  const batesGlobal = /\b([A-Z]{2,10}(?:-[A-Z0-9]{1,12})*-\d{2,6})\b/gi;
  let bMatch: RegExpExecArray | null;
  while ((bMatch = batesGlobal.exec(cleaned)) !== null) {
    const code = bMatch[1].toUpperCase();
    if (!batesLabels.includes(code)) batesLabels.push(code);
  }

  // Handle shorthand continuation like "STATE-BWC-0004, 0009"
  if (batesLabels.length === 1) {
    const prefixMatch = /^([A-Z0-9-]+-)(\d{2,6})$/.exec(batesLabels[0]);
    if (prefixMatch) {
      const extraNumMatch = /,\s*(\d{3,6})\b/.exec(cleaned);
      if (extraNumMatch) {
        const expanded = `${prefixMatch[1]}${extraNumMatch[1]}`;
        if (!batesLabels.includes(expanded)) batesLabels.push(expanded);
      }
    }
  }

  // Extract explicit page number: "p. 14", "pp. 14-16", "page 14", or deposition "18:4-21" (not a 3-part HH:MM:SS timestamp)
  let pageNumber: number | undefined;
  const pageMatch = /\b(?:pp?\.?|page)\s*(\d{1,5})\b/i.exec(cleaned);
  if (pageMatch) {
    pageNumber = parseInt(pageMatch[1], 10);
  } else {
    // Deposition page:line like "18:4–21" or "26:2-19" (exclude HH:MM:SS timestamps)
    const depoPageLine = /(?<!:)\b(\d{1,4}):(\d{1,2})(?:[–-]\d{1,2})?\b(?!:\d{2})/.exec(
      cleaned
    );
    if (depoPageLine) {
      pageNumber = parseInt(depoPageLine[1], 10);
    }
  }

  // Extract timestamp HH:MM:SS (e.g., 23:21:10)
  let timestamp: string | undefined;
  const tsMatch = /\b(\d{1,2}:\d{2}:\d{2})\b/.exec(cleaned);
  if (tsMatch) {
    timestamp = tsMatch[1];
  }

  // Extract paragraph number: "¶ 5", "¶¶ 1-3", "para. 5", "Paragraph 5"
  let paragraphNumber: number | undefined;
  const paraMatch = /(?:¶¶?\s*|para\.?\s*|paragraph\s*)(\d{1,4})\b/i.exec(cleaned);
  if (paraMatch) {
    paragraphNumber = parseInt(paraMatch[1], 10);
  }

  // Document hint (e.g., "Affidavit", "Keller Dep.", "BWC", "MSA")
  const docHint = cleaned
    .replace(batesGlobal, '')
    .replace(/\b(?:pp?\.?|page)\s*\d+(?:[–-]\d+)?/gi, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, '')
    .replace(/\b\d{1,4}:\d{1,2}(?:[–-]\d{1,2})?\b/g, '')
    .replace(/(?:¶¶?\s*|para\.?\s*|paragraph\s*)\d+(?:[–-]\d+)?/gi, '')
    .replace(/[,;()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    raw: rawInput,
    batesLabels,
    pageNumber,
    paragraphNumber,
    timestamp,
    docHint: docHint.length >= 3 ? docHint : undefined,
  };
}

/**
 * Extracts quoted strings from surrounding text (e.g., the line containing a citation chip)
 * so clicking a pinpoint chip automatically highlights and scores the accompanying quote.
 */
export function extractNearbyQuotes(surroundingText?: string): string[] {
  if (!surroundingText) return [];
  const quotes: string[] = [];
  const regex = /(?:"([^"\n]{10,400})"|\u201C([^\u201D\n]{10,400})\u201D)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(surroundingText)) !== null) {
    const q = (m[1] ?? m[2] ?? '').trim();
    if (q) quotes.push(q);
  }
  return quotes;
}

export interface ResolvedSourcePinpoint {
  documentId: string;
  documentTitle: string;
  pageNumber: number;
  batesLabel?: string;
  paragraphNumber?: number;
  timestamp?: string;
  highlightText?: string;
  quoteFidelity?: QuoteFidelityResult;
  rawPinpoint: string;
}

function doesBatesMatchDocument(
  batesCode: string,
  doc: MatterDocument,
  pages: DocumentPageAnchor[]
): { matched: boolean; exactPage?: DocumentPageAnchor; inferredPageNumber?: number } {
  const upperCode = batesCode.toUpperCase();

  // 1. Direct match on any indexed page's batesLabel
  const directPage = pages.find(
    (p) => p.batesLabel && p.batesLabel.toUpperCase() === upperCode
  );
  if (directPage) {
    return { matched: true, exactPage: directPage, inferredPageNumber: directPage.pageNumber };
  }

  // 2. Direct appearance inside a page's text (e.g. "[BATES: STATE-0003]")
  const textPage = pages.find((p) =>
    p.text.toUpperCase().includes(upperCode)
  );
  if (textPage) {
    return { matched: true, exactPage: textPage, inferredPageNumber: textPage.pageNumber };
  }

  // 3. Match against document's batesRange
  const docRange = parseBatesRange(doc.batesRange);
  const codeParts = /^([A-Z0-9]+(?:-[A-Z0-9]+)*?)-(\d{2,6})$/i.exec(upperCode);
  if (docRange && codeParts) {
    const codePrefix = codeParts[1].toUpperCase();
    const codeNum = parseInt(codeParts[2], 10);
    if (
      codePrefix === docRange.prefix &&
      codeNum >= docRange.startNum &&
      codeNum <= docRange.endNum
    ) {
      const inferredPage = codeNum - docRange.startNum + 1;
      const matchingPage = pages.find((p) => p.pageNumber === inferredPage);
      return {
        matched: true,
        exactPage: matchingPage,
        inferredPageNumber: inferredPage,
      };
    }
  }

  if (doc.batesRange.toUpperCase().includes(upperCode)) {
    return { matched: true, exactPage: pages[0], inferredPageNumber: pages[0]?.pageNumber ?? 1 };
  }

  return { matched: false };
}

/**
 * Resolves a clicked pinpoint chip (e.g. `[EX-0003, p. 14]`, `[STATE-BWC-0009, 23:21:10]`,
 * `[Affidavit ¶¶ 1–3, STATE-0001]`, `DEF-DEP-0018`) to the exact document, page number,
 * passage highlight, and optional quote fidelity score.
 */
export function resolveSourcePinpoint(
  pinpointText: string,
  documents: MatterDocument[],
  surroundingText?: string
): ResolvedSourcePinpoint | null {
  if (!pinpointText || documents.length === 0) return null;

  const parsed = parseSourcePinpoint(pinpointText);

  let matchedDoc: MatterDocument | undefined;
  let matchedPage: DocumentPageAnchor | undefined;
  let matchedBates: string | undefined;

  // 1. Match via Bates / Exhibit label (strongest signal)
  let matchedBySpecificPageBates = false;
  if (parsed.batesLabels.length > 0) {
    // Prefer non-work-product exhibits when a Bates code is referenced inside a draft motion
    const sortedDocs = [...documents].sort((a, b) => {
      const aWp = a.category === 'WORK_PRODUCT' ? 1 : 0;
      const bWp = b.category === 'WORK_PRODUCT' ? 1 : 0;
      return aWp - bWp;
    });

    for (const bates of parsed.batesLabels) {
      for (const doc of sortedDocs) {
        const pages = getDocumentPages(doc);
        const res = doesBatesMatchDocument(bates, doc, pages);
        if (res.matched) {
          matchedDoc = doc;
          matchedPage = res.exactPage;
          matchedBates = bates;
          // Distinguish a unique page-level Bates match from a single exhibit-wide Bates label shared across all pages
          const pagesWithSameBates = pages.filter(
            (p) => p.batesLabel && p.batesLabel.toUpperCase() === bates.toUpperCase()
          );
          matchedBySpecificPageBates =
            Boolean(res.exactPage) &&
            (pages.length <= 1 || pagesWithSameBates.length === 1);
          break;
        }
      }
      if (matchedDoc) break;
    }
  }

  // 2. Fallback: match by timestamp in surrounding or pinpoint text
  if (!matchedDoc && parsed.timestamp) {
    for (const doc of documents) {
      if (doc.category === 'WORK_PRODUCT') continue;
      const pages = getDocumentPages(doc);
      const tsPage = pages.find((p) => p.text.includes(parsed.timestamp!));
      if (tsPage) {
        matchedDoc = doc;
        matchedPage = tsPage;
        matchedBates = tsPage.batesLabel;
        break;
      }
    }
  }

  // 3. Fallback: match by document title/hint (e.g., "Affidavit", "Keller Dep.", "BWC")
  if (!matchedDoc && parsed.docHint) {
    const hintTokens = parsed.docHint
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !['the', 'and', 'dep', 'exhibit', 'see'].includes(t));

    if (hintTokens.length > 0) {
      let bestScore = 0;
      for (const doc of documents) {
        if (doc.category === 'WORK_PRODUCT') continue;
        const haystack = `${doc.title} ${doc.fileName} ${doc.batesRange}`.toLowerCase();
        let score = 0;
        for (const tok of hintTokens) {
          if (haystack.includes(tok)) score++;
        }
        if (parsed.docHint.toLowerCase().includes('dep') && doc.category === 'DEPOSITION') {
          score += 1;
        }
        if (score > bestScore) {
          bestScore = score;
          matchedDoc = doc;
        }
      }
    }
  }

  if (!matchedDoc) return null;

  const docPages = getDocumentPages(matchedDoc);

  // Refine target page using explicit pageNumber, timestamp, or paragraphNumber
  let hasExplicitPageAnchor = matchedBySpecificPageBates;
  if (parsed.pageNumber !== undefined) {
    hasExplicitPageAnchor = true;
    const explicitPage = docPages.find((p) => p.pageNumber === parsed.pageNumber);
    if (explicitPage) {
      matchedPage = explicitPage;
    } else if (!matchedPage && docPages.length > 0) {
      // Closest available page anchor
      matchedPage = docPages.reduce((best, cur) =>
        Math.abs(cur.pageNumber - parsed.pageNumber!) <
        Math.abs(best.pageNumber - parsed.pageNumber!)
          ? cur
          : best
      );
    }
  }

  if (parsed.timestamp) {
    const tsPage = docPages.find((p) => p.text.includes(parsed.timestamp!));
    if (tsPage) {
      matchedPage = tsPage;
      hasExplicitPageAnchor = true;
    }
  }

  if (parsed.paragraphNumber !== undefined && (!matchedPage || !hasExplicitPageAnchor)) {
    const paraRegex = new RegExp(
      `(?:^|\\n)\\s*(?:¶\\s*${parsed.paragraphNumber}\\b|${parsed.paragraphNumber}\\.\\s)`
    );
    const directParaPage = docPages.find((p) => paraRegex.test(p.text));
    if (directParaPage) {
      matchedPage = directParaPage;
      hasExplicitPageAnchor = true;
    } else {
      const rangeParaPage = docPages.find(
        (p) =>
          parsed.paragraphNumber! >= p.paragraphStart &&
          parsed.paragraphNumber! <= (p.paragraphEnd ?? p.paragraphStart)
      );
      if (rangeParaPage) {
        matchedPage = rangeParaPage;
        hasExplicitPageAnchor = true;
      }
    }
  }

  let targetPage = matchedPage ?? docPages[0];
  let targetPageNumber = targetPage?.pageNumber ?? parsed.pageNumber ?? 1;

  // Determine the best passage to highlight in amber
  let highlightText: string | undefined;
  let quoteFidelity: QuoteFidelityResult | undefined;

  const nearbyQuotes = extractNearbyQuotes(surroundingText);
  if (nearbyQuotes.length > 0) {
    // Score nearby quotes against this document first
    let bestQuoteResult: QuoteFidelityResult | undefined;
    for (const q of nearbyQuotes) {
      const res = evaluateQuoteFidelity(q, [matchedDoc], matchedDoc.id, targetPageNumber);
      if (
        !bestQuoteResult ||
        res.similarityScore > bestQuoteResult.similarityScore
      ) {
        bestQuoteResult = res;
      }
    }
    if (bestQuoteResult && bestQuoteResult.matchType !== 'NOT_FOUND') {
      quoteFidelity = bestQuoteResult;
      highlightText = bestQuoteResult.matchedExcerpt;
      // If the pinpoint didn't lock onto a specific page (e.g., exhibit-level [EX-0001] or [Affidavit]),
      // jump directly to the page where the supporting quote was actually found so the highlight is visible.
      if (
        bestQuoteResult.pageNumber !== undefined &&
        bestQuoteResult.pageNumber !== targetPageNumber &&
        !hasExplicitPageAnchor
      ) {
        const quotePage = docPages.find(
          (p) => p.pageNumber === bestQuoteResult!.pageNumber
        );
        if (quotePage) {
          targetPage = quotePage;
          targetPageNumber = quotePage.pageNumber;
        }
      }
    } else if (bestQuoteResult) {
      quoteFidelity = bestQuoteResult;
    }
  }

  if (!highlightText && parsed.timestamp && targetPage) {
    const tsLine = targetPage.text
      .split('\n')
      .find((line) => line.includes(parsed.timestamp!));
    highlightText = tsLine ? tsLine.trim() : parsed.timestamp;
  }

  if (!highlightText && parsed.paragraphNumber !== undefined && targetPage) {
    const paraNum = parsed.paragraphNumber;
    const paraLine = targetPage.text
      .split('\n')
      .find((line) => {
        const trimmedLine = line.trim();
        return (
          new RegExp(`\\b¶\\s*${paraNum}\\b`).test(trimmedLine) ||
          new RegExp(`^¶\\s*${paraNum}\\b`).test(trimmedLine) ||
          new RegExp(`^${paraNum}\\.\\s`).test(trimmedLine)
        );
      });
    if (paraLine) {
      highlightText = paraLine.trim();
    }
  }

  if (!highlightText && matchedBates && targetPage) {
    const batesLine = targetPage.text
      .split('\n')
      .find((line) => line.toUpperCase().includes(matchedBates!));
    if (batesLine) {
      highlightText = batesLine.trim();
    }
  }

  return {
    documentId: matchedDoc.id,
    documentTitle: matchedDoc.title,
    pageNumber: targetPageNumber,
    batesLabel: targetPage?.batesLabel || matchedBates,
    paragraphNumber: parsed.paragraphNumber,
    timestamp: parsed.timestamp,
    highlightText,
    quoteFidelity,
    rawPinpoint: pinpointText,
  };
}

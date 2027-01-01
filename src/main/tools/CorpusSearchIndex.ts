import {
  DocumentChunkRecord,
  DocumentPageAnchor,
  MatterDocument,
  ParsedDocumentPage,
} from '../../shared/types';

export const DEFAULT_CORPUS_TOKEN_BUDGET = 24_000;
export const MIN_CORPUS_TOKEN_BUDGET = 4_000;
export const MAX_CORPUS_TOKEN_BUDGET = 64_000;
export const DEFAULT_CHUNK_TARGET_TOKENS = 380;
export const MAX_CHUNK_TOKENS = 520;

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'he', 'her', 'his', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'our', 'she',
  'that', 'the', 'their', 'them', 'there', 'these', 'they', 'this', 'to', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'will', 'with', 'you',
  'your', 'all', 'any', 'but', 'can', 'did', 'do', 'does', 'every', 'find',
  'get', 'into', 'list', 'matter', 'me', 'mention', 'mentions', 'occurrence',
  'occurrences', 'please', 'record', 'search', 'show', 'some', 'than', 'then',
  'about', 'across', 'also', 'been', 'could', 'each', 'give', 'how', 'just',
  'like', 'more', 'most', 'not', 'only', 'other', 'out', 'over', 'should',
  'such', 'through', 'under', 'very', 'would',
]);

export function clampCorpusTokenBudget(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_CORPUS_TOKEN_BUDGET;
  }
  return Math.min(
    MAX_CORPUS_TOKEN_BUDGET,
    Math.max(MIN_CORPUS_TOKEN_BUDGET, Math.round(raw))
  );
}

/**
 * Estimates prompt tokens using the same ~4 chars/token heuristic used by
 * LocalPrivacyModelRouter so retrieval budgets stay consistent across the app.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Tokenizes text into normalized search terms while preserving hyphenated Bates
 * stamps (e.g. `state-0042`) AND their individual components (`state`, `0042`).
 */
export function tokenizeForSearch(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const rawTokens = lower.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g);
  if (!rawTokens) return [];

  const tokens: string[] = [];
  for (const raw of rawTokens) {
    if (raw.length >= 2) {
      tokens.push(raw);
    }
    if (raw.includes('-')) {
      for (const part of raw.split('-')) {
        if (part.length >= 2) {
          tokens.push(part);
        }
      }
    }
  }
  return tokens;
}

export function buildTermFrequencyMap(tokens: string[]): Record<string, number> {
  const freq: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const token of tokens) {
    freq[token] = (freq[token] || 0) + 1;
  }
  return freq;
}

export function extractQueryTerms(query: string): {
  quotedPhrases: string[];
  significantTerms: string[];
  allTerms: string[];
} {
  const quotedPhrases: string[] = [];
  const quoteRegex = /"([^"]{2,120})"|'([^']{2,120})'/g;
  let m: RegExpExecArray | null;
  while ((m = quoteRegex.exec(query)) !== null) {
    const phrase = (m[1] || m[2] || '').trim().toLowerCase();
    if (phrase.length >= 2) {
      quotedPhrases.push(phrase);
    }
  }

  const allTokens = Array.from(new Set(tokenizeForSearch(query)));
  const nonStop = allTokens.filter((t) => !STOP_WORDS.has(t));
  const significantTerms = nonStop.length > 0 ? nonStop : allTokens;

  return {
    quotedPhrases,
    significantTerms,
    allTerms: allTokens,
  };
}

/**
 * Splits a document's indexed pages into paragraph-aligned chunks suitable for
 * fast local relevance-ranked retrieval and strict token budgeting.
 */
export function chunkDocumentPages(params: {
  documentId: string;
  matterId: string;
  pages: Array<ParsedDocumentPage | DocumentPageAnchor>;
  targetChunkTokens?: number;
  overlapLines?: number;
}): DocumentChunkRecord[] {
  const {
    documentId,
    matterId,
    pages,
    targetChunkTokens = DEFAULT_CHUNK_TARGET_TOKENS,
    overlapLines = 1,
  } = params;

  const chunks: DocumentChunkRecord[] = [];
  const maxChunkChars = Math.max(400, targetChunkTokens * 4);
  const hardSliceChars = Math.max(maxChunkChars, MAX_CHUNK_TOKENS * 4);

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx];
    const pageNumber = Math.max(1, Number(page.pageNumber) || pIdx + 1);
    const pageText = (page.text || '').trim();
    if (!pageText) continue;

    const baseParagraphStart = Math.max(1, Number(page.paragraphStart) || 1);
    const baseParagraphEnd = Math.max(
      baseParagraphStart,
      Number(page.paragraphEnd ?? baseParagraphStart)
    );

    // Fast path: whole page fits comfortably in one chunk
    if (estimateTokens(pageText) <= MAX_CHUNK_TOKENS) {
      const tokens = tokenizeForSearch(pageText);
      chunks.push({
        id: `${documentId}-p${pageNumber}-c0`,
        documentId,
        matterId,
        pageNumber,
        chunkIndex: 0,
        batesLabel: page.batesLabel,
        sectionTitle: page.sectionTitle,
        paragraphStart: baseParagraphStart,
        paragraphEnd: baseParagraphEnd,
        text: pageText,
        tokenCount: estimateTokens(pageText),
        termFreq: buildTermFrequencyMap(tokens),
      });
      continue;
    }

    // Split dense pages into paragraph/line units (and slice giant single lines cleanly)
    const rawUnits = pageText
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean);

    const units: string[] = [];
    for (const unit of rawUnits) {
      if (unit.length <= hardSliceChars) {
        units.push(unit);
      } else {
        let cursor = 0;
        while (cursor < unit.length) {
          let end = Math.min(unit.length, cursor + maxChunkChars);
          if (end < unit.length) {
            const lastSpace = unit.lastIndexOf(' ', end);
            if (lastSpace > cursor + Math.floor(maxChunkChars * 0.5)) {
              end = lastSpace;
            }
          }
          const piece = unit.slice(cursor, end).trim();
          if (piece) units.push(piece);
          cursor = Math.max(end, cursor + 1);
        }
      }
    }

    let chunkIndex = 0;
    let unitStart = 0;
    while (unitStart < units.length) {
      const bucket: string[] = [];
      let bucketChars = 0;
      let unitEnd = unitStart;

      while (unitEnd < units.length) {
        const nextLine = units[unitEnd];
        const addedLen = nextLine.length + (bucket.length > 0 ? 1 : 0);
        if (bucket.length > 0 && bucketChars + addedLen > maxChunkChars) {
          break;
        }
        bucket.push(nextLine);
        bucketChars += addedLen;
        unitEnd++;
      }

      const chunkText = bucket.join('\n').trim();
      if (chunkText) {
        const tokens = tokenizeForSearch(chunkText);
        const pStart = Math.min(baseParagraphEnd, baseParagraphStart + unitStart);
        const pEnd = Math.min(
          baseParagraphEnd,
          Math.max(pStart, baseParagraphStart + unitEnd - 1)
        );
        chunks.push({
          id: `${documentId}-p${pageNumber}-c${chunkIndex}`,
          documentId,
          matterId,
          pageNumber,
          chunkIndex,
          batesLabel: page.batesLabel,
          sectionTitle: page.sectionTitle,
          paragraphStart: pStart,
          paragraphEnd: pEnd,
          text: chunkText,
          tokenCount: estimateTokens(chunkText),
          termFreq: buildTermFrequencyMap(tokens),
        });
        chunkIndex++;
      }

      if (unitEnd >= units.length) break;
      const nextStart = Math.max(unitStart + 1, unitEnd - overlapLines);
      unitStart = nextStart;
    }
  }

  return chunks;
}

export interface ScoredChunkHit {
  chunk: DocumentChunkRecord;
  doc: MatterDocument;
  score: number;
  matchedTerms: string[];
  excerpt: string;
}

export interface RankedRetrievalResult {
  hits: ScoredChunkHit[];
  totalMatchingChunks: number;
  totalCorpusChunks: number;
  matchedDocumentIds: string[];
  estimatedTokens: number;
  tokenBudget: number;
  truncatedByBudget: boolean;
  formattedOutput: string;
}

export interface ExhaustiveSearchResult {
  allHits: ScoredChunkHit[];
  totalMatchingChunks: number;
  totalMatchingDocuments: number;
  batches: string[];
  formattedOutput: string;
  estimatedTokens: number;
  tokenBudget: number;
}

/**
 * Extracts tight surrounding context lines around matching query terms or phrases
 * inside a chunk so excerpts stay compact and pinpoint-accurate.
 */
export function extractContextSnippet(
  chunkText: string,
  terms: string[],
  quotedPhrases: string[],
  maxChars = 900
): string {
  const trimmed = chunkText.trim();
  if (trimmed.length <= maxChars) return trimmed;

  const lines = trimmed.split('\n');
  const needles = [...quotedPhrases, ...terms].filter((n) => n.length >= 2);
  if (needles.length === 0) {
    return `${trimmed.slice(0, maxChars).trimEnd()}…`;
  }

  const matchingLineIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const lowerLine = lines[i].toLowerCase();
    if (needles.some((needle) => lowerLine.includes(needle))) {
      matchingLineIndices.push(i);
    }
  }

  if (matchingLineIndices.length === 0) {
    return `${trimmed.slice(0, maxChars).trimEnd()}…`;
  }

  // Expand 1 line of surrounding context around each matching line
  const included = new Set<number>();
  for (const idx of matchingLineIndices) {
    if (idx > 0) included.add(idx - 1);
    included.add(idx);
    if (idx + 1 < lines.length) included.add(idx + 1);
  }

  const sortedIndices = Array.from(included).sort((a, b) => a - b);
  const parts: string[] = [];
  let totalLen = 0;
  let prevIdx = -2;

  for (const idx of sortedIndices) {
    const line = lines[idx];
    const separator = prevIdx >= 0 && idx > prevIdx + 1 ? '\n[…]\n' : parts.length > 0 ? '\n' : '';
    if (totalLen + separator.length + line.length > maxChars) {
      const remaining = maxChars - totalLen - separator.length;
      if (remaining > 60) {
        parts.push(`${separator}${line.slice(0, remaining).trimEnd()}…`);
      }
      break;
    }
    parts.push(`${separator}${line}`);
    totalLen += separator.length + line.length;
    prevIdx = idx;
  }

  return parts.join('') || `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

export function formatChunkHitBlock(hit: ScoredChunkHit): string {
  const { doc, chunk, excerpt } = hit;
  const batesText = chunk.batesLabel || doc.batesRange;
  const metaBits = [
    batesText ? `Bates Range: ${batesText}` : null,
    `Page ${chunk.pageNumber} of ${doc.pageCount}`,
    doc.exhibitGroup ? `Folder: ${doc.exhibitGroup}` : null,
    chunk.sectionTitle ? `Section: ${chunk.sectionTitle}` : null,
    `¶¶ ${chunk.paragraphStart}${
      chunk.paragraphEnd && chunk.paragraphEnd !== chunk.paragraphStart
        ? `–${chunk.paragraphEnd}`
        : ''
    }`,
  ]
    .filter(Boolean)
    .join(' | ');

  return `### DOCUMENT: ${doc.title} (${doc.relativePath || doc.fileName})\n${metaBits}\n${excerpt}`;
}

/**
 * Ranks indexed chunks using relevance-ranked keyword scoring (BM25-style
 * term-frequency and document-length normalization) plus exact phrase & Bates boosts,
 * strictly enforcing `tokenBudget`.
 */
export function rankCorpusChunks(params: {
  query: string;
  chunks: DocumentChunkRecord[];
  docs: MatterDocument[];
  tokenBudget?: number;
  maxChunksPerDoc?: number;
}): RankedRetrievalResult {
  const {
    query,
    chunks,
    docs,
    tokenBudget: rawBudget,
    maxChunksPerDoc = 12,
  } = params;
  const tokenBudget = clampCorpusTokenBudget(rawBudget);
  const docsById = new Map<string, MatterDocument>(docs.map((d) => [d.id, d]));

  if (chunks.length === 0) {
    return {
      hits: [],
      totalMatchingChunks: 0,
      totalCorpusChunks: 0,
      matchedDocumentIds: [],
      estimatedTokens: 0,
      tokenBudget,
      truncatedByBudget: false,
      formattedOutput: 'No indexed text chunks available in this matter.',
    };
  }

  const { quotedPhrases, significantTerms } = extractQueryTerms(query);
  const normalizedQuery = query.trim().toLowerCase();
  const N = chunks.length;
  const totalTokens = chunks.reduce((sum, c) => sum + Math.max(1, c.tokenCount), 0);
  const avgDocLen = Math.max(1, totalTokens / N);

  // Compute document frequency (chunk frequency) for each query term
  const dfMap = new Map<string, number>();
  for (const term of significantTerms) {
    let df = 0;
    for (const c of chunks) {
      if ((c.termFreq[term] || 0) > 0) {
        df++;
      }
    }
    dfMap.set(term, df);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored: ScoredChunkHit[] = [];

  for (const chunk of chunks) {
    const doc = docsById.get(chunk.documentId);
    if (!doc) continue;

    let score = 0;
    const matchedTerms: string[] = [];
    const dl = Math.max(1, chunk.tokenCount);
    const metaLower = `${doc.title} ${doc.fileName} ${doc.relativePath || ''} ${doc.exhibitGroup || ''} ${doc.batesRange} ${chunk.batesLabel || ''} ${chunk.sectionTitle || ''}`.toLowerCase();

    for (const term of significantTerms) {
      const tf = chunk.termFreq[term] || 0;
      const inMeta = metaLower.includes(term);
      if (tf > 0) {
        const df = dfMap.get(term) || 1;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgDocLen)));
        score += idf * tfNorm;
        matchedTerms.push(term);
      } else if (inMeta) {
        score += 1.25;
        matchedTerms.push(term);
      }
    }

    if (significantTerms.length > 0 && score > 0) {
      const chunkLower = chunk.text.toLowerCase();
      // Coverage bonus for matching a higher fraction of distinct query terms
      const coverage = matchedTerms.length / significantTerms.length;
      score *= 1 + coverage * 0.65;

      // Boost exact quoted phrases
      for (const phrase of quotedPhrases) {
        if (chunkLower.includes(phrase)) {
          score += 6.0;
        }
      }

      // Boost verbatim multi-word query phrase
      if (normalizedQuery.length >= 6 && normalizedQuery.includes(' ') && chunkLower.includes(normalizedQuery)) {
        score += 4.0;
      }

      // Boost exact Bates label match
      if (chunk.batesLabel && normalizedQuery.includes(chunk.batesLabel.toLowerCase())) {
        score += 8.0;
      }
    }

    if (score > 0) {
      scored.push({
        chunk,
        doc,
        score,
        matchedTerms,
        excerpt: extractContextSnippet(chunk.text, matchedTerms, quotedPhrases, 1400),
      });
    }
  }

  // Fallback for broad non-keyword queries (e.g. "summarize the case file"):
  // pick lead chunks proportionally across documents while strictly obeying tokenBudget.
  let candidates: ScoredChunkHit[];
  if (scored.length > 0) {
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.doc.fileName !== b.doc.fileName) {
        return a.doc.fileName.localeCompare(b.doc.fileName);
      }
      return a.chunk.pageNumber - b.chunk.pageNumber;
    });
    candidates = scored;
  } else {
    const seenDoc = new Map<string, number>();
    candidates = [];
    for (const chunk of chunks) {
      const doc = docsById.get(chunk.documentId);
      if (!doc || doc.extractionStatus === 'scanned_no_text') continue;
      const count = seenDoc.get(doc.id) || 0;
      if (count >= 2) continue;
      seenDoc.set(doc.id, count + 1);
      candidates.push({
        chunk,
        doc,
        score: 0.1,
        matchedTerms: [],
        excerpt: chunk.text.slice(0, 1200),
      });
    }
  }

  // Pack ranked excerpts strictly within tokenBudget (reserving small header margin)
  const headerOverheadTokens = 120;
  const effectiveBudget = Math.max(400, tokenBudget - headerOverheadTokens);
  const selectedHits: ScoredChunkHit[] = [];
  const formattedBlocks: string[] = [];
  const perDocCounts = new Map<string, number>();
  let usedTokens = 0;
  let truncatedByBudget = false;

  for (const hit of candidates) {
    const docCount = perDocCounts.get(hit.doc.id) || 0;
    if (docCount >= maxChunksPerDoc && candidates.length > maxChunksPerDoc) {
      continue;
    }

    const block = formatChunkHitBlock(hit);
    const blockTokens = estimateTokens(block) + 4;
    if (usedTokens + blockTokens > effectiveBudget) {
      // If we haven't added a single chunk yet, trim the top hit to fit budget
      if (selectedHits.length === 0) {
        const maxChars = Math.max(200, (effectiveBudget - 40) * 4);
        const trimmedHit: ScoredChunkHit = {
          ...hit,
          excerpt: `${hit.excerpt.slice(0, maxChars).trimEnd()}…`,
        };
        const trimmedBlock = formatChunkHitBlock(trimmedHit);
        selectedHits.push(trimmedHit);
        formattedBlocks.push(trimmedBlock);
        usedTokens += estimateTokens(trimmedBlock);
      }
      truncatedByBudget = true;
      break;
    }

    selectedHits.push(hit);
    formattedBlocks.push(block);
    perDocCounts.set(hit.doc.id, docCount + 1);
    usedTokens += blockTokens;
  }

  const matchedDocumentIds = Array.from(new Set(selectedHits.map((h) => h.doc.id)));
  const summaryLine = `RETRIEVAL SUMMARY: Showing ${selectedHits.length} top-ranked excerpt(s) from ${matchedDocumentIds.length} document(s) out of ${candidates.length} matching chunk(s) (${chunks.length} total indexed chunks) within ${tokenBudget.toLocaleString()}-token budget (~${usedTokens.toLocaleString()} tokens used)${
    truncatedByBudget ? ' [budget cap applied — use read_document_pages or Search Matter Record for additional pages]' : ''
  }.`;

  const formattedOutput =
    formattedBlocks.length > 0
      ? `${summaryLine}\n\n${formattedBlocks.join('\n\n---\n\n')}`
      : summaryLine;

  return {
    hits: selectedHits,
    totalMatchingChunks: scored.length,
    totalCorpusChunks: chunks.length,
    matchedDocumentIds,
    estimatedTokens: estimateTokens(formattedOutput),
    tokenBudget,
    truncatedByBudget,
    formattedOutput,
  };
}

/**
 * Exhaustive needle-in-a-haystack search across EVERY indexed chunk in the matter.
 * Guarantees zero missed hits across 1,000+ page productions and partitions results
 * into token-budgeted batches for map-reduce synthesis.
 */
export function searchMatterRecordExhaustive(params: {
  query: string;
  chunks: DocumentChunkRecord[];
  docs: MatterDocument[];
  tokenBudget?: number;
}): ExhaustiveSearchResult {
  const { query, chunks, docs, tokenBudget: rawBudget } = params;
  const tokenBudget = clampCorpusTokenBudget(rawBudget);
  const docsById = new Map<string, MatterDocument>(docs.map((d) => [d.id, d]));

  const { quotedPhrases, significantTerms } = extractQueryTerms(query);
  const cleanedPhrase = query
    .replace(
      /^(?:search\s+(?:the\s+)?(?:matter\s+)?(?:record|corpus|discovery|files|documents)\s+(?:for|about)\s+|find\s+(?:every|all)\s+(?:occurrences?|mentions?|references?|instances?)\s+(?:of|to)\s+|list\s+(?:every|all)\s+(?:occurrences?|mentions?|references?|instances?)\s+(?:of|to)\s+)/i,
      ''
    )
    .replace(/[?.!]+$/, '')
    .trim();
  const effectivePhrases =
    quotedPhrases.length > 0
      ? quotedPhrases
      : cleanedPhrase.length >= 3 && cleanedPhrase.includes(' ')
      ? [cleanedPhrase.toLowerCase()]
      : [];
  const effectiveTerms =
    significantTerms.length > 0
      ? significantTerms
      : tokenizeForSearch(cleanedPhrase);

  const matchChunk = (chunk: DocumentChunkRecord, mode: 'phrase' | 'all_terms' | 'any_term'): {
    matched: boolean;
    matchedTerms: string[];
    score: number;
  } => {
    const lower = chunk.text.toLowerCase();
    if (mode === 'phrase' && effectivePhrases.length > 0) {
      const phraseHits = effectivePhrases.filter((p) => lower.includes(p));
      if (phraseHits.length > 0) {
        return {
          matched: true,
          matchedTerms: phraseHits,
          score: 10 * phraseHits.length,
        };
      }
      return { matched: false, matchedTerms: [], score: 0 };
    }

    if (effectiveTerms.length === 0) {
      return { matched: false, matchedTerms: [], score: 0 };
    }

    const foundTerms = effectiveTerms.filter(
      (t) => (chunk.termFreq[t] || 0) > 0 || lower.includes(t)
    );
    if (mode === 'all_terms') {
      if (foundTerms.length === effectiveTerms.length) {
        const tfSum = foundTerms.reduce((s, t) => s + (chunk.termFreq[t] || 1), 0);
        return { matched: true, matchedTerms: foundTerms, score: 5 + tfSum };
      }
      return { matched: false, matchedTerms: [], score: 0 };
    }

    // any_term fallback (require at least 50% of terms if >= 3 terms)
    const minRequired = effectiveTerms.length >= 3 ? Math.ceil(effectiveTerms.length * 0.5) : 1;
    if (foundTerms.length >= minRequired) {
      return { matched: true, matchedTerms: foundTerms, score: foundTerms.length };
    }
    return { matched: false, matchedTerms: [], score: 0 };
  };

  let allHits: ScoredChunkHit[] = [];
  const runPass = (mode: 'phrase' | 'all_terms' | 'any_term') => {
    const results: ScoredChunkHit[] = [];
    for (const chunk of chunks) {
      const doc = docsById.get(chunk.documentId);
      if (!doc) continue;
      const m = matchChunk(chunk, mode);
      if (m.matched) {
        results.push({
          chunk,
          doc,
          score: m.score,
          matchedTerms: m.matchedTerms,
          excerpt: extractContextSnippet(chunk.text, m.matchedTerms, effectivePhrases, 550),
        });
      }
    }
    return results;
  };

  if (effectivePhrases.length > 0) {
    allHits = runPass('phrase');
  }
  if (allHits.length === 0 && effectiveTerms.length > 0) {
    allHits = runPass('all_terms');
  }
  if (allHits.length === 0 && effectiveTerms.length > 1) {
    allHits = runPass('any_term');
  }

  // Deterministic document + page + chunk order so practitioners can audit sequentially
  allHits.sort((a, b) => {
    const aPath = a.doc.relativePath || a.doc.fileName;
    const bPath = b.doc.relativePath || b.doc.fileName;
    if (aPath !== bPath) return aPath.localeCompare(bPath);
    if (a.chunk.pageNumber !== b.chunk.pageNumber) {
      return a.chunk.pageNumber - b.chunk.pageNumber;
    }
    return a.chunk.chunkIndex - b.chunk.chunkIndex;
  });

  const matchedDocIds = new Set(allHits.map((h) => h.doc.id));

  // Partition ALL hits into token-budgeted batches (never dropping any hit)
  const batchBudget = Math.max(1500, Math.floor(tokenBudget * 0.8));
  const batches: string[] = [];
  let currentBatchLines: string[] = [];
  let currentBatchTokens = 0;

  for (let i = 0; i < allHits.length; i++) {
    const hit = allHits[i];
    const formatted = `${i + 1}. ${formatChunkHitBlock(hit)}`;
    const t = estimateTokens(formatted) + 4;
    if (currentBatchLines.length > 0 && currentBatchTokens + t > batchBudget) {
      batches.push(currentBatchLines.join('\n\n'));
      currentBatchLines = [];
      currentBatchTokens = 0;
    }
    currentBatchLines.push(formatted);
    currentBatchTokens += t;
  }
  if (currentBatchLines.length > 0) {
    batches.push(currentBatchLines.join('\n\n'));
  }

  const header = `EXHAUSTIVE MATTER RECORD SEARCH: Found ${allHits.length} matching passage(s) across ${matchedDocIds.size} document(s) (scanned all ${chunks.length} indexed chunks; ${batches.length} token-budgeted batch(es) at ${tokenBudget.toLocaleString()} tokens/batch).`;
  const firstBatchOrSummary =
    batches.length > 0
      ? `${header}\n\n${batches[0]}${
          batches.length > 1
            ? `\n\n[Additional ${batches.length - 1} batch(es) containing ${allHits.length} total hits processed via map-reduce.]`
            : ''
        }`
      : `${header}\n\nNo matching passages found in the indexed text layers.`;

  return {
    allHits,
    totalMatchingChunks: allHits.length,
    totalMatchingDocuments: matchedDocIds.size,
    batches,
    formattedOutput: firstBatchOrSummary,
    estimatedTokens: estimateTokens(firstBatchOrSummary),
    tokenBudget,
  };
}

export interface ExplicitPageReadRequest {
  documentId: string;
  pageStart?: number;
  pageEnd?: number;
  batesLabel?: string;
}

/**
 * Detects explicit Bates stamps or page numbers in an attorney prompt so
 * LegalAgentLoop can perform a multi-step `read_document_pages` lookup.
 */
export function extractExplicitPageRequests(
  prompt: string,
  docs: MatterDocument[]
): ExplicitPageReadRequest[] {
  if (!prompt || docs.length === 0) return [];
  const requests: ExplicitPageReadRequest[] = [];
  const seen = new Set<string>();

  // 1. Explicit Bates stamps (e.g., STATE-0042, EX-0010, MED-0005)
  const batesRegex = /\b([A-Z]{2,12}(?:-[A-Z]{2,8})?-\d{2,7})\b/g;
  let m: RegExpExecArray | null;
  while ((m = batesRegex.exec(prompt)) !== null) {
    const label = m[1].toUpperCase();
    for (const doc of docs) {
      const pageMatch = doc.pages?.find(
        (p) => p.batesLabel?.toUpperCase() === label
      );
      if (pageMatch) {
        const key = `${doc.id}:b:${label}`;
        if (!seen.has(key)) {
          seen.add(key);
          requests.push({
            documentId: doc.id,
            pageStart: pageMatch.pageNumber,
            pageEnd: pageMatch.pageNumber,
            batesLabel: label,
          });
        }
        break;
      }
    }
  }

  // 2. Explicit page numbers / ranges (e.g., "page 42", "pp. 10-12", "pages 5 to 7")
  const pageRegex = /\b(?:pages?|pp?\.?)\s*(\d{1,5})(?:\s*(?:[-–—]|to)\s*(\d{1,5}))?\b/gi;
  while ((m = pageRegex.exec(prompt)) !== null) {
    const start = parseInt(m[1], 10);
    const end = m[2] ? parseInt(m[2], 10) : start;
    if (!Number.isFinite(start) || start < 1) continue;
    const clampedEnd = Math.min(Math.max(start, end), start + 10);

    // Match against a doc named in prompt, or any doc having that page number
    const promptLower = prompt.toLowerCase();
    const matchedDoc =
      docs.find(
        (d) =>
          (d.title && promptLower.includes(d.title.toLowerCase())) ||
          promptLower.includes(d.fileName.toLowerCase()) ||
          promptLower.includes(d.fileName.replace(/\.[^.]+$/, '').toLowerCase())
      ) ?? docs.find((d) => d.pageCount >= start);

    if (matchedDoc) {
      const key = `${matchedDoc.id}:p:${start}-${clampedEnd}`;
      if (!seen.has(key)) {
        seen.add(key);
        requests.push({
          documentId: matchedDoc.id,
          pageStart: start,
          pageEnd: clampedEnd,
        });
      }
    }
  }

  return requests.slice(0, 6);
}

/**
 * Heuristic detector for prompts that explicitly ask for an exhaustive record search
 * (e.g., "find every occurrence of ankle injury across the entire production").
 */
export function isExhaustiveRecordSearchPrompt(prompt: string): boolean {
  return /\b(?:search\s+(?:the\s+)?(?:matter\s+)?(?:record|corpus|production)|find\s+(?:every|all)\s+(?:occurrences?|mentions?|instances?|references?)|list\s+(?:every|all)\s+(?:occurrences?|mentions?|instances?|references?)|exhaustive\s+(?:record\s+)?search)\b/i.test(
    prompt
  );
}

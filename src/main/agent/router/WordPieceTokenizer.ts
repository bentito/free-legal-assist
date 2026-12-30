import fs from 'node:fs';

export interface TokenizerChunk {
  inputIds: number[];
  attentionMask: number[];
  tokenTypeIds: number[];
  /** Exact [start, end) character offsets in the original unmodified string; [0,0] for special tokens. */
  offsets: Array<[number, number]>;
}

interface RawTokenizerJson {
  normalizer?: {
    lowercase?: boolean;
    strip_accents?: boolean | null;
  };
  model?: {
    vocab?: Record<string, number>;
    unk_token?: string;
    continuing_subword_prefix?: string;
    max_input_chars_per_word?: number;
  };
  added_tokens?: Array<{ id: number; content: string }>;
}

const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

function isPunctuation(ch: string): boolean {
  if (ASCII_PUNCT_RE.test(ch)) return true;
  return /\p{P}/u.test(ch);
}

function isWhitespace(ch: string): boolean {
  return /\s/u.test(ch);
}

function isCjkChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

/**
 * Pure TypeScript BERT WordPiece tokenizer matching HuggingFace `tokenizer.json`
 * while preserving exact `[start, end)` character offsets into the original input text.
 */
export class WordPieceTokenizer {
  private vocab: Map<string, number>;
  private lowercase: boolean;
  private stripAccents: boolean;
  private unkTokenId: number;
  private clsTokenId: number;
  private sepTokenId: number;
  private continuingPrefix: string;
  private maxInputCharsPerWord: number;

  constructor(tokenizerJsonPath: string) {
    const raw = JSON.parse(fs.readFileSync(tokenizerJsonPath, 'utf8')) as RawTokenizerJson;
    if (!raw.model?.vocab) {
      throw new Error(`Invalid tokenizer.json at ${tokenizerJsonPath}: missing model.vocab`);
    }
    this.vocab = new Map(Object.entries(raw.model.vocab));
    this.lowercase = raw.normalizer?.lowercase !== false;
    this.stripAccents = raw.normalizer?.strip_accents ?? this.lowercase;
    this.continuingPrefix = raw.model.continuing_subword_prefix || '##';
    this.maxInputCharsPerWord = raw.model.max_input_chars_per_word || 100;

    const unkToken = raw.model.unk_token || '[UNK]';
    this.unkTokenId = this.vocab.get(unkToken) ?? 100;
    this.clsTokenId = this.vocab.get('[CLS]') ?? 101;
    this.sepTokenId = this.vocab.get('[SEP]') ?? 102;
  }

  private preTokenize(text: string): Array<{ word: string; start: number; end: number }> {
    const tokens: Array<{ word: string; start: number; end: number }> = [];
    let i = 0;
    const len = text.length;

    while (i < len) {
      const ch = text[i];
      if (isWhitespace(ch)) {
        i++;
        continue;
      }

      const cp = text.codePointAt(i) ?? 0;
      const charLen = cp > 0xffff ? 2 : 1;

      if (isPunctuation(ch) || isCjkChar(cp)) {
        tokens.push({ word: text.slice(i, i + charLen), start: i, end: i + charLen });
        i += charLen;
        continue;
      }

      const start = i;
      i += charLen;
      while (i < len) {
        const nextCh = text[i];
        if (isWhitespace(nextCh) || isPunctuation(nextCh)) break;
        const nextCp = text.codePointAt(i) ?? 0;
        if (isCjkChar(nextCp)) break;
        i += nextCp > 0xffff ? 2 : 1;
      }
      tokens.push({ word: text.slice(start, i), start, end: i });
    }

    return tokens;
  }

  private wordPieceTokenize(
    rawWord: string,
    origStart: number,
    origEnd: number
  ): Array<{ id: number; start: number; end: number }> {
    const normChars: string[] = [];
    const charStarts: number[] = [];
    const charEnds: number[] = [];

    for (let i = 0; i < rawWord.length; ) {
      const cp = rawWord.codePointAt(i) ?? 0;
      const charLen = cp > 0xffff ? 2 : 1;
      let piece = rawWord.slice(i, i + charLen);
      if (this.lowercase) {
        piece = piece.toLowerCase();
      }
      if (this.stripAccents) {
        piece = piece.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      }
      for (let j = 0; j < piece.length; j++) {
        normChars.push(piece[j]);
        charStarts.push(origStart + i);
        charEnds.push(origStart + i + charLen);
      }
      i += charLen;
    }

    const normalized = normChars.join('');
    if (normalized.length === 0) return [];
    if (normalized.length > this.maxInputCharsPerWord) {
      return [{ id: this.unkTokenId, start: origStart, end: origEnd }];
    }

    const subTokens: Array<{ id: number; start: number; end: number }> = [];
    let start = 0;
    while (start < normalized.length) {
      let end = normalized.length;
      let foundId: number | undefined;
      while (start < end) {
        const slice = normalized.slice(start, end);
        const candidate = start > 0 ? `${this.continuingPrefix}${slice}` : slice;
        const id = this.vocab.get(candidate);
        if (id !== undefined) {
          foundId = id;
          break;
        }
        end -= 1;
      }

      if (foundId === undefined) {
        return [{ id: this.unkTokenId, start: origStart, end: origEnd }];
      }

      subTokens.push({
        id: foundId,
        start: charStarts[start],
        end: charEnds[end - 1],
      });
      start = end;
    }

    return subTokens;
  }

  /**
   * Tokenizes text into overlapping BERT windows (`maxSeqLen` including [CLS]/[SEP]).
   */
  public encodeChunks(
    text: string,
    maxSeqLen = 512,
    stride = 64
  ): TokenizerChunk[] {
    if (!text) return [];

    const preTokens = this.preTokenize(text);
    const flatTokens: Array<{ id: number; start: number; end: number }> = [];

    for (const pt of preTokens) {
      const pieces = this.wordPieceTokenize(pt.word, pt.start, pt.end);
      for (const piece of pieces) {
        flatTokens.push(piece);
      }
    }

    if (flatTokens.length === 0) return [];

    const contentLimit = Math.max(8, maxSeqLen - 2);
    const step = Math.max(1, contentLimit - Math.min(stride, Math.floor(contentLimit / 2)));
    const chunks: TokenizerChunk[] = [];

    for (let cursor = 0; cursor < flatTokens.length; cursor += step) {
      const slice = flatTokens.slice(cursor, cursor + contentLimit);
      const inputIds = [this.clsTokenId, ...slice.map((t) => t.id), this.sepTokenId];
      const attentionMask = new Array<number>(inputIds.length).fill(1);
      const tokenTypeIds = new Array<number>(inputIds.length).fill(0);
      const offsets: Array<[number, number]> = [
        [0, 0],
        ...slice.map((t) => [t.start, t.end] as [number, number]),
        [0, 0],
      ];

      chunks.push({ inputIds, attentionMask, tokenTypeIds, offsets });
      if (cursor + contentLimit >= flatTokens.length) break;
    }

    return chunks;
  }
}

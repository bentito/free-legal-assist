import {
  ConfidentialEntityCategory,
  Matter,
  PiiMaskingAudit,
  PiiRedactedEntry,
} from '../../../shared/types';
import { SecretEncryptor } from '../../db/database';
import { LEGAL_CITATION_REGEXES } from './OnnxPiiClassifier';

export type VaultEntityCategory =
  | ConfidentialEntityCategory
  | 'FOLDER_PATH'
  | 'DOCUMENT_FILENAME'
  | 'BATES_PREFIX'
  | 'SSN'
  | 'DOB'
  | 'PHONE'
  | 'EMAIL'
  | 'ADDRESS'
  | 'DRIVER_LICENSE'
  | 'FINANCIAL_ACCOUNT';

export interface MatterRosterEntity {
  name: string;
  category: VaultEntityCategory;
  tokenPrefix: string;
}

const GENERIC_BATES_TOKENS = new Set([
  'EX', 'DOC', 'STATE', 'DEF', 'PLF', 'AUTH', 'WP', 'BATES', 'REC',
  'TR', 'DEP', 'BWC', 'AFF', 'EXH', 'MOT', 'VT', 'TN', 'DE', 'NY',
  'CA', 'US', 'TX', 'FL', 'FED',
]);

const STOPWORD_PARTS = new Set([
  'and', 'the', 'von', 'del', 'van', 'llc', 'inc', 'corp', 'ltd', 'llp',
  'client', 'defendant', 'plaintiff', 'state', 'people', 'commonwealth',
  'united', 'states', 'company', 'group', 'associates',
]);

export class PiiScrubberVault {
  private pseudonymToOriginal = new Map<string, string>();
  private originalToPseudonym = new Map<string, string>();
  private pseudonymToCategory = new Map<string, string>();
  private categoryCounts: Record<string, number> = {};
  private tokenIndexCounters: Record<string, number> = {};
  private caseInsensitiveOriginals = new Set<string>();
  private allowlistedValues = new Set<string>();
  private batesPrefixToAlias = new Map<string, string>();
  private aliasToBatesPrefix = new Map<string, string>();
  private canonicalSensitiveValues = new Set<string>();

  constructor(private encryptor?: SecretEncryptor) {}

  public static tokenPrefixForCategory(category: string): string {
    switch (category) {
      case 'CLIENT_NAME':
        return 'CLIENT_DEFENDANT';
      case 'OPPOSING_PARTY':
        return 'OPPOSING_PARTY';
      case 'WITNESS_NAME':
        return 'FACT_WITNESS';
      case 'OFFICER_NAME':
        return 'LAW_ENFORCEMENT_WITNESS';
      case 'JUDGE_NAME':
        return 'JUDICIAL_OFFICER';
      case 'ORGANIZATION':
        return 'CONFIDENTIAL_ORG';
      case 'LOCATION':
        return 'LOCATION_REDACTED';
      case 'DATE':
        return 'DATE_REDACTED';
      case 'FINANCIAL':
        return 'AMOUNT_REDACTED';
      case 'DOCKET_ID':
        return 'DOCKET_ID';
      case 'FOLDER_PATH':
        return 'MATTER_WORKSPACE';
      case 'DOCUMENT_FILENAME':
        return 'EXHIBIT_FILE';
      case 'BATES_PREFIX':
        return 'BATES';
      case 'CONFIDENTIAL_TERM':
        return 'CONFIDENTIAL_TERM';
      default:
        return 'CONFIDENTIAL_TERM';
    }
  }

  public static formatCategoryLabel(category: string): string {
    switch (category) {
      case 'CLIENT_NAME':
        return 'Client / Party Name';
      case 'OPPOSING_PARTY':
        return 'Opposing Party';
      case 'DOCKET_ID':
        return 'Docket / Case Number';
      case 'OFFICER_NAME':
        return 'Law Enforcement Witness';
      case 'JUDGE_NAME':
        return 'Judicial Officer';
      case 'WITNESS_NAME':
        return 'Fact Witness / Person';
      case 'ORGANIZATION':
        return 'Confidential Organization';
      case 'LOCATION':
        return 'Location / Municipality';
      case 'DATE':
        return 'Case Calendar Date';
      case 'FINANCIAL':
        return 'Dollar Amount / Financial ID';
      case 'FOLDER_PATH':
        return 'Local Workspace Path';
      case 'DOCUMENT_FILENAME':
        return 'Exhibit Filename';
      case 'BATES_PREFIX':
        return 'Custom Bates Prefix';
      case 'CONFIDENTIAL_TERM':
        return 'Confidential Matter Term';
      case 'SSN':
        return 'Social Security / Tax ID';
      case 'DOB':
        return 'Date of Birth';
      case 'PHONE':
        return 'Telephone Number';
      case 'EMAIL':
        return 'Email Address';
      case 'ADDRESS':
        return 'Street Address';
      case 'DRIVER_LICENSE':
        return 'Driver License Number';
      case 'FINANCIAL_ACCOUNT':
        return 'Financial Account Number';
      default:
        return 'Confidential Identifier';
    }
  }

  private isAllowlisted(value: string): boolean {
    const normalized = value.trim().replace(/\.+$/, '').toLowerCase();
    return this.allowlistedValues.has(normalized);
  }

  private purgeAllowlistedFromVault(normalized: string): void {
    const tokensToPurge = new Set<string>();
    for (const [orig, tok] of this.originalToPseudonym.entries()) {
      const origNorm = orig.trim().replace(/\.+$/, '').toLowerCase();
      if (origNorm === normalized) {
        tokensToPurge.add(tok);
      }
    }

    if (tokensToPurge.size > 0) {
      for (const [orig, tok] of Array.from(this.originalToPseudonym.entries())) {
        if (tokensToPurge.has(tok)) {
          this.originalToPseudonym.delete(orig);
          this.canonicalSensitiveValues.delete(orig);
          this.caseInsensitiveOriginals.delete(orig);
        }
      }
      for (const tok of tokensToPurge) {
        this.pseudonymToOriginal.delete(tok);
        this.pseudonymToCategory.delete(tok);
      }
    }

    for (const [prefix, alias] of Array.from(this.batesPrefixToAlias.entries())) {
      const pLower = prefix.toLowerCase();
      if (
        pLower === normalized ||
        `[${pLower}-` === normalized ||
        `[${pLower}-####]` === normalized
      ) {
        this.batesPrefixToAlias.delete(prefix);
        this.aliasToBatesPrefix.delete(alias);
        this.pseudonymToOriginal.delete(`[${alias}-`);
        this.pseudonymToCategory.delete(`[${alias}-`);
        for (const sensitive of Array.from(this.canonicalSensitiveValues)) {
          const sLower = sensitive.toLowerCase();
          if (sLower.startsWith(`${pLower}-`) || sLower.startsWith(`[${pLower}-`)) {
            this.canonicalSensitiveValues.delete(sensitive);
          }
        }
      }
    }
  }

  public registerAllowlist(values: string[]): void {
    for (const value of values) {
      const normalized = (value || '').trim().replace(/\.+$/, '').toLowerCase();
      if (!normalized) continue;
      this.allowlistedValues.add(normalized);
      this.purgeAllowlistedFromVault(normalized);
    }
  }

  private isGenericBatesPrefix(prefix: string): boolean {
    if (/^BATES_\d+$/.test(prefix)) return true;
    const parts = prefix.split(/[_-]+/).filter(Boolean);
    return parts.length > 0 && parts.every((p) => GENERIC_BATES_TOKENS.has(p));
  }

  /**
   * Shields H:M:S timestamps, generic Bates stamps, and multi-jurisdiction legal citations
   * with temporary safe tokens so regexes and roster replacements never corrupt legal authorities.
   * Custom non-generic Bates prefixes (e.g. [THORNE-0014]) are pseudonymized to [BATES_1-0014]
   * and restored locally on rehydration.
   */
  private shieldProtectedEntities(input: string): {
    shieldedText: string;
    restore: (text: string) => string;
  } {
    const shields: string[] = [];
    const replaceWithShield = (match: string): string => {
      const idx = shields.length;
      shields.push(match);
      return `__LEX_SHIELD_${idx}__`;
    };

    let processed = input;

    // 1. Handle Bates stamps: keep generic prefixes verbatim, pseudonymize party-identifying prefixes
    const batesRegex = /\[([A-Z0-9_-]+)-(\d{3,6})\]/g;
    processed = processed.replace(batesRegex, (full, prefix: string, num: string) => {
      if (this.isGenericBatesPrefix(prefix)) {
        return replaceWithShield(full);
      }
      if (this.isAllowlisted(prefix) || this.isAllowlisted(full)) {
        return replaceWithShield(full);
      }
      let alias = this.batesPrefixToAlias.get(prefix);
      if (!alias) {
        const count = (this.tokenIndexCounters['BATES'] || 0) + 1;
        this.tokenIndexCounters['BATES'] = count;
        alias = `BATES_${count}`;
        this.batesPrefixToAlias.set(prefix, alias);
        this.aliasToBatesPrefix.set(alias, prefix);
        this.pseudonymToOriginal.set(`[${alias}-`, `[${prefix}-`);
        this.pseudonymToCategory.set(`[${alias}-`, 'BATES_PREFIX');
        this.categoryCounts['BATES_PREFIX'] = (this.categoryCounts['BATES_PREFIX'] || 0) + 1;
      }
      this.canonicalSensitiveValues.add(full);
      this.canonicalSensitiveValues.add(`${prefix}-${num}`);
      return replaceWithShield(`[${alias}-${num}]`);
    });

    // 1b. Also alias any unbracketed occurrences of already-known custom Bates prefixes (e.g. "Bates Range: VANCE-0014")
    for (const [prefix, alias] of this.batesPrefixToAlias.entries()) {
      if (this.isAllowlisted(prefix)) continue;
      const bareBatesRe = new RegExp(`(?<![A-Za-z0-9_\\[])${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d{3,6})(?![A-Za-z0-9])`, 'g');
      processed = processed.replace(bareBatesRe, (_m, num: string) =>
        replaceWithShield(`${alias}-${num}`)
      );
    }

    // 2. Preserve H:M:S timestamps verbatim (explicitly untouched)
    const timestampRegex = /\b(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d\b/g;
    processed = processed.replace(timestampRegex, replaceWithShield);

    // 3. Shield legal citations across federal, Vermont, and regional reporters + cited precedent names
    for (const regex of LEGAL_CITATION_REGEXES) {
      const cloned = new RegExp(regex.source, regex.flags);
      processed = processed.replace(cloned, replaceWithShield);
    }

    const precedentRegex =
      /\b(?:State v\. (?:Sprague|Bauder|Savva|Oakes|Cunningham|Lussier|Caron|Melo)|Terry v\. Ohio|Miranda v\. Arizona|Abry Partners V, L\.P\. v\. F & W Acquisition LLC|Express Scripts, Inc\. v\. Bracket Holdings Corp\.)\b/g;
    processed = processed.replace(precedentRegex, replaceWithShield);

    const restore = (text: string): string => {
      let restored = text;
      for (let i = 0; i < shields.length; i++) {
        restored = restored.split(`__LEX_SHIELD_${i}__`).join(shields[i]);
      }
      return restored;
    };

    return { shieldedText: processed, restore };
  }

  private registerMapping(
    original: string,
    category: string,
    tokenPrefix: string,
    isCanonicalSensitive = true
  ): string {
    const trimmed = original.trim();
    if (!trimmed || trimmed.length < 2) return original;
    if (this.isAllowlisted(trimmed)) return original;

    if (this.originalToPseudonym.has(trimmed)) {
      return this.originalToPseudonym.get(trimmed)!;
    }

    const currentCount = (this.tokenIndexCounters[tokenPrefix] || 0) + 1;
    this.tokenIndexCounters[tokenPrefix] = currentCount;
    const pseudonym = `[${tokenPrefix}_${currentCount}]`;

    this.originalToPseudonym.set(trimmed, pseudonym);
    this.pseudonymToOriginal.set(pseudonym, trimmed);
    this.pseudonymToCategory.set(pseudonym, category);
    if (isCanonicalSensitive) {
      this.canonicalSensitiveValues.add(trimmed);
    }

    this.categoryCounts[category] = (this.categoryCounts[category] || 0) + 1;
    return pseudonym;
  }

  /**
   * Registers local exhibit filenames so names embedded in files (e.g. `Evelyn_Vance_Demand.docx`)
   * never leak to cloud models or critics.
   */
  public registerDocumentFilenames(fileNames: string[]): void {
    for (const fileName of fileNames) {
      const trimmed = (fileName || '').trim();
      if (!trimmed || trimmed.length < 4) continue;
      if (this.isAllowlisted(trimmed)) continue;
      this.registerMapping(trimmed, 'DOCUMENT_FILENAME', 'EXHIBIT_FILE', true);
    }
  }

  /**
   * Pre-registers active Matter roster entities (client name, docket ID, workspace path,
   * caption opposing parties, custom always-redact terms, allowlisted terms, and extra entities).
   */
  public registerMatterRoster(matter: Matter, extraRoster: MatterRosterEntity[] = []): void {
    // 0. Register explicit allowlist entries FIRST so they are never masked (and purge any persisted mappings)
    const allowNames = (matter.confidentialEntities || [])
      .filter((entry) => entry.mode === 'allow' && entry.name?.trim())
      .map((entry) => entry.name);
    if (allowNames.length > 0) {
      this.registerAllowlist(allowNames);
    }

    // 1. Client name
    const trimmedClient = matter.clientName?.trim() || '';
    if (
      trimmedClient &&
      trimmedClient.toLowerCase() !== 'client' &&
      !this.isAllowlisted(trimmedClient)
    ) {
      const clientTok = this.registerMapping(
        trimmedClient,
        'CLIENT_NAME',
        'CLIENT_DEFENDANT',
        true
      );
      const upperFull = trimmedClient.toUpperCase();
      if (upperFull.length > 2) {
        this.originalToPseudonym.set(upperFull, clientTok);
      }
      if (trimmedClient.length >= 4) {
        this.caseInsensitiveOriginals.add(trimmedClient);
      }
      const parts = trimmedClient.split(/\s+/);
      if (parts.length > 1) {
        for (const part of parts) {
          if (
            part.length > 2 &&
            !STOPWORD_PARTS.has(part.toLowerCase()) &&
            !this.isAllowlisted(part)
          ) {
            this.originalToPseudonym.set(part, clientTok);
            if (part.length >= 4) {
              this.caseInsensitiveOriginals.add(part);
            }
            this.canonicalSensitiveValues.add(part);
          }
        }
      }
    }

    // 2. Docket ID / Matter Number
    if (matter.matterNumber && !this.isAllowlisted(matter.matterNumber)) {
      this.registerMapping(matter.matterNumber, 'DOCKET_ID', 'DOCKET_ID', true);
      const rootDocket = matter.matterNumber.replace(/-[A-Z]{2,3}$/, '');
      if (rootDocket !== matter.matterNumber && rootDocket.length >= 6) {
        const existingDocketToken = this.originalToPseudonym.get(matter.matterNumber)!;
        this.originalToPseudonym.set(rootDocket, existingDocketToken);
        this.canonicalSensitiveValues.add(rootDocket);
      }
    }

    // 3. Local workspace folder path (prevents leaking OS usernames & client-named directories)
    const trimmedFolder = matter.folderPath?.trim() || '';
    if (trimmedFolder.length > 2 && !this.isAllowlisted(trimmedFolder)) {
      this.registerMapping(trimmedFolder, 'FOLDER_PATH', 'MATTER_WORKSPACE', true);
    }

    // 4. Custom & auto-scanned matter confidential entities (mode !== 'allow')
    const combinedExtra: MatterRosterEntity[] = [
      ...(matter.confidentialEntities || [])
        .filter((entity) => entity.mode !== 'allow')
        .map((entity) => ({
          name: entity.name,
          category: entity.category,
          tokenPrefix: PiiScrubberVault.tokenPrefixForCategory(entity.category),
        })),
      ...extraRoster,
    ];

    for (const entity of combinedExtra) {
      const trimmedName = entity.name?.trim() || '';
      if (trimmedName.length < 2 || this.isAllowlisted(trimmedName)) continue;

      const tok = this.registerMapping(trimmedName, entity.category, entity.tokenPrefix, true);
      const upperName = trimmedName.toUpperCase();
      if (upperName.length > 2 && !this.originalToPseudonym.has(upperName)) {
        this.originalToPseudonym.set(upperName, tok);
      }
      if (trimmedName.length >= 4) {
        this.caseInsensitiveOriginals.add(trimmedName);
      } else if (
        trimmedName.length >= 3 &&
        (entity.category === 'OPPOSING_PARTY' ||
          entity.category === 'ORGANIZATION' ||
          entity.category === 'CONFIDENTIAL_TERM' ||
          entity.category === 'LOCATION')
      ) {
        this.caseInsensitiveOriginals.add(trimmedName);
      }

      // Multi-word titled names -> also map short "<Title> <LastName>" to the same tag
      const words = trimmedName.split(/\s+/);
      if (
        words.length >= 3 &&
        (entity.category === 'OFFICER_NAME' ||
          entity.category === 'JUDGE_NAME' ||
          entity.category === 'WITNESS_NAME' ||
          entity.category === 'OPPOSING_PARTY')
      ) {
        const shortTitleName = `${words[0]} ${words[words.length - 1]}`;
        if (!this.originalToPseudonym.has(shortTitleName)) {
          this.originalToPseudonym.set(shortTitleName, tok);
        }
      }
    }
  }

  public getAllowlistSet(): Set<string> {
    return new Set(this.allowlistedValues);
  }

  /**
   * Scrubs PII and mosaic re-identification fingerprints from legal text while strictly
   * preserving H:M:S timestamps, generic Bates stamps, and multi-jurisdiction legal citations.
   */
  public scrub(text: string): { scrubbedText: string; audit: PiiMaskingAudit } {
    if (!text || text.trim().length === 0) {
      return {
        scrubbedText: text,
        audit: {
          entitiesDetectedCount: 0,
          categories: {},
          tokensMasked: [],
          rehydrationSuccessful: true,
        },
      };
    }

    // 1. Shield H:M:S timestamps, generic Bates stamps, pseudonymized custom Bates stamps, and legal citations
    const { shieldedText, restore } = this.shieldProtectedEntities(text);
    let working = shieldedText;

    // 1b. Redact email addresses BEFORE roster word replacement so client names inside emails
    // (e.g. `marcus.thorne@example.com`) become `[EMAIL_REDACTED_#]` instead of partial tokens.
    working = working.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, (match) =>
      this.registerMapping(match, 'EMAIL', 'EMAIL_REDACTED')
    );

    // 2. Stage A1: Replace registered matter roster & ONNX-discovered entities (longest first)
    const sortedRoster = Array.from(this.originalToPseudonym.entries()).sort(
      (a, b) => b[0].length - a[0].length
    );

    for (const [orig, token] of sortedRoster) {
      if (this.isAllowlisted(orig)) continue;
      const escaped = orig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const flags = this.caseInsensitiveOriginals.has(orig) ? 'giu' : 'gu';
      const wordBoundaryRegex = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, flags);
      working = working.replace(wordBoundaryRegex, token);
    }

    // 3. Stage A2: Structured & anti-mosaic regex scrubbers
    // Also alias any unbracketed custom Bates references discovered via `Bates Range: PREFIX-NNNN`
    working = working.replace(
      /\b(Bates(?:\s+Range)?[:\s]+)([A-Z][A-Z0-9_-]{2,18})-(\d{3,6})\b/gi,
      (full, label: string, prefix: string, num: string) => {
        const upperPrefix = prefix.toUpperCase();
        if (this.isGenericBatesPrefix(upperPrefix) || this.isAllowlisted(prefix)) {
          return full;
        }
        let alias = this.batesPrefixToAlias.get(upperPrefix);
        if (!alias) {
          const count = (this.tokenIndexCounters['BATES'] || 0) + 1;
          this.tokenIndexCounters['BATES'] = count;
          alias = `BATES_${count}`;
          this.batesPrefixToAlias.set(upperPrefix, alias);
          this.aliasToBatesPrefix.set(alias, upperPrefix);
          this.pseudonymToOriginal.set(`[${alias}-`, `[${upperPrefix}-`);
          this.pseudonymToCategory.set(`[${alias}-`, 'BATES_PREFIX');
          this.categoryCounts['BATES_PREFIX'] = (this.categoryCounts['BATES_PREFIX'] || 0) + 1;
        }
        this.canonicalSensitiveValues.add(`${upperPrefix}-${num}`);
        return `${label}${alias}-${num}`;
      }
    );

    // Also replace any remaining unbracketed occurrence of an aliased custom Bates prefix
    for (const [prefix, alias] of this.batesPrefixToAlias.entries()) {
      if (this.isAllowlisted(prefix)) continue;
      const bareBatesRe = new RegExp(
        `(?<![A-Za-z0-9_\\[])${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d{3,6})(?![A-Za-z0-9])`,
        'g'
      );
      working = working.replace(bareBatesRe, `${alias}-$1`);
    }

    // SSN / Tax ID
    working = working.replace(/\b\d{3}-\d{2}-\d{4}\b/g, (match) =>
      this.registerMapping(match, 'SSN', 'SSN_REDACTED')
    );

    // Phone Numbers
    working = working.replace(/(?<![A-Za-z0-9])(?:\+?1[-.\s])?(?:\(\d{3}\)[-.\s]?\d{3}[-.\s]\d{4}|\d{3}[-.\s]\d{3}[-.\s]\d{4})(?![A-Za-z0-9])/g, (match) =>
      this.registerMapping(match, 'PHONE', 'PHONE_REDACTED')
    );

    // Explicit Dates of Birth
    working = working.replace(
      /\b(?:DOB|Date of Birth|born|birthdate)[:\s]+(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/gi,
      (full, dateMatch: string) => {
        if (this.isAllowlisted(dateMatch)) return full;
        const token = this.registerMapping(dateMatch, 'DOB', 'DOB_REDACTED');
        return full.replace(dateMatch, token);
      }
    );
    working = working.replace(
      /\b(?:born|birthdate)[:\s]+([A-Za-z]+\s+\d{1,2},\s+\d{4})\b/gi,
      (full, dateMatch: string) => {
        if (this.isAllowlisted(dateMatch)) return full;
        const token = this.registerMapping(dateMatch, 'DOB', 'DOB_REDACTED');
        return full.replace(dateMatch, token);
      }
    );

    // Driver's License Numbers
    working = working.replace(
      /\b(?:DL|Driver'?s License)[:#\s]+([A-Z0-9]{6,12})\b/gi,
      (full, dlMatch: string) => {
        if (!/\d/.test(dlMatch) || this.isAllowlisted(dlMatch)) return full;
        const token = this.registerMapping(dlMatch, 'DRIVER_LICENSE', 'DL_NUMBER');
        return full.replace(dlMatch, token);
      }
    );

    // Medical / Policy / Claim / Invoice IDs
    working = working.replace(
      /\b(?:MRN|Medical Record|Policy|Claim|Invoice|Case File)[:#\s]+([A-Z0-9-]{5,18})\b/gi,
      (full, idMatch: string) => {
        if (!/\d/.test(idMatch) || this.isAllowlisted(idMatch)) return full;
        const token = this.registerMapping(idMatch, 'CONFIDENTIAL_TERM', 'RECORD_ID');
        return full.replace(idMatch, token);
      }
    );

    // Physical Street Addresses
    working = working.replace(
      /\b\d{1,5}\s+[A-Z][a-zA-Z0-9\s.,]+(?:Street|St\.|St|Avenue|Ave\.|Ave|Road|Rd\.|Rd|Boulevard|Blvd\.|Blvd|Lane|Ln\.|Ln|Drive|Dr\.|Dr|Way|Court|Ct\.)\b/g,
      (match) => this.registerMapping(match, 'ADDRESS', 'ADDRESS_REDACTED')
    );

    // Financial accounts & Credit Card numbers
    working = working.replace(/\b(?:\d{4}[-\s]?){3}\d{4}\b/g, (match) =>
      this.registerMapping(match, 'FINANCIAL_ACCOUNT', 'ACCOUNT_REDACTED')
    );
    working = working.replace(
      /\b(?:Account|Acct)[:#\s]+(\d{8,16})\b/gi,
      (full, acctMatch: string) => {
        if (this.isAllowlisted(acctMatch)) return full;
        const token = this.registerMapping(acctMatch, 'FINANCIAL_ACCOUNT', 'ACCOUNT_REDACTED');
        return full.replace(acctMatch, token);
      }
    );

    // Exact non-statutory dollar amounts (e.g. $418,732.19, $12,500, $7500, $95.00)
    working = working.replace(/\$\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\$\d{4,}(?:\.\d{2})?\b|\$\d+\.\d{2}\b/g, (match) => {
      if (this.isAllowlisted(match)) return match;
      return this.registerMapping(match, 'FINANCIAL', 'AMOUNT_REDACTED');
    });

    // Specific identifying calendar dates (outside shielded citations; NEVER touches H:M:S timestamps)
    working = working.replace(
      /\b(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.|Feb\.|Mar\.|Apr\.|Aug\.|Sept\.|Sep\.|Oct\.|Nov\.|Dec\.)\s+\d{1,2},?\s+\d{4}\b|\b\d{4}-\d{2}-\d{2}\b|\b(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\/(?:19|20)\d{2}\b/g,
      (match) => {
        if (this.isAllowlisted(match)) return match;
        return this.registerMapping(match, 'DATE', 'DATE_REDACTED');
      }
    );

    // 4. Restore shielded citations, H:M:S timestamps, generic Bates stamps, and aliased custom Bates stamps
    const scrubbedText = restore(working);

    // 5. Build audit report
    const activeEntries = this.collectActiveEntries(scrubbedText);
    const tokensMasked = activeEntries.map((e) => e.placeholder);
    const testRehydration = this.rehydrate(scrubbedText);
    const rehydrationSuccessful =
      activeEntries.length === 0 ||
      activeEntries.every((e) => testRehydration.includes(e.localValue));

    return {
      scrubbedText,
      audit: {
        entitiesDetectedCount: activeEntries.length,
        categories: { ...this.categoryCounts },
        tokensMasked,
        rehydrationSuccessful,
        redactedEntries: activeEntries,
        scrubbedPromptPreview: scrubbedText.slice(0, 600),
      },
    };
  }

  private collectActiveEntries(combinedScrubbed: string): PiiRedactedEntry[] {
    const entries: PiiRedactedEntry[] = [];
    for (const [tok, orig] of this.pseudonymToOriginal.entries()) {
      if (tok.startsWith('[BATES_') && tok.endsWith('-')) {
        const aliasPrefix = tok.slice(1, -1); // BATES_1
        const matches = combinedScrubbed.match(new RegExp(`\\[${aliasPrefix}-\\d{3,6}\\]`, 'g'));
        if (matches && matches.length > 0) {
          const origPrefix = this.aliasToBatesPrefix.get(aliasPrefix) || orig.slice(1, -1);
          entries.push({
            placeholder: `[${aliasPrefix}-####]`,
            localValue: `[${origPrefix}-####]`,
            category: 'BATES_PREFIX',
            categoryLabel: PiiScrubberVault.formatCategoryLabel('BATES_PREFIX'),
            occurrenceCount: matches.length,
          });
        }
        continue;
      }
      if (combinedScrubbed.includes(tok)) {
        const cat = this.pseudonymToCategory.get(tok) || 'CONFIDENTIAL_TERM';
        const occurrences = Math.max(1, combinedScrubbed.split(tok).length - 1);
        entries.push({
          placeholder: tok,
          localValue: orig,
          category: cat,
          categoryLabel: PiiScrubberVault.formatCategoryLabel(cat),
          occurrenceCount: occurrences,
        });
      }
    }
    return entries;
  }

  public buildCombinedAudit(
    scrubbedPrompt: string,
    scrubbedCorpus: string,
    scrubbedSystemPrompt?: string
  ): PiiMaskingAudit {
    const combinedScrubbed = `${scrubbedPrompt || ''}\n${scrubbedCorpus || ''}\n${scrubbedSystemPrompt || ''}`;
    const redactedEntries = this.collectActiveEntries(combinedScrubbed);
    const activeCategories: Record<string, number> = {};
    for (const entry of redactedEntries) {
      activeCategories[entry.category] = (activeCategories[entry.category] || 0) + 1;
    }

    const testRestored = this.rehydrate(combinedScrubbed);
    const rehydrationSuccessful =
      redactedEntries.length === 0 ||
      redactedEntries.every((entry) => {
        if (entry.category === 'BATES_PREFIX') {
          const origPrefix = entry.localValue.replace(/^\[|-####\]$/g, '');
          return testRestored.includes(`[${origPrefix}-`);
        }
        return testRestored.includes(entry.localValue);
      });

    return {
      entitiesDetectedCount: redactedEntries.length,
      categories: activeCategories,
      tokensMasked: redactedEntries.map((e) => e.placeholder),
      rehydrationSuccessful,
      redactedEntries,
      scrubbedPromptPreview: (scrubbedPrompt || '').slice(0, 600),
      scrubbedSystemPromptPreview: scrubbedSystemPrompt
        ? scrubbedSystemPrompt.slice(0, 800)
        : undefined,
    };
  }

  /**
   * Fail-closed outbound confidentiality guard: verifies zero registered sensitive values
   * appear verbatim in any outbound cloud payload before dispatch.
   */
  public assertNoLeaks(outboundPayloads: string[]): void {
    const rawCombined = outboundPayloads.filter(Boolean).join('\n');
    if (!rawCombined) return;

    // Strip shielded public legal citations, precedent case names, and H:M:S timestamps
    // so an incidental overlap with a shielded authority never triggers a false block.
    let combined = rawCombined;
    for (const regex of LEGAL_CITATION_REGEXES) {
      const cloned = new RegExp(regex.source, regex.flags);
      combined = combined.replace(cloned, ' ');
    }
    combined = combined.replace(
      /\b(?:State v\. (?:Sprague|Bauder|Savva|Oakes|Cunningham|Lussier|Caron|Melo)|Terry v\. Ohio|Miranda v\. Arizona|Abry Partners V, L\.P\. v\. F & W Acquisition LLC|Express Scripts, Inc\. v\. Bracket Holdings Corp\.)\b/g,
      ' '
    );
    combined = combined.replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d\b/g, ' ');

    for (const sensitive of this.canonicalSensitiveValues) {
      const trimmed = sensitive.trim();
      if (trimmed.length < 3 || this.isAllowlisted(trimmed)) continue;
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const flags = this.caseInsensitiveOriginals.has(trimmed) || trimmed.length >= 4 ? 'iu' : 'u';
      const regex = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, flags);
      if (regex.test(combined)) {
        const token = this.originalToPseudonym.get(trimmed);
        const category = token
          ? this.pseudonymToCategory.get(token) || 'SENSITIVE'
          : trimmed.startsWith('[') && /-\d{3,6}\]$/.test(trimmed)
            ? 'BATES_PREFIX'
            : 'SENSITIVE';
        throw new Error(
          `Outbound confidentiality guard blocked cloud dispatch: unredacted ${PiiScrubberVault.formatCategoryLabel(category)} detected in outbound payload.`
        );
      }
    }

    for (const prefix of this.batesPrefixToAlias.keys()) {
      if (this.isAllowlisted(prefix)) continue;
      const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(?<![A-Za-z0-9])${escapedPrefix}-\\d{3,6}(?![A-Za-z0-9])`, 'i');
      if (regex.test(combined)) {
        throw new Error(
          `Outbound confidentiality guard blocked cloud dispatch: unredacted Custom Bates Prefix detected in outbound payload.`
        );
      }
    }
  }

  /**
   * Reverses pseudonymization (including aliased custom Bates prefixes) in model responses
   * and proposed redlines, restoring original values locally on the attorney's device.
   */
  public rehydrate(text: string): string {
    if (!text || text.trim().length === 0) return text;
    let working = text;

    // 1. Restore custom Bates prefixes first ([BATES_1-0014] -> [THORNE-0014] and BATES_1-0014 -> THORNE-0014)
    for (const [alias, origPrefix] of this.aliasToBatesPrefix.entries()) {
      working = working.replace(
        new RegExp(`\\b${alias}-(\\d{3,6})\\b`, 'g'),
        `${origPrefix}-$1`
      );
    }

    // 2. Restore standard tokens longest-first
    const sortedTokens = Array.from(this.pseudonymToOriginal.entries())
      .filter(([tok]) => !(tok.startsWith('[BATES_') && tok.endsWith('-')))
      .sort((a, b) => b[0].length - a[0].length);

    for (const [token, orig] of sortedTokens) {
      working = working.split(token).join(orig);
    }

    return working;
  }

  public getPseudonym(original: string): string | undefined {
    return this.originalToPseudonym.get(original);
  }

  public getOriginal(pseudonym: string): string | undefined {
    return this.pseudonymToOriginal.get(pseudonym);
  }

  public exportVaultEncrypted(): string {
    const payload = {
      version: 2,
      pseudonymToOriginal: Array.from(this.pseudonymToOriginal.entries()),
      originalToPseudonym: Array.from(this.originalToPseudonym.entries()),
      pseudonymToCategory: Array.from(this.pseudonymToCategory.entries()),
      tokenIndexCounters: this.tokenIndexCounters,
      caseInsensitiveOriginals: Array.from(this.caseInsensitiveOriginals.values()),
      batesPrefixToAlias: Array.from(this.batesPrefixToAlias.entries()),
      aliasToBatesPrefix: Array.from(this.aliasToBatesPrefix.entries()),
    };
    const raw = JSON.stringify(payload);
    return this.encryptor
      ? this.encryptor.encrypt(raw)
      : Buffer.from(raw, 'utf8').toString('base64');
  }

  public importVaultDecrypted(cipher: string): void {
    const raw = this.encryptor
      ? this.encryptor.decrypt(cipher)
      : Buffer.from(cipher, 'base64').toString('utf8');
    const parsed = JSON.parse(raw);

    if (Array.isArray(parsed)) {
      for (const [token, orig] of parsed as [string, string][]) {
        this.pseudonymToOriginal.set(token, orig);
        this.originalToPseudonym.set(orig, token);
      }
      return;
    }

    if (parsed && typeof parsed === 'object' && parsed.version === 2) {
      if (Array.isArray(parsed.pseudonymToOriginal)) {
        for (const [token, orig] of parsed.pseudonymToOriginal as [string, string][]) {
          this.pseudonymToOriginal.set(token, orig);
          if (!(token.startsWith('[BATES_') && token.endsWith('-'))) {
            this.canonicalSensitiveValues.add(orig);
          }
        }
      }
      if (Array.isArray(parsed.originalToPseudonym)) {
        for (const [orig, token] of parsed.originalToPseudonym as [string, string][]) {
          this.originalToPseudonym.set(orig, token);
        }
      }
      if (Array.isArray(parsed.pseudonymToCategory)) {
        this.categoryCounts = {};
        for (const [token, category] of parsed.pseudonymToCategory as [string, string][]) {
          this.pseudonymToCategory.set(token, category);
          this.categoryCounts[category] = (this.categoryCounts[category] || 0) + 1;
        }
      }
      if (parsed.tokenIndexCounters && typeof parsed.tokenIndexCounters === 'object') {
        this.tokenIndexCounters = { ...parsed.tokenIndexCounters };
      }
      if (Array.isArray(parsed.caseInsensitiveOriginals)) {
        for (const orig of parsed.caseInsensitiveOriginals as string[]) {
          this.caseInsensitiveOriginals.add(orig);
        }
      }
      if (Array.isArray(parsed.batesPrefixToAlias)) {
        for (const [prefix, alias] of parsed.batesPrefixToAlias as [string, string][]) {
          this.batesPrefixToAlias.set(prefix, alias);
        }
      }
      if (Array.isArray(parsed.aliasToBatesPrefix)) {
        for (const [alias, prefix] of parsed.aliasToBatesPrefix as [string, string][]) {
          this.aliasToBatesPrefix.set(alias, prefix);
        }
      }
    }
  }
}

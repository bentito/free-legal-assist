import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import {
  AdversarialConfig,
  AdversarialReviewMode,
  AdversarialReviewRecord,
  AncillaryModelRegistryState,
  AntigravityAuthMethod,
  ChronologyFact,
  CitationAuditEntry,
  ClaudeIdleCompactionMode,
  CustomLegalMcpServer,
  DocumentCategory,
  DocumentChunkRecord,
  DocumentExtractionStatus,
  DocumentPageAnchor,
  DocumentVersion,
  LegalMessage,
  LLMProviderId,
  Matter,
  MatterConfidentialEntity,
  MatterDocument,
  MatterIssue,
  ParsedDocumentPage,
  PracticeAreaId,
  PractitionerProfile,
  PractitionerProfileId,
  PrivacyRoutingSettings,
  ProviderConfig,
  ProviderDriverKind,
  ProviderEnvironmentVariable,
  RouteTier,
  RoutingDecisionLog,
  SystemPromptSettings,
  ToolCallRecord,
  UpdateMatterPayload,
} from '../../shared/types';
import {
  chunkDocumentPages,
  clampCorpusTokenBudget,
  DEFAULT_CORPUS_TOKEN_BUDGET,
} from '../tools/CorpusSearchIndex';
import { CliAgentDriverManager } from '../agent/providers/CliAgentDriverManager';
import {
  deriveDocumentPagesFromContent,
  formatBatesForPage,
  parseBatesRange,
} from '../../shared/sourceVerification';
import {
  DEFAULT_ADVERSARIAL_CONFIG,
  DEFAULT_PRACTITIONER_PROFILES,
  DEFAULT_SYSTEM_PROMPT_SETTINGS,
  SEEDED_CHRONOLOGY_FACTS,
  SEEDED_DOCUMENTS,
  SEEDED_DOCUMENT_VERSIONS,
  SEEDED_MATTERS,
  SEEDED_MESSAGES,
} from './defaultLegalData';
import {
  TUTORIAL_SAMPLE_CHRONOLOGY_FACTS,
  TUTORIAL_SAMPLE_DOCUMENTS,
  TUTORIAL_SAMPLE_DOCUMENT_VERSIONS,
  TUTORIAL_SAMPLE_ISSUES,
  TUTORIAL_SAMPLE_MATTER,
  TUTORIAL_SAMPLE_MATTER_ID,
  TUTORIAL_SAMPLE_MESSAGES,
} from './tutorialSampleCase';

export interface SecretEncryptor {
  encrypt(plainText: string): string;
  decrypt(cipherText: string): string;
}

const defaultEncryptor: SecretEncryptor = {
  encrypt: (plainText: string) => Buffer.from(plainText, 'utf8').toString('base64'),
  decrypt: (cipherText: string) => Buffer.from(cipherText, 'base64').toString('utf8'),
};

export const RETIRED_CLAUDE_MODEL_MIGRATIONS: Record<string, string> = {
  'claude-3-7-sonnet-latest': 'claude-sonnet-5-5',
  'claude-3-7-sonnet': 'claude-sonnet-5-5',
  'claude-3-7-sonnet-20250219': 'claude-sonnet-5-5',
  'claude-3-5-sonnet-latest': 'claude-sonnet-5-5',
  'claude-3-5-sonnet': 'claude-sonnet-5-5',
  'claude-3-5-sonnet-20241022': 'claude-sonnet-5-5',
  'claude-3-5-sonnet-20240620': 'claude-sonnet-5-5',
  'claude-3-5-haiku-latest': 'claude-haiku-5-5',
  'claude-3-5-haiku': 'claude-haiku-5-5',
  'claude-3-5-haiku-20241022': 'claude-haiku-5-5',
  'claude-3-haiku-20240307': 'claude-haiku-5-5',
  'claude-3-haiku-latest': 'claude-haiku-5-5',
  'claude-3-haiku': 'claude-haiku-5-5',
  'claude-3-opus-latest': 'claude-opus-5-5',
  'claude-3-opus': 'claude-opus-5-5',
  'claude-3-opus-20240229': 'claude-opus-5-5',
  'anthropic/claude-3.7-sonnet': 'anthropic/claude-sonnet-5-5',
};

export const LEGACY_DIRECT_PROVIDER_MIGRATIONS: Record<string, LLMProviderId> = {
  anthropic: 'claude-cli',
  openai: 'codex-cli',
  openrouter: 'codex-cli',
  gemini: 'agy-acp',
};

export function migrateLegacyDirectProviderId(
  providerId?: LLMProviderId | string
): LLMProviderId {
  if (!providerId) return 'codex-cli';
  const trimmed = providerId.trim();
  return (LEGACY_DIRECT_PROVIDER_MIGRATIONS[trimmed] || trimmed) as LLMProviderId;
}

export function migrateRetiredModelId(modelId?: string): string {
  if (!modelId) return '';
  const trimmed = modelId.trim();
  return RETIRED_CLAUDE_MODEL_MIGRATIONS[trimmed] || trimmed;
}

export const PROVIDER_CATALOG: Omit<ProviderConfig, 'hasApiKey' | 'maskedApiKey'>[] = [
  {
    id: 'codex-cli',
    driverKind: 'codex-cli',
    name: 'Codex',
    description:
      'OpenAI Codex agent with configurable reasoning effort, multi-account shadow homes, and native MCP research tools.',
    reasoningEffort: 'medium',
    runtimeMode: 'read-only',
    defaultModel: 'gpt-6-luna',
    availableModels: [
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
      { id: 'o3', label: 'OpenAI o3' },
      { id: 'o4-mini', label: 'OpenAI o4-mini' },
    ],
    enabled: true,
  },
  {
    id: 'claude-cli',
    driverKind: 'claude-agent-cli',
    name: 'Claude',
    description:
      'Anthropic Claude Code agent with configurable thinking effort, subscription or environment key auth, and native MCP tools.',
    reasoningEffort: 'high',
    runtimeMode: 'approval-required',
    defaultModel: 'claude-sonnet-5-5',
    availableModels: [
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    ],
    enabled: true,
  },
  {
    id: 'agy-acp',
    driverKind: 'antigravity-acp',
    name: 'Antigravity',
    description:
      'Antigravity ACP agent supporting Gemini 4 and Claude 5.5 models with configurable thinking effort.',
    reasoningEffort: 'medium',
    runtimeMode: 'full-access',
    defaultModel: 'gemini-4-argon',
    availableModels: [
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    ],
    enabled: true,
  },
];

export interface CliRuntimeOverride {
  enabled?: boolean;
  displayName?: string;
  accentColor?: string;
  driverKind?: ProviderDriverKind;
  isCustomInstance?: boolean;
  binaryPath?: string;
  homePath?: string;
  shadowHomePath?: string;
  customArgs?: string;
  autoCompactWindow?: string;
  idleCompaction?: ClaudeIdleCompactionMode;
  authMethod?: AntigravityAuthMethod;
  gcpProject?: string;
  gcpLocation?: string;
  environmentVars?: ProviderEnvironmentVariable[];
  favoriteModels?: string[];
  hiddenModels?: string[];
  customModels?: { id: string; label: string }[];
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  runtimeMode?: 'read-only' | 'approval-required' | 'auto-accept-edits' | 'full-access';
}

export class LegalDatabase {
  private db!: SqlJsDatabase;
  private dbFilePath: string;
  private encryptor: SecretEncryptor;
  private storageDir: string;

  constructor(storageDir: string, encryptor: SecretEncryptor = defaultEncryptor) {
    this.storageDir = storageDir;
    if (!fs.existsSync(storageDir)) {
      fs.mkdirSync(storageDir, { recursive: true });
    }
    this.dbFilePath = path.join(storageDir, 'lexharness.sqlite');
    this.encryptor = encryptor;
  }

  getStorageDir(): string {
    return this.storageDir;
  }

  getSecretEncryptor(): SecretEncryptor {
    return this.encryptor;
  }

  async initialize(): Promise<void> {
    const SQL = await initSqlJs();
    if (fs.existsSync(this.dbFilePath)) {
      const fileBuffer = fs.readFileSync(this.dbFilePath);
      this.db = new SQL.Database(fileBuffer);
    } else {
      this.db = new SQL.Database();
    }

    this.createTables();
    this.seedOrMigrate();
    this.persist();
  }

  public flush(): void {
    this.persist();
  }

  private persist(): void {
    const data = this.db.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(this.dbFilePath, buffer);
  }

  private createTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS matters (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        client_name TEXT NOT NULL,
        matter_number TEXT NOT NULL,
        practice_area TEXT NOT NULL,
        jurisdiction TEXT NOT NULL,
        citation_style TEXT NOT NULL,
        folder_path TEXT NOT NULL,
        confidential_entities_json TEXT,
        settled INTEGER DEFAULT 0,
        settled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        relative_path TEXT,
        exhibit_group TEXT,
        source_file_path TEXT,
        file_mtime_ms INTEGER,
        file_size_bytes INTEGER,
        content_sha256 TEXT,
        extraction_status TEXT,
        category TEXT NOT NULL,
        bates_range TEXT NOT NULL,
        page_count INTEGER NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS document_pages (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        bates_label TEXT,
        section_title TEXT,
        paragraph_start INTEGER NOT NULL DEFAULT 1,
        paragraph_end INTEGER,
        text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_document_pages_doc_page
        ON document_pages (document_id, page_number);

      CREATE TABLE IF NOT EXISTS document_chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        matter_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL DEFAULT 0,
        bates_label TEXT,
        section_title TEXT,
        paragraph_start INTEGER NOT NULL DEFAULT 1,
        paragraph_end INTEGER,
        text TEXT NOT NULL,
        token_count INTEGER NOT NULL DEFAULT 1,
        term_freq_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_document_chunks_matter_doc
        ON document_chunks (matter_id, document_id, page_number, chunk_index);

      CREATE TABLE IF NOT EXISTS document_versions (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        matter_id TEXT NOT NULL,
        version_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        previous_content TEXT NOT NULL,
        rationale_summary TEXT NOT NULL,
        created_by_model TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chronology_facts (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        fact_date TEXT NOT NULL,
        event_description TEXT NOT NULL,
        source_citation TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS matter_issues (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        title TEXT NOT NULL,
        practice_area TEXT NOT NULL,
        description TEXT,
        specialist_role TEXT,
        parent_issue_id TEXT,
        relationship_to_parent TEXT,
        forked_from_message_id TEXT,
        settled INTEGER DEFAULT 0,
        settled_at TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        issue_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        category TEXT,
        is_edited INTEGER DEFAULT 0,
        initial_draft_before_review TEXT,
        primary_provider TEXT,
        primary_model TEXT,
        review_mode_used TEXT,
        assembled_system_prompt_snapshot TEXT,
        tool_calls_json TEXT NOT NULL,
        adversarial_reviews_json TEXT NOT NULL,
        citation_audit_json TEXT,
        revision_rounds_completed INTEGER DEFAULT 0,
        duration_ms INTEGER,
        route_tier TEXT,
        routing_log_id TEXT,
        pii_audit_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS citation_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS key_value_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_credentials (
        provider_id TEXT PRIMARY KEY,
        encrypted_api_key TEXT NOT NULL,
        base_url TEXT,
        default_model TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS routing_debug_logs (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        log_json TEXT NOT NULL
      );
    `);

    // Migrate messages table if existing DB had thread_id (which had legacy NOT NULL constraint)
    try {
      const tableInfo = this.db.exec('PRAGMA table_info(messages)');
      const cols = tableInfo[0]?.values?.map((row) => String(row[1])) || [];
      if (cols.includes('thread_id')) {
        this.db.run('DROP TABLE IF EXISTS messages_migration_temp;');
        this.db.run(`
          CREATE TABLE messages_migration_temp (
            id TEXT PRIMARY KEY,
            matter_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            initial_draft_before_review TEXT,
            primary_provider TEXT,
            primary_model TEXT,
            review_mode_used TEXT,
            assembled_system_prompt_snapshot TEXT,
            tool_calls_json TEXT NOT NULL,
            adversarial_reviews_json TEXT NOT NULL,
            revision_rounds_completed INTEGER DEFAULT 0,
            created_at TEXT NOT NULL
          );
        `);

        const hasMatterId = cols.includes('matter_id');
        const threadsTableCheck = this.db.exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='threads'"
        );
        const hasThreadsTable = Boolean(threadsTableCheck[0]?.values?.length);

        let selectMatterIdExpr: string;
        if (hasMatterId && hasThreadsTable) {
          selectMatterIdExpr = `COALESCE(
            CASE WHEN matter_id IN (SELECT id FROM matters) THEN matter_id ELSE NULL END,
            (SELECT matter_id FROM threads WHERE threads.id = messages.thread_id),
            'matter-vt-state-v-thorne'
          )`;
        } else if (hasMatterId) {
          selectMatterIdExpr = `COALESCE(
            CASE WHEN matter_id IN (SELECT id FROM matters) THEN matter_id ELSE NULL END,
            'matter-vt-state-v-thorne'
          )`;
        } else if (hasThreadsTable) {
          selectMatterIdExpr = `COALESCE(
            (SELECT matter_id FROM threads WHERE threads.id = messages.thread_id),
            'matter-vt-state-v-thorne'
          )`;
        } else {
          selectMatterIdExpr = "'matter-vt-state-v-thorne'";
        }

        this.db.run(`
          INSERT OR REPLACE INTO messages_migration_temp (
            id, matter_id, role, content, initial_draft_before_review,
            primary_provider, primary_model, review_mode_used,
            assembled_system_prompt_snapshot, tool_calls_json, adversarial_reviews_json,
            revision_rounds_completed, created_at
          )
          SELECT
            id,
            ${selectMatterIdExpr},
            role,
            content,
            initial_draft_before_review,
            primary_provider,
            primary_model,
            review_mode_used,
            assembled_system_prompt_snapshot,
            COALESCE(tool_calls_json, '[]'),
            COALESCE(adversarial_reviews_json, '[]'),
            COALESCE(revision_rounds_completed, 0),
            created_at
          FROM messages;
        `);

        this.db.run('DROP TABLE messages;');
        this.db.run('ALTER TABLE messages_migration_temp RENAME TO messages;');
      } else if (cols.length > 0 && !cols.includes('matter_id')) {
        this.db.run('ALTER TABLE messages ADD COLUMN matter_id TEXT');
        this.db.run("UPDATE messages SET matter_id = 'matter-vt-state-v-thorne' WHERE matter_id IS NULL");
      }

      // Ensure category and is_edited columns exist
      const refreshedInfo = this.db.exec('PRAGMA table_info(messages)');
      const refreshedCols = refreshedInfo[0]?.values?.map((row) => String(row[1])) || [];
      if (!refreshedCols.includes('category')) {
        this.db.run('ALTER TABLE messages ADD COLUMN category TEXT;');
      }
      if (!refreshedCols.includes('is_edited')) {
        this.db.run('ALTER TABLE messages ADD COLUMN is_edited INTEGER DEFAULT 0;');
      }
      if (!refreshedCols.includes('route_tier')) {
        this.db.run('ALTER TABLE messages ADD COLUMN route_tier TEXT;');
      }
      if (!refreshedCols.includes('routing_log_id')) {
        this.db.run('ALTER TABLE messages ADD COLUMN routing_log_id TEXT;');
      }
      if (!refreshedCols.includes('pii_audit_json')) {
        this.db.run('ALTER TABLE messages ADD COLUMN pii_audit_json TEXT;');
      }
      if (!refreshedCols.includes('issue_id')) {
        this.db.run('ALTER TABLE messages ADD COLUMN issue_id TEXT;');
      }
      if (!refreshedCols.includes('duration_ms')) {
        this.db.run('ALTER TABLE messages ADD COLUMN duration_ms INTEGER;');
      }
      if (!refreshedCols.includes('citation_audit_json')) {
        this.db.run('ALTER TABLE messages ADD COLUMN citation_audit_json TEXT;');
      }

      const mattersInfo = this.db.exec('PRAGMA table_info(matters)');
      const mattersCols = mattersInfo[0]?.values?.map((row) => String(row[1])) || [];
      if (!mattersCols.includes('settled')) {
        this.db.run('ALTER TABLE matters ADD COLUMN settled INTEGER DEFAULT 0;');
      }
      if (!mattersCols.includes('settled_at')) {
        this.db.run('ALTER TABLE matters ADD COLUMN settled_at TEXT;');
      }
      if (!mattersCols.includes('confidential_entities_json')) {
        this.db.run('ALTER TABLE matters ADD COLUMN confidential_entities_json TEXT;');
      }

      const issuesInfo = this.db.exec('PRAGMA table_info(matter_issues)');
      const issuesCols = issuesInfo[0]?.values?.map((row) => String(row[1])) || [];
      if (issuesCols.length > 0) {
        if (!issuesCols.includes('relationship_to_parent')) {
          this.db.run('ALTER TABLE matter_issues ADD COLUMN relationship_to_parent TEXT;');
        }
        if (!issuesCols.includes('forked_from_message_id')) {
          this.db.run('ALTER TABLE matter_issues ADD COLUMN forked_from_message_id TEXT;');
        }
        if (!issuesCols.includes('settled')) {
          this.db.run('ALTER TABLE matter_issues ADD COLUMN settled INTEGER DEFAULT 0;');
        }
        if (!issuesCols.includes('settled_at')) {
          this.db.run('ALTER TABLE matter_issues ADD COLUMN settled_at TEXT;');
        }
      }

      const docsInfo = this.db.exec('PRAGMA table_info(documents)');
      const docsCols = docsInfo[0]?.values?.map((row) => String(row[1])) || [];
      if (docsCols.length > 0) {
        if (!docsCols.includes('relative_path')) {
          this.db.run('ALTER TABLE documents ADD COLUMN relative_path TEXT;');
        }
        if (!docsCols.includes('exhibit_group')) {
          this.db.run('ALTER TABLE documents ADD COLUMN exhibit_group TEXT;');
        }
        if (!docsCols.includes('source_file_path')) {
          this.db.run('ALTER TABLE documents ADD COLUMN source_file_path TEXT;');
        }
        if (!docsCols.includes('file_mtime_ms')) {
          this.db.run('ALTER TABLE documents ADD COLUMN file_mtime_ms INTEGER;');
        }
        if (!docsCols.includes('file_size_bytes')) {
          this.db.run('ALTER TABLE documents ADD COLUMN file_size_bytes INTEGER;');
        }
        if (!docsCols.includes('content_sha256')) {
          this.db.run('ALTER TABLE documents ADD COLUMN content_sha256 TEXT;');
        }
        if (!docsCols.includes('extraction_status')) {
          this.db.run('ALTER TABLE documents ADD COLUMN extraction_status TEXT;');
        }
      }
    } catch (err) {
      console.error('Failed migrating messages table schema:', err);
    }
  }

  private seedOrMigrate(): void {
    const existingMatters = this.listMatters();
    const hasSeededInitial = this.getKeyValue<boolean>('seeded_initial_matters');

    if (existingMatters.length === 0 && !hasSeededInitial) {
      for (const m of SEEDED_MATTERS) {
        this.insertMatter(m, false);
      }
      for (const doc of SEEDED_DOCUMENTS) {
        this.insertDocument(doc, false);
      }
      for (const ver of SEEDED_DOCUMENT_VERSIONS) {
        this.insertDocumentVersion(ver, false);
      }
      for (const fact of SEEDED_CHRONOLOGY_FACTS) {
        this.insertChronologyFact(fact, false);
      }
      for (const msg of SEEDED_MESSAGES) {
        this.insertMessage(msg, false);
      }
    }

    // Always record that initial seeding phase has occurred so matters never resurrect on app relaunch
    this.setKeyValue('seeded_initial_matters', true, false);

    const promptSettings = this.getKeyValue<SystemPromptSettings>(
      'system_prompt_settings'
    );
    if (
      !promptSettings ||
      !Array.isArray(promptSettings.profiles) ||
      promptSettings.profiles.length === 0
    ) {
      this.setKeyValue(
        'system_prompt_settings',
        DEFAULT_SYSTEM_PROMPT_SETTINGS,
        false
      );
    }

    const advConfig = this.getKeyValue<AdversarialConfig>('adversarial_config');
    if (!advConfig) {
      this.setKeyValue('adversarial_config', DEFAULT_ADVERSARIAL_CONFIG, false);
    }

    // Backward-compatible migration: backfill document_pages & document_chunks for existing documents
    this.backfillMissingDocumentPages();
    this.backfillMissingDocumentChunks();
  }

  private backfillMissingDocumentChunks(): void {
    try {
      const stmt = this.db.prepare(`
        SELECT d.id, d.matter_id, d.bates_range, d.page_count, d.content, d.extraction_status
        FROM documents d
        WHERE NOT EXISTS (
          SELECT 1 FROM document_chunks c WHERE c.document_id = d.id
        )
      `);
      const missing: Array<{
        id: string;
        matterId: string;
        batesRange: string;
        pageCount: number;
        content: string;
        extractionStatus?: string;
      }> = [];
      while (stmt.step()) {
        const r = stmt.getAsObject() as Record<string, unknown>;
        missing.push({
          id: String(r.id),
          matterId: String(r.matter_id),
          batesRange: String(r.bates_range || ''),
          pageCount: Number(r.page_count || 1),
          content: String(r.content || ''),
          extractionStatus: r.extraction_status ? String(r.extraction_status) : undefined,
        });
      }
      stmt.free();

      for (const item of missing) {
        if (item.extractionStatus === 'scanned_no_text') continue;
        const pages = this.listDocumentPages(item.id);
        const effectivePages =
          pages.length > 0
            ? pages
            : deriveDocumentPagesFromContent(item.content, {
                batesRange: item.batesRange,
                pageCount: item.pageCount,
              });
        this.replaceDocumentChunks(item.id, item.matterId, effectivePages, false);
      }
    } catch (err) {
      console.error('Failed backfilling document_chunks table:', err);
    }
  }

  private backfillMissingDocumentPages(): void {
    try {
      const stmt = this.db.prepare(`
        SELECT d.id, d.bates_range, d.page_count, d.content
        FROM documents d
        WHERE NOT EXISTS (
          SELECT 1 FROM document_pages p WHERE p.document_id = d.id
        )
      `);
      const missing: Array<{
        id: string;
        batesRange: string;
        pageCount: number;
        content: string;
      }> = [];
      while (stmt.step()) {
        const r = stmt.getAsObject() as Record<string, unknown>;
        missing.push({
          id: String(r.id),
          batesRange: String(r.bates_range || ''),
          pageCount: Number(r.page_count || 1),
          content: String(r.content || ''),
        });
      }
      stmt.free();

      for (const item of missing) {
        const derived = deriveDocumentPagesFromContent(item.content, {
          batesRange: item.batesRange,
          pageCount: item.pageCount,
        });
        this.replaceDocumentPages(item.id, derived, item.batesRange, false);
      }
    } catch (err) {
      console.error('Failed backfilling document_pages table:', err);
    }
  }

  private getKeyValue<T>(key: string): T | null {
    const stmt = this.db.prepare(
      'SELECT value_json FROM key_value_settings WHERE key = ?'
    );
    stmt.bind([key]);
    if (stmt.step()) {
      const row = stmt.getAsObject() as { value_json: string };
      stmt.free();
      return JSON.parse(row.value_json) as T;
    }
    stmt.free();
    return null;
  }

  private setKeyValue<T>(key: string, value: T, flush = true): void {
    this.db.run(
      `INSERT OR REPLACE INTO key_value_settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
      [key, JSON.stringify(value), new Date().toISOString()]
    );
    if (flush) this.persist();
  }

  getLastActiveMatterId(): string | null {
    return this.getKeyValue<string>('last_active_matter_id');
  }

  setLastActiveMatterId(matterId: string, flush = true): void {
    this.setKeyValue('last_active_matter_id', matterId, flush);
  }

  generateNextMatterNumber(practiceArea?: PracticeAreaId): string {
    const existingNumbers = new Set(
      this.listMatters().map((m) => m.matterNumber.split(' ')[0].trim().toUpperCase())
    );
    const yearPrefix = String(new Date().getFullYear()).slice(-2);
    const isCriminal = !practiceArea || practiceArea.startsWith('vt_');
    const typeCode = isCriminal ? 'CR' : 'CV';

    let seq = 1;
    while (seq < 99999) {
      const candidate = `${yearPrefix}-${typeCode}-${String(seq).padStart(5, '0')}`;
      if (!existingNumbers.has(candidate.toUpperCase())) {
        return candidate;
      }
      seq++;
    }
    return `${yearPrefix}-${typeCode}-${Date.now().toString().slice(-5)}`;
  }

  // --- Matters ---
  extractCaptionOpposingParty(
    matterName: string,
    clientName: string
  ): MatterConfidentialEntity | null {
    const m = /^(.+?)\s+vs?\.?\s+(.+?)$/i.exec((matterName || '').trim());
    if (!m) return null;
    const isSovereign = (side: string) =>
      /^(?:state of\b|commonwealth of\b|people of\b|united states\b|city of\b|town of\b|county of\b|department of\b|in re\b)/i.test(
        side.trim()
      );
    const left = m[1].trim();
    const right = m[2].trim();
    const clientLower = (clientName || '').trim().toLowerCase();

    const candidate = [left, right].find((side) => {
      const s = side.toLowerCase();
      if (!s || s.length < 3 || isSovereign(side)) return false;
      if (clientLower && clientLower !== 'client' && (s === clientLower || s.includes(clientLower) || clientLower.includes(s))) {
        return false;
      }
      return true;
    });
    if (!candidate) return null;
    return {
      id: `caption-${crypto.createHash('sha1').update(candidate.toLowerCase()).digest('hex').slice(0, 10)}`,
      name: candidate,
      category: 'OPPOSING_PARTY',
      mode: 'redact',
      source: 'caption',
    };
  }

  listMatters(): Matter[] {
    const stmt = this.db.prepare('SELECT * FROM matters ORDER BY updated_at DESC');
    const results: Matter[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>;
      let confidentialEntities: MatterConfidentialEntity[] | undefined;
      if (row.confidential_entities_json) {
        try {
          const parsed = JSON.parse(String(row.confidential_entities_json));
          if (Array.isArray(parsed)) {
            confidentialEntities = parsed as MatterConfidentialEntity[];
          }
        } catch {
          confidentialEntities = undefined;
        }
      }
      results.push({
        id: String(row.id),
        name: String(row.name),
        clientName: String(row.client_name),
        matterNumber: String(row.matter_number),
        practiceArea: String(row.practice_area) as PracticeAreaId,
        jurisdiction: String(row.jurisdiction),
        citationStyle: String(row.citation_style),
        folderPath: String(row.folder_path),
        confidentialEntities,
        settled: Boolean(row.settled),
        settledAt: row.settled_at ? String(row.settled_at) : undefined,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      });
    }
    stmt.free();
    return results;
  }

  getMatter(matterId: string): Matter | null {
    const matters = this.listMatters();
    return matters.find((m) => m.id === matterId) ?? matters[0] ?? null;
  }

  insertMatter(matter: Matter, flush = true, autoExtractCaption = true): Matter {
    const existingRoster = Array.isArray(matter.confidentialEntities)
      ? [...matter.confidentialEntities]
      : [];
    if (autoExtractCaption) {
      const captionEntity = this.extractCaptionOpposingParty(
        matter.name,
        matter.clientName
      );
      if (
        captionEntity &&
        !existingRoster.some(
          (e) => e.name.trim().toLowerCase() === captionEntity.name.trim().toLowerCase()
        )
      ) {
        existingRoster.push(captionEntity);
      }
    }

    const toStore: Matter = {
      ...matter,
      ...(existingRoster.length > 0 ? { confidentialEntities: existingRoster } : {}),
    };

    this.db.run(
      `INSERT OR REPLACE INTO matters (id, name, client_name, matter_number, practice_area, jurisdiction, citation_style, folder_path, confidential_entities_json, settled, settled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        toStore.id,
        toStore.name,
        toStore.clientName,
        toStore.matterNumber,
        toStore.practiceArea,
        toStore.jurisdiction,
        toStore.citationStyle,
        toStore.folderPath,
        toStore.confidentialEntities && toStore.confidentialEntities.length > 0
          ? JSON.stringify(toStore.confidentialEntities)
          : null,
        toStore.settled ? 1 : 0,
        toStore.settledAt ?? null,
        toStore.createdAt,
        toStore.updatedAt,
      ]
    );
    if (flush) this.persist();
    return toStore;
  }

  updateMatter(payload: UpdateMatterPayload): Matter | null {
    const existing = this.getMatter(payload.matterId);
    if (!existing) return null;
    const isSettled = payload.settled !== undefined ? payload.settled : existing.settled;
    const nextName = payload.name.trim() || existing.name;
    const nextClientName = payload.clientName.trim() || existing.clientName;
    const nameChanged = nextName !== existing.name;
    let nextConfidentialEntities =
      payload.confidentialEntities !== undefined
        ? [...payload.confidentialEntities]
        : existing.confidentialEntities
          ? [...existing.confidentialEntities]
          : undefined;

    if (nameChanged) {
      const oldCaption = this.extractCaptionOpposingParty(existing.name, existing.clientName);
      const newCaption = this.extractCaptionOpposingParty(nextName, nextClientName);
      if (
        newCaption &&
        newCaption.name.trim().toLowerCase() !== oldCaption?.name.trim().toLowerCase()
      ) {
        const list = nextConfidentialEntities ? [...nextConfidentialEntities] : [];
        if (
          !list.some(
            (e) => e.name.trim().toLowerCase() === newCaption.name.trim().toLowerCase()
          )
        ) {
          list.push(newCaption);
        }
        nextConfidentialEntities = list;
      }
    }

    const updated: Matter = {
      ...existing,
      name: nextName,
      clientName: nextClientName,
      matterNumber: payload.matterNumber.trim() || existing.matterNumber,
      practiceArea: payload.practiceArea || existing.practiceArea,
      jurisdiction: payload.jurisdiction.trim() || existing.jurisdiction,
      citationStyle: payload.citationStyle.trim() || existing.citationStyle,
      folderPath: payload.folderPath.trim() || existing.folderPath,
      confidentialEntities: nextConfidentialEntities,
      settled: isSettled,
      settledAt:
        payload.settled === true
          ? existing.settledAt || new Date().toISOString()
          : payload.settled === false
          ? undefined
          : existing.settledAt,
      updatedAt: new Date().toISOString(),
    };
    return this.insertMatter(updated, true, false);
  }

  getMatterPiiVaultCipher(matterId: string): string | null {
    return this.getKeyValue<string>(`matter_pii_vault_${matterId}`);
  }

  saveMatterPiiVaultCipher(matterId: string, cipher: string, flush = true): void {
    this.setKeyValue(`matter_pii_vault_${matterId}`, cipher, flush);
  }

  deleteMatterPiiVault(matterId: string, flush = true): void {
    this.db.run('DELETE FROM key_value_settings WHERE key = ?', [
      `matter_pii_vault_${matterId}`,
    ]);
    if (flush) this.persist();
  }

  setMatterSettled(matterId: string, settled: boolean): Matter | null {
    const existing = this.listMatters().find((m) => m.id === matterId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated: Matter = {
      ...existing,
      settled,
      settledAt: settled ? now : undefined,
      updatedAt: now,
    };
    return this.insertMatter(updated, true);
  }

  updateMatterJurisdiction(
    matterId: string,
    updates: {
      jurisdiction: string;
      citationStyle: string;
      practiceArea: PracticeAreaId;
    }
  ): Matter | null {
    const existing = this.getMatter(matterId);
    if (!existing) return null;
    return this.updateMatter({
      matterId,
      name: existing.name,
      clientName: existing.clientName,
      matterNumber: existing.matterNumber,
      practiceArea: updates.practiceArea,
      jurisdiction: updates.jurisdiction,
      citationStyle: updates.citationStyle,
      folderPath: existing.folderPath,
    });
  }

  /**
   * Deletes a Matter and cascades deletion to all associated messages,
   * documents, document versions, and chronology facts.
   */
  deleteMatter(matterId: string): { remainingMatters: Matter[]; nextActiveMatterId: string } {
    // Clean up any persisted raw document blobs on disk (e.g. scanned PDFs) so confidential client files are never left behind
    try {
      const docIdsStmt = this.db.prepare('SELECT id FROM documents WHERE matter_id = ?');
      docIdsStmt.bind([matterId]);
      const docIdsToPurge: string[] = [];
      while (docIdsStmt.step()) {
        const row = docIdsStmt.getAsObject() as Record<string, unknown>;
        if (row.id) docIdsToPurge.push(String(row.id));
      }
      docIdsStmt.free();

      const blobsDir = path.join(this.storageDir, 'document_blobs');
      if (docIdsToPurge.length > 0 && fs.existsSync(blobsDir)) {
        const safePrefixes = new Set(
          docIdsToPurge.map((id) => `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.`)
        );
        for (const file of fs.readdirSync(blobsDir)) {
          for (const prefix of safePrefixes) {
            if (file.startsWith(prefix)) {
              try {
                fs.unlinkSync(path.join(blobsDir, file));
              } catch {
                // Best-effort cleanup
              }
              break;
            }
          }
        }
      }
    } catch {
      // Best-effort blob cleanup
    }

    this.db.run('DELETE FROM messages WHERE matter_id = ?', [matterId]);
    this.db.run('DELETE FROM matter_issues WHERE matter_id = ?', [matterId]);
    this.db.run('DELETE FROM document_versions WHERE matter_id = ?', [matterId]);
    this.db.run(
      'DELETE FROM document_chunks WHERE matter_id = ? OR document_id IN (SELECT id FROM documents WHERE matter_id = ?)',
      [matterId, matterId]
    );
    this.db.run(
      'DELETE FROM document_pages WHERE document_id IN (SELECT id FROM documents WHERE matter_id = ?)',
      [matterId]
    );
    this.db.run('DELETE FROM documents WHERE matter_id = ?', [matterId]);
    this.db.run('DELETE FROM chronology_facts WHERE matter_id = ?', [matterId]);
    this.db.run('DELETE FROM routing_debug_logs WHERE matter_id = ?', [matterId]);
    this.db.run('DELETE FROM key_value_settings WHERE key = ?', [
      `matter_pii_vault_${matterId}`,
    ]);
    this.db.run('DELETE FROM matters WHERE id = ?', [matterId]);

    try {
      const jsonlPath = path.join(this.storageDir, 'logs', 'routing-decisions.jsonl');
      if (fs.existsSync(jsonlPath)) {
        const raw = fs.readFileSync(jsonlPath, 'utf8');
        const kept = raw
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0)
          .filter((line) => {
            try {
              const parsed = JSON.parse(line) as { matterId?: string };
              return parsed.matterId !== matterId;
            } catch {
              return true;
            }
          });
        fs.writeFileSync(jsonlPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8');
      }
    } catch {
      // Best-effort JSONL scrub
    }

    const remaining = this.listMatters();
    const nextActiveMatterId = remaining.length > 0 ? remaining[0].id : '';
    this.setLastActiveMatterId(nextActiveMatterId, false);
    this.setKeyValue('seeded_initial_matters', true, false);
    this.persist();
    return {
      remainingMatters: remaining,
      nextActiveMatterId,
    };
  }

  // --- Tutorial Sample Casework (John Doe v State of Vermont) ---
  loadTutorialSampleCase(): Matter {
    this.insertMatter(TUTORIAL_SAMPLE_MATTER, false);
    for (const doc of TUTORIAL_SAMPLE_DOCUMENTS) {
      this.insertDocument(doc, false);
    }
    for (const ver of TUTORIAL_SAMPLE_DOCUMENT_VERSIONS) {
      this.insertDocumentVersion(ver, false);
    }
    for (const fact of TUTORIAL_SAMPLE_CHRONOLOGY_FACTS) {
      this.insertChronologyFact(fact, false);
    }
    for (const issue of TUTORIAL_SAMPLE_ISSUES) {
      this.insertIssue(issue, false);
    }
    for (const msg of TUTORIAL_SAMPLE_MESSAGES) {
      this.insertMessage(msg, false);
    }
    this.setActiveIssueId(TUTORIAL_SAMPLE_MATTER_ID, null, false);
    this.persist();
    return TUTORIAL_SAMPLE_MATTER;
  }

  closeTutorialSampleCase(
    sampleMatterId: string = TUTORIAL_SAMPLE_MATTER_ID,
    fallbackMatterId?: string,
    removeSample = false
  ): { activeMatterId: string } {
    if (removeSample) {
      const res = this.deleteMatter(sampleMatterId);
      const chosenFallback =
        fallbackMatterId && this.getMatter(fallbackMatterId)
          ? fallbackMatterId
          : res.nextActiveMatterId;
      return { activeMatterId: chosenFallback };
    }

    const matters = this.listMatters();
    if (fallbackMatterId && matters.some((m) => m.id === fallbackMatterId)) {
      return { activeMatterId: fallbackMatterId };
    }
    const nonSample = matters.find((m) => m.id !== sampleMatterId);
    return { activeMatterId: nonSample?.id ?? matters[0]?.id ?? sampleMatterId };
  }

  // --- Documents, Page Anchors & Versions ---
  listDocumentPages(documentId: string): DocumentPageAnchor[] {
    const stmt = this.db.prepare(
      'SELECT * FROM document_pages WHERE document_id = ? ORDER BY page_number ASC'
    );
    stmt.bind([documentId]);
    const pages: DocumentPageAnchor[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      pages.push({
        id: String(r.id),
        documentId: String(r.document_id),
        pageNumber: Number(r.page_number),
        batesLabel: r.bates_label ? String(r.bates_label) : undefined,
        sectionTitle: r.section_title ? String(r.section_title) : undefined,
        paragraphStart: Number(r.paragraph_start ?? 1),
        paragraphEnd:
          r.paragraph_end !== null && r.paragraph_end !== undefined
            ? Number(r.paragraph_end)
            : undefined,
        text: String(r.text ?? ''),
      });
    }
    stmt.free();
    return pages;
  }

  private listDocumentPagesForMatter(
    matterId: string
  ): Map<string, DocumentPageAnchor[]> {
    const map = new Map<string, DocumentPageAnchor[]>();
    const stmt = this.db.prepare(`
      SELECT p.*
      FROM document_pages p
      INNER JOIN documents d ON d.id = p.document_id
      WHERE d.matter_id = ?
      ORDER BY p.document_id ASC, p.page_number ASC
    `);
    stmt.bind([matterId]);
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      const docId = String(r.document_id);
      const anchor: DocumentPageAnchor = {
        id: String(r.id),
        documentId: docId,
        pageNumber: Number(r.page_number),
        batesLabel: r.bates_label ? String(r.bates_label) : undefined,
        sectionTitle: r.section_title ? String(r.section_title) : undefined,
        paragraphStart: Number(r.paragraph_start ?? 1),
        paragraphEnd:
          r.paragraph_end !== null && r.paragraph_end !== undefined
            ? Number(r.paragraph_end)
            : undefined,
        text: String(r.text ?? ''),
      };
      const existing = map.get(docId);
      if (existing) {
        existing.push(anchor);
      } else {
        map.set(docId, [anchor]);
      }
    }
    stmt.free();
    return map;
  }

  replaceDocumentPages(
    documentId: string,
    pages: Array<ParsedDocumentPage | DocumentPageAnchor>,
    batesRange?: string,
    flush = true
  ): DocumentPageAnchor[] {
    this.db.run('DELETE FROM document_pages WHERE document_id = ?', [documentId]);
    const parsedRange = parseBatesRange(batesRange);
    const saved: DocumentPageAnchor[] = [];
    const usedIds = new Set<string>();

    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const pageNum = Math.max(1, Number(p.pageNumber) || i + 1);
      let id =
        'id' in p && p.id ? String(p.id) : `${documentId}-p${pageNum}`;
      if (usedIds.has(id)) {
        id = `${documentId}-p${pageNum}-${i + 1}`;
      }
      usedIds.add(id);
      const batesLabel =
        p.batesLabel || formatBatesForPage(parsedRange, pageNum) || undefined;
      const anchor: DocumentPageAnchor = {
        id,
        documentId,
        pageNumber: pageNum,
        batesLabel,
        sectionTitle: p.sectionTitle || undefined,
        paragraphStart: Math.max(1, Number(p.paragraphStart) || 1),
        paragraphEnd:
          p.paragraphEnd !== undefined
            ? Math.max(1, Number(p.paragraphEnd))
            : Math.max(1, Number(p.paragraphStart) || 1),
        text: p.text ?? '',
      };

      this.db.run(
        `INSERT OR REPLACE INTO document_pages (id, document_id, page_number, bates_label, section_title, paragraph_start, paragraph_end, text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          anchor.id,
          anchor.documentId,
          anchor.pageNumber,
          anchor.batesLabel ?? null,
          anchor.sectionTitle ?? null,
          anchor.paragraphStart,
          anchor.paragraphEnd ?? null,
          anchor.text,
        ]
      );
      saved.push(anchor);
    }

    if (flush) this.persist();
    return saved;
  }

  replaceDocumentChunks(
    documentId: string,
    matterId: string,
    pages: Array<ParsedDocumentPage | DocumentPageAnchor>,
    flush = true
  ): DocumentChunkRecord[] {
    this.db.run('DELETE FROM document_chunks WHERE document_id = ?', [documentId]);
    const chunks = chunkDocumentPages({
      documentId,
      matterId,
      pages,
    });

    for (const chunk of chunks) {
      this.db.run(
        `INSERT OR REPLACE INTO document_chunks (
          id, document_id, matter_id, page_number, chunk_index,
          bates_label, section_title, paragraph_start, paragraph_end,
          text, token_count, term_freq_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          chunk.id,
          chunk.documentId,
          chunk.matterId,
          chunk.pageNumber,
          chunk.chunkIndex,
          chunk.batesLabel ?? null,
          chunk.sectionTitle ?? null,
          chunk.paragraphStart,
          chunk.paragraphEnd ?? null,
          chunk.text,
          chunk.tokenCount,
          JSON.stringify(chunk.termFreq),
        ]
      );
    }

    if (flush) this.persist();
    return chunks;
  }

  listDocumentChunksForMatter(matterId: string): DocumentChunkRecord[] {
    const stmt = this.db.prepare(
      `SELECT * FROM document_chunks WHERE matter_id = ? ORDER BY document_id ASC, page_number ASC, chunk_index ASC`
    );
    stmt.bind([matterId]);
    const chunks: DocumentChunkRecord[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      let termFreq: Record<string, number> = {};
      if (r.term_freq_json) {
        try {
          termFreq = JSON.parse(String(r.term_freq_json)) as Record<string, number>;
        } catch {
          termFreq = {};
        }
      }
      chunks.push({
        id: String(r.id),
        documentId: String(r.document_id),
        matterId: String(r.matter_id),
        pageNumber: Number(r.page_number),
        chunkIndex: Number(r.chunk_index ?? 0),
        batesLabel: r.bates_label ? String(r.bates_label) : undefined,
        sectionTitle: r.section_title ? String(r.section_title) : undefined,
        paragraphStart: Number(r.paragraph_start ?? 1),
        paragraphEnd:
          r.paragraph_end !== null && r.paragraph_end !== undefined
            ? Number(r.paragraph_end)
            : undefined,
        text: String(r.text ?? ''),
        tokenCount: Number(r.token_count ?? 1),
        termFreq,
      });
    }
    stmt.free();
    return chunks;
  }

  listDocumentChunksForDocument(documentId: string): DocumentChunkRecord[] {
    const stmt = this.db.prepare(
      `SELECT * FROM document_chunks WHERE document_id = ? ORDER BY page_number ASC, chunk_index ASC`
    );
    stmt.bind([documentId]);
    const chunks: DocumentChunkRecord[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      let termFreq: Record<string, number> = {};
      if (r.term_freq_json) {
        try {
          termFreq = JSON.parse(String(r.term_freq_json)) as Record<string, number>;
        } catch {
          termFreq = {};
        }
      }
      chunks.push({
        id: String(r.id),
        documentId: String(r.document_id),
        matterId: String(r.matter_id),
        pageNumber: Number(r.page_number),
        chunkIndex: Number(r.chunk_index ?? 0),
        batesLabel: r.bates_label ? String(r.bates_label) : undefined,
        sectionTitle: r.section_title ? String(r.section_title) : undefined,
        paragraphStart: Number(r.paragraph_start ?? 1),
        paragraphEnd:
          r.paragraph_end !== null && r.paragraph_end !== undefined
            ? Number(r.paragraph_end)
            : undefined,
        text: String(r.text ?? ''),
        tokenCount: Number(r.token_count ?? 1),
        termFreq,
      });
    }
    stmt.free();
    return chunks;
  }

  saveDocumentBlob(docId: string, ext: string, buffer: Buffer): string {
    const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'pdf';
    const blobsDir = path.join(this.storageDir, 'document_blobs');
    if (!fs.existsSync(blobsDir)) {
      fs.mkdirSync(blobsDir, { recursive: true });
    }
    const safeId = docId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const blobPath = path.join(blobsDir, `${safeId}.${safeExt}`);
    fs.writeFileSync(blobPath, buffer);
    return blobPath;
  }

  getDocument(docId: string): MatterDocument | null {
    const stmt = this.db.prepare('SELECT * FROM documents WHERE id = ?');
    stmt.bind([docId]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const r = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();
    const id = String(r.id);
    const content = String(r.content);
    const batesRange = String(r.bates_range);
    const pageCount = Number(r.page_count);
    const existingPages = this.listDocumentPages(id);
    const pages =
      existingPages.length > 0
        ? existingPages
        : deriveDocumentPagesFromContent(content, { batesRange, pageCount }).map((p) => ({
            id: `${id}-p${p.pageNumber}`,
            documentId: id,
            pageNumber: p.pageNumber,
            batesLabel: p.batesLabel,
            sectionTitle: p.sectionTitle,
            paragraphStart: p.paragraphStart,
            paragraphEnd: p.paragraphEnd,
            text: p.text,
          }));
    return {
      id,
      matterId: String(r.matter_id),
      title: String(r.title),
      fileName: String(r.file_name),
      relativePath: r.relative_path ? String(r.relative_path) : undefined,
      exhibitGroup: r.exhibit_group ? String(r.exhibit_group) : undefined,
      sourceFilePath: r.source_file_path ? String(r.source_file_path) : undefined,
      fileMtimeMs:
        r.file_mtime_ms !== null && r.file_mtime_ms !== undefined
          ? Number(r.file_mtime_ms)
          : undefined,
      fileSizeBytes:
        r.file_size_bytes !== null && r.file_size_bytes !== undefined
          ? Number(r.file_size_bytes)
          : undefined,
      contentSha256: r.content_sha256 ? String(r.content_sha256) : undefined,
      extractionStatus: r.extraction_status
        ? (String(r.extraction_status) as DocumentExtractionStatus)
        : undefined,
      category: r.category as MatterDocument['category'],
      batesRange,
      pageCount,
      summary: String(r.summary),
      content,
      pages,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listDocuments(matterId: string): MatterDocument[] {
    const pagesByDocId = this.listDocumentPagesForMatter(matterId);
    const stmt = this.db.prepare(
      'SELECT * FROM documents WHERE matter_id = ? ORDER BY file_name ASC'
    );
    stmt.bind([matterId]);
    const docs: MatterDocument[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      const id = String(r.id);
      const content = String(r.content);
      const batesRange = String(r.bates_range);
      const pageCount = Number(r.page_count);
      const pages =
        pagesByDocId.get(id) ??
        deriveDocumentPagesFromContent(content, { batesRange, pageCount }).map(
          (p) => ({
            id: `${id}-p${p.pageNumber}`,
            documentId: id,
            pageNumber: p.pageNumber,
            batesLabel: p.batesLabel,
            sectionTitle: p.sectionTitle,
            paragraphStart: p.paragraphStart,
            paragraphEnd: p.paragraphEnd,
            text: p.text,
          })
        );
      docs.push({
        id,
        matterId: String(r.matter_id),
        title: String(r.title),
        fileName: String(r.file_name),
        relativePath: r.relative_path ? String(r.relative_path) : undefined,
        exhibitGroup: r.exhibit_group ? String(r.exhibit_group) : undefined,
        sourceFilePath: r.source_file_path ? String(r.source_file_path) : undefined,
        fileMtimeMs:
          r.file_mtime_ms !== null && r.file_mtime_ms !== undefined
            ? Number(r.file_mtime_ms)
            : undefined,
        fileSizeBytes:
          r.file_size_bytes !== null && r.file_size_bytes !== undefined
            ? Number(r.file_size_bytes)
            : undefined,
        contentSha256: r.content_sha256 ? String(r.content_sha256) : undefined,
        extractionStatus: r.extraction_status
          ? (String(r.extraction_status) as DocumentExtractionStatus)
          : undefined,
        category: r.category as MatterDocument['category'],
        batesRange,
        pageCount,
        summary: String(r.summary),
        content,
        pages,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      });
    }
    stmt.free();
    return docs;
  }

  insertDocument(doc: MatterDocument, flush = true): MatterDocument {
    const pagesToStore: Array<ParsedDocumentPage | DocumentPageAnchor> =
      doc.pages && doc.pages.length > 0
        ? doc.pages
        : deriveDocumentPagesFromContent(doc.content, {
            batesRange: doc.batesRange,
            pageCount: doc.pageCount,
          });
    const effectivePageCount = Math.max(
      1,
      doc.pageCount || 1,
      pagesToStore.length
    );

    const inferredExtractionStatus: DocumentExtractionStatus =
      doc.extractionStatus ??
      (doc.content.includes(
        '[Note: This PDF appears to be a scanned image without an embedded text layer.]'
      )
        ? 'scanned_no_text'
        : 'indexed');

    this.db.run(
      `INSERT OR REPLACE INTO documents (
        id, matter_id, title, file_name, relative_path, exhibit_group,
        source_file_path, file_mtime_ms, file_size_bytes, content_sha256, extraction_status,
        category, bates_range, page_count, summary, content, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        doc.id,
        doc.matterId,
        doc.title,
        doc.fileName,
        doc.relativePath ?? null,
        doc.exhibitGroup ?? null,
        doc.sourceFilePath ?? null,
        doc.fileMtimeMs ?? null,
        doc.fileSizeBytes ?? null,
        doc.contentSha256 ?? null,
        inferredExtractionStatus,
        doc.category,
        doc.batesRange,
        effectivePageCount,
        doc.summary,
        doc.content,
        doc.createdAt,
        doc.updatedAt,
      ]
    );
    const savedPages = this.replaceDocumentPages(
      doc.id,
      pagesToStore,
      doc.batesRange,
      false
    );
    if (inferredExtractionStatus === 'scanned_no_text') {
      this.db.run('DELETE FROM document_chunks WHERE document_id = ?', [doc.id]);
    } else {
      this.replaceDocumentChunks(doc.id, doc.matterId, savedPages, false);
    }
    if (flush) this.persist();
    return {
      ...doc,
      extractionStatus: inferredExtractionStatus,
      pageCount: effectivePageCount,
      pages: savedPages,
    };
  }

  deleteDocument(docId: string, flush = true): boolean {
    const existing = this.getDocument(docId);
    if (!existing) return false;
    this.db.run('DELETE FROM document_chunks WHERE document_id = ?', [docId]);
    this.db.run('DELETE FROM document_pages WHERE document_id = ?', [docId]);
    this.db.run('DELETE FROM document_versions WHERE document_id = ?', [docId]);
    this.db.run('DELETE FROM documents WHERE id = ?', [docId]);
    try {
      const blobsDir = path.join(this.storageDir, 'document_blobs');
      if (fs.existsSync(blobsDir)) {
        const safePrefix = `${docId.replace(/[^a-zA-Z0-9._-]/g, '_')}.`;
        for (const file of fs.readdirSync(blobsDir)) {
          if (file.startsWith(safePrefix)) {
            fs.unlinkSync(path.join(blobsDir, file));
          }
        }
      }
    } catch {
      // Best-effort blob cleanup
    }
    if (flush) this.persist();
    return true;
  }

  updateDocument(
    docId: string,
    payload: {
      title?: string;
      fileName?: string;
      content?: string;
      category?: DocumentCategory;
      batesRange?: string;
      summary?: string;
      pageCount?: number;
      pages?: ParsedDocumentPage[];
      relativePath?: string;
      exhibitGroup?: string;
      sourceFilePath?: string;
      fileMtimeMs?: number;
      fileSizeBytes?: number;
      contentSha256?: string;
      extractionStatus?: DocumentExtractionStatus;
    },
    flush = true
  ): MatterDocument | null {
    const stmt = this.db.prepare('SELECT * FROM documents WHERE id = ?');
    stmt.bind([docId]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const r = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();

    const newContent = payload.content !== undefined ? payload.content : String(r.content);
    const oldBatesRange = String(r.bates_range || '');
    const newBatesRange =
      payload.batesRange !== undefined ? payload.batesRange.trim() : oldBatesRange;
    const oldParsedRange = parseBatesRange(oldBatesRange);
    const newParsedRange = parseBatesRange(newBatesRange);

    let derivedPages: Array<ParsedDocumentPage | DocumentPageAnchor>;
    if (payload.pages) {
      derivedPages = payload.pages;
    } else if (payload.content === undefined) {
      // Preserve real PDF/DOCX page boundaries when only metadata (title, category, batesRange, summary) changed
      const existingPages = this.listDocumentPages(docId);
      if (existingPages.length > 0) {
        derivedPages =
          payload.batesRange !== undefined
            ? existingPages.map((p) => {
                const oldDerivedLabel = formatBatesForPage(oldParsedRange, p.pageNumber);
                const newDerivedLabel = formatBatesForPage(newParsedRange, p.pageNumber);
                // Replace label if it was absent or came from the old batesRange; keep distinct embedded Bates stamps
                const shouldUpdateLabel =
                  !p.batesLabel ||
                  (oldDerivedLabel !== undefined &&
                    p.batesLabel.toUpperCase() === oldDerivedLabel.toUpperCase());
                return {
                  ...p,
                  batesLabel: shouldUpdateLabel
                    ? newDerivedLabel ?? p.batesLabel
                    : p.batesLabel,
                };
              })
            : existingPages;
      } else {
        derivedPages = deriveDocumentPagesFromContent(newContent, {
          batesRange: newBatesRange,
        });
      }
    } else {
      derivedPages = deriveDocumentPagesFromContent(newContent, {
        batesRange: newBatesRange,
      });
    }

    const updated: MatterDocument = {
      id: String(r.id),
      matterId: String(r.matter_id),
      title: payload.title !== undefined ? payload.title.trim() : String(r.title),
      fileName: payload.fileName !== undefined ? payload.fileName.trim() : String(r.file_name),
      relativePath:
        payload.relativePath !== undefined
          ? payload.relativePath
          : r.relative_path
          ? String(r.relative_path)
          : undefined,
      exhibitGroup:
        payload.exhibitGroup !== undefined
          ? payload.exhibitGroup
          : r.exhibit_group
          ? String(r.exhibit_group)
          : undefined,
      sourceFilePath:
        payload.sourceFilePath !== undefined
          ? payload.sourceFilePath
          : r.source_file_path
          ? String(r.source_file_path)
          : undefined,
      fileMtimeMs:
        payload.fileMtimeMs !== undefined
          ? payload.fileMtimeMs
          : r.file_mtime_ms !== null && r.file_mtime_ms !== undefined
          ? Number(r.file_mtime_ms)
          : undefined,
      fileSizeBytes:
        payload.fileSizeBytes !== undefined
          ? payload.fileSizeBytes
          : r.file_size_bytes !== null && r.file_size_bytes !== undefined
          ? Number(r.file_size_bytes)
          : undefined,
      contentSha256:
        payload.contentSha256 !== undefined
          ? payload.contentSha256
          : r.content_sha256
          ? String(r.content_sha256)
          : undefined,
      extractionStatus:
        payload.extractionStatus !== undefined
          ? payload.extractionStatus
          : r.extraction_status
          ? (String(r.extraction_status) as DocumentExtractionStatus)
          : undefined,
      category: (payload.category || r.category) as DocumentCategory,
      batesRange: newBatesRange,
      pageCount: Math.max(
        1,
        payload.pageCount || 1,
        derivedPages.length,
        payload.content === undefined ? Number(r.page_count || 1) : 1
      ),
      summary: payload.summary !== undefined ? payload.summary.trim() : String(r.summary),
      content: newContent,
      pages: derivedPages.map((p) => ({
        id: 'id' in p && p.id ? p.id : `${docId}-p${p.pageNumber}`,
        documentId: docId,
        pageNumber: p.pageNumber,
        batesLabel: p.batesLabel,
        sectionTitle: p.sectionTitle,
        paragraphStart: p.paragraphStart,
        paragraphEnd: p.paragraphEnd,
        text: p.text,
      })),
      createdAt: String(r.created_at),
      updatedAt: new Date().toISOString(),
    };

    return this.insertDocument(updated, flush);
  }

  listDocumentVersions(matterId: string): DocumentVersion[] {
    const stmt = this.db.prepare(
      'SELECT * FROM document_versions WHERE matter_id = ? ORDER BY version_number DESC'
    );
    stmt.bind([matterId]);
    const versions: DocumentVersion[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      versions.push({
        id: String(r.id),
        documentId: String(r.document_id),
        matterId: String(r.matter_id),
        versionNumber: Number(r.version_number),
        title: String(r.title),
        content: String(r.content),
        previousContent: String(r.previous_content),
        rationaleSummary: String(r.rationale_summary),
        createdByModel: String(r.created_by_model),
        createdAt: String(r.created_at),
      });
    }
    stmt.free();
    return versions;
  }

  insertDocumentVersion(ver: DocumentVersion, flush = true): DocumentVersion {
    this.db.run(
      `INSERT OR REPLACE INTO document_versions (id, document_id, matter_id, version_number, title, content, previous_content, rationale_summary, created_by_model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ver.id,
        ver.documentId,
        ver.matterId,
        ver.versionNumber,
        ver.title,
        ver.content,
        ver.previousContent,
        ver.rationaleSummary,
        ver.createdByModel,
        ver.createdAt,
      ]
    );
    if (flush) this.persist();
    return ver;
  }

  // --- Chronology Facts ---
  listChronologyFacts(matterId: string): ChronologyFact[] {
    const stmt = this.db.prepare(
      'SELECT * FROM chronology_facts WHERE matter_id = ? ORDER BY fact_date ASC'
    );
    stmt.bind([matterId]);
    const facts: ChronologyFact[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, string>;
      facts.push({
        id: r.id,
        matterId: r.matter_id,
        factDate: r.fact_date,
        eventDescription: r.event_description,
        sourceCitation: r.source_citation,
        status: r.status as ChronologyFact['status'],
        createdAt: r.created_at,
      });
    }
    stmt.free();
    return facts;
  }

  insertChronologyFact(fact: ChronologyFact, flush = true): ChronologyFact {
    this.db.run(
      `INSERT OR REPLACE INTO chronology_facts (id, matter_id, fact_date, event_description, source_citation, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        fact.id,
        fact.matterId,
        fact.factDate,
        fact.eventDescription,
        fact.sourceCitation,
        fact.status,
        fact.createdAt,
      ]
    );
    if (flush) this.persist();
    return fact;
  }

  // --- Case Issues & Focused Counsel Inquiries ---
  private mapRowToIssue(r: Record<string, unknown>): MatterIssue {
    return {
      id: String(r.id),
      matterId: String(r.matter_id),
      title: String(r.title),
      practiceArea: String(r.practice_area) as PracticeAreaId,
      description: r.description ? String(r.description) : undefined,
      specialistRole: r.specialist_role ? String(r.specialist_role) : undefined,
      parentIssueId: r.parent_issue_id ? String(r.parent_issue_id) : undefined,
      relationshipToParent:
        r.relationship_to_parent === 'fork' || r.relationship_to_parent === 'specialist'
          ? r.relationship_to_parent
          : undefined,
      forkedFromMessageId: r.forked_from_message_id
        ? String(r.forked_from_message_id)
        : undefined,
      settled: Boolean(r.settled),
      settledAt: r.settled_at ? String(r.settled_at) : undefined,
      status: (r.status === 'synthesized' ? 'synthesized' : 'open') as 'open' | 'synthesized',
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listIssues(matterId: string): MatterIssue[] {
    const stmt = this.db.prepare(
      'SELECT * FROM matter_issues WHERE matter_id = ? ORDER BY created_at ASC'
    );
    stmt.bind([matterId]);
    const issues: MatterIssue[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      issues.push(this.mapRowToIssue(r));
    }
    stmt.free();
    return issues;
  }

  listAllIssues(): MatterIssue[] {
    const stmt = this.db.prepare('SELECT * FROM matter_issues ORDER BY updated_at DESC');
    const issues: MatterIssue[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      issues.push(this.mapRowToIssue(r));
    }
    stmt.free();
    return issues;
  }

  getIssue(issueId: string): MatterIssue | null {
    const stmt = this.db.prepare('SELECT * FROM matter_issues WHERE id = ?');
    stmt.bind([issueId]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const r = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();
    return this.mapRowToIssue(r);
  }

  insertIssue(issue: MatterIssue, flush = true): MatterIssue {
    this.db.run(
      `INSERT OR REPLACE INTO matter_issues (
        id, matter_id, title, practice_area, description, specialist_role,
        parent_issue_id, relationship_to_parent, forked_from_message_id,
        settled, settled_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        issue.id,
        issue.matterId,
        issue.title,
        issue.practiceArea,
        issue.description ?? null,
        issue.specialistRole ?? null,
        issue.parentIssueId ?? null,
        issue.relationshipToParent ?? null,
        issue.forkedFromMessageId ?? null,
        issue.settled ? 1 : 0,
        issue.settledAt ?? null,
        issue.status ?? 'open',
        issue.createdAt,
        issue.updatedAt,
      ]
    );
    if (flush) this.persist();
    return issue;
  }

  setIssueSettled(
    issueId: string,
    settled: boolean,
    flush = true
  ): MatterIssue | null {
    const existing = this.getIssue(issueId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated: MatterIssue = {
      ...existing,
      settled,
      settledAt: settled ? now : undefined,
      updatedAt: now,
    };
    return this.insertIssue(updated, flush);
  }

  /**
   * Forks a new Case Issue from an existing conversation checkpoint (or from the matter's
   * primary stream), copying the prior messages up to `upToMessageId` into the new Case Issue
   * just like T3 Code's `t3_thread_transfer({ action: 'fork' })`.
   */
  forkIssue(payload: {
    matterId: string;
    sourceIssueId?: string | null;
    upToMessageId?: string;
    title: string;
    practiceArea?: PracticeAreaId;
    specialistRole?: string;
    description?: string;
    relationshipToParent?: 'fork' | 'specialist';
  }): MatterIssue {
    const matter = this.getMatter(payload.matterId);
    const now = new Date().toISOString();
    const newIssueId = `issue-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const allMatterMessages = this.listMessages(payload.matterId);
    const sourceMessages = payload.sourceIssueId
      ? allMatterMessages.filter((m) => m.issueId === payload.sourceIssueId)
      : allMatterMessages.filter((m) => !m.issueId);

    let messagesToCopy = sourceMessages;
    if (payload.upToMessageId) {
      const stopIdx = sourceMessages.findIndex((m) => m.id === payload.upToMessageId);
      if (stopIdx >= 0) {
        messagesToCopy = sourceMessages.slice(0, stopIdx + 1);
      }
    }

    const newIssue: MatterIssue = {
      id: newIssueId,
      matterId: payload.matterId,
      title: payload.title.trim() || 'Forked Case Issue',
      practiceArea: payload.practiceArea || matter?.practiceArea || 'vt_suppression_art11',
      description: payload.description?.trim() || undefined,
      specialistRole: payload.specialistRole?.trim() || undefined,
      parentIssueId: payload.sourceIssueId || 'primary',
      relationshipToParent: payload.relationshipToParent || 'fork',
      forkedFromMessageId: payload.upToMessageId,
      settled: false,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    };

    this.insertIssue(newIssue, false);

    messagesToCopy.forEach((msg, index) => {
      const clonedMsg: LegalMessage = {
        ...msg,
        id: `msg-fork-${newIssueId}-${index}-${Math.random().toString(36).slice(2, 6)}`,
        matterId: payload.matterId,
        issueId: newIssueId,
      };
      this.insertMessage(clonedMsg, false);
    });

    this.setActiveIssueId(payload.matterId, newIssueId, false);
    this.persist();
    return newIssue;
  }

  updateIssueStatus(
    issueId: string,
    status: 'open' | 'synthesized',
    flush = true
  ): MatterIssue | null {
    const existing = this.getIssue(issueId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const updated: MatterIssue = {
      ...existing,
      status,
      settled: status === 'synthesized' ? true : existing.settled,
      settledAt: status === 'synthesized' ? existing.settledAt || now : existing.settledAt,
      updatedAt: now,
    };
    return this.insertIssue(updated, flush);
  }

  deleteIssue(issueId: string, flush = true): void {
    const existing = this.getIssue(issueId);
    this.db.run('DELETE FROM messages WHERE issue_id = ?', [issueId]);
    this.db.run('DELETE FROM matter_issues WHERE id = ?', [issueId]);
    if (existing) {
      const currentActive = this.getActiveIssueId(existing.matterId);
      if (currentActive === issueId) {
        this.setActiveIssueId(existing.matterId, null, false);
      }
    }
    if (flush) this.persist();
  }

  getActiveIssueId(matterId: string): string | null {
    if (!matterId) return null;
    const val = this.getKeyValue<string | null>(`active_issue_${matterId}`);
    if (!val) return null;
    return this.getIssue(val) ? val : null;
  }

  setActiveIssueId(matterId: string, issueId: string | null, flush = true): void {
    if (!matterId) return;
    this.setKeyValue(`active_issue_${matterId}`, issueId, flush);
  }

  // --- Matter Analysis Messages ---
  listMessages(matterId: string, issueId?: string | null): LegalMessage[] {
    const stmt = issueId
      ? this.db.prepare(
          'SELECT * FROM messages WHERE matter_id = ? AND issue_id = ? ORDER BY created_at ASC'
        )
      : this.db.prepare(
          'SELECT * FROM messages WHERE matter_id = ? ORDER BY created_at ASC'
        );
    stmt.bind(issueId ? [matterId, issueId] : [matterId]);
    const messages: LegalMessage[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      const rawContent = String(r.content ?? '');
      const initialDraft = r.initial_draft_before_review
        ? String(r.initial_draft_before_review)
        : undefined;
      const effectiveContent =
        r.role === 'assistant' && !rawContent.trim() && initialDraft
          ? initialDraft
          : rawContent;
      messages.push({
        id: String(r.id),
        matterId: String(r.matter_id),
        issueId: r.issue_id ? String(r.issue_id) : undefined,
        role: r.role as 'user' | 'assistant',
        content: effectiveContent,
        category: (r.category ? String(r.category) : undefined) as LegalMessage['category'],
        isEditedByAttorney: Boolean(r.is_edited),
        initialDraftBeforeReview: initialDraft,
        primaryProvider: r.primary_provider
          ? (String(r.primary_provider) as LLMProviderId)
          : undefined,
        primaryModel: r.primary_model ? String(r.primary_model) : undefined,
        reviewModeUsed: r.review_mode_used
          ? (String(r.review_mode_used) as LegalMessage['reviewModeUsed'])
          : undefined,
        assembledSystemPromptSnapshot: r.assembled_system_prompt_snapshot
          ? String(r.assembled_system_prompt_snapshot)
          : undefined,
        toolCalls: JSON.parse(String(r.tool_calls_json || '[]')),
        adversarialReviews: JSON.parse(String(r.adversarial_reviews_json || '[]')),
        citationAudit: r.citation_audit_json
          ? (JSON.parse(String(r.citation_audit_json)) as CitationAuditEntry[])
          : undefined,
        revisionRoundsCompleted: Number(r.revision_rounds_completed ?? 0),
        durationMs:
          r.duration_ms !== null && r.duration_ms !== undefined
            ? Number(r.duration_ms)
            : undefined,
        routeTier: r.route_tier ? (String(r.route_tier) as RouteTier) : undefined,
        routingLogId: r.routing_log_id ? String(r.routing_log_id) : undefined,
        piiAudit: r.pii_audit_json ? JSON.parse(String(r.pii_audit_json)) : undefined,
        createdAt: String(r.created_at),
      });
    }
    stmt.free();
    return messages;
  }

  getMessage(messageId: string): LegalMessage | null {
    const stmt = this.db.prepare('SELECT * FROM messages WHERE id = ?');
    stmt.bind([messageId]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const r = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();
    const rawContent = String(r.content ?? '');
    const initialDraft = r.initial_draft_before_review
      ? String(r.initial_draft_before_review)
      : undefined;
    const effectiveContent =
      r.role === 'assistant' && !rawContent.trim() && initialDraft
        ? initialDraft
        : rawContent;
    return {
      id: String(r.id),
      matterId: String(r.matter_id),
      issueId: r.issue_id ? String(r.issue_id) : undefined,
      role: r.role as 'user' | 'assistant',
      content: effectiveContent,
      category: (r.category ? String(r.category) : undefined) as LegalMessage['category'],
      isEditedByAttorney: Boolean(r.is_edited),
      initialDraftBeforeReview: initialDraft,
      primaryProvider: r.primary_provider
        ? (String(r.primary_provider) as LLMProviderId)
        : undefined,
      primaryModel: r.primary_model ? String(r.primary_model) : undefined,
      reviewModeUsed: r.review_mode_used
        ? (String(r.review_mode_used) as LegalMessage['reviewModeUsed'])
        : undefined,
      assembledSystemPromptSnapshot: r.assembled_system_prompt_snapshot
        ? String(r.assembled_system_prompt_snapshot)
        : undefined,
      toolCalls: JSON.parse(String(r.tool_calls_json || '[]')),
      adversarialReviews: JSON.parse(String(r.adversarial_reviews_json || '[]')),
      citationAudit: r.citation_audit_json
        ? (JSON.parse(String(r.citation_audit_json)) as CitationAuditEntry[])
        : undefined,
      revisionRoundsCompleted: Number(r.revision_rounds_completed ?? 0),
      durationMs:
        r.duration_ms !== null && r.duration_ms !== undefined
          ? Number(r.duration_ms)
          : undefined,
      routeTier: r.route_tier ? (String(r.route_tier) as RouteTier) : undefined,
      routingLogId: r.routing_log_id ? String(r.routing_log_id) : undefined,
      piiAudit: r.pii_audit_json ? JSON.parse(String(r.pii_audit_json)) : undefined,
      createdAt: String(r.created_at),
    };
  }

  insertMessage(msg: LegalMessage, flush = true): LegalMessage {
    this.db.run(
      `INSERT OR REPLACE INTO messages (
        id, matter_id, issue_id, role, content, category, is_edited, initial_draft_before_review,
        primary_provider, primary_model, review_mode_used,
        assembled_system_prompt_snapshot, tool_calls_json, adversarial_reviews_json, citation_audit_json,
        revision_rounds_completed, duration_ms, route_tier, routing_log_id, pii_audit_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        msg.id,
        msg.matterId,
        msg.issueId ?? null,
        msg.role,
        msg.content,
        msg.category ?? null,
        msg.isEditedByAttorney ? 1 : 0,
        msg.initialDraftBeforeReview ?? null,
        msg.primaryProvider ?? null,
        msg.primaryModel ?? null,
        msg.reviewModeUsed ?? null,
        msg.assembledSystemPromptSnapshot ?? null,
        JSON.stringify(msg.toolCalls ?? []),
        JSON.stringify(msg.adversarialReviews ?? []),
        msg.citationAudit ? JSON.stringify(msg.citationAudit) : null,
        msg.revisionRoundsCompleted ?? 0,
        msg.durationMs ?? null,
        msg.routeTier ?? null,
        msg.routingLogId ?? null,
        msg.piiAudit ? JSON.stringify(msg.piiAudit) : null,
        msg.createdAt,
      ]
    );
    if (flush) this.persist();
    return msg;
  }

  updateMessageReviewState(
    messageId: string,
    updates: {
      adversarialReviews: AdversarialReviewRecord[];
      citationAudit?: CitationAuditEntry[];
      toolCalls?: ToolCallRecord[];
    },
    flush = true
  ): LegalMessage | null {
    const existing = this.getMessage(messageId);
    if (!existing) return null;
    const next: LegalMessage = {
      ...existing,
      adversarialReviews: updates.adversarialReviews,
      ...(updates.citationAudit !== undefined
        ? { citationAudit: updates.citationAudit }
        : {}),
      ...(updates.toolCalls !== undefined ? { toolCalls: updates.toolCalls } : {}),
    };
    this.db.run(
      `UPDATE messages
       SET adversarial_reviews_json = ?,
           citation_audit_json = ?,
           tool_calls_json = ?
       WHERE id = ?`,
      [
        JSON.stringify(next.adversarialReviews ?? []),
        next.citationAudit ? JSON.stringify(next.citationAudit) : null,
        JSON.stringify(next.toolCalls ?? []),
        messageId,
      ]
    );
    if (flush) this.persist();
    return next;
  }

  getCitationCache<T>(
    cacheKey: string,
    maxAgeMs = 7 * 24 * 60 * 60 * 1000
  ): T | null {
    try {
      const stmt = this.db.prepare(
        'SELECT payload_json, cached_at FROM citation_cache WHERE cache_key = ?'
      );
      stmt.bind([cacheKey]);
      if (!stmt.step()) {
        stmt.free();
        return null;
      }
      const r = stmt.getAsObject() as { payload_json?: string; cached_at?: string };
      stmt.free();
      if (!r.payload_json || !r.cached_at) return null;
      const age = Date.now() - new Date(String(r.cached_at)).getTime();
      if (!Number.isFinite(age) || age > maxAgeMs) return null;
      return JSON.parse(String(r.payload_json)) as T;
    } catch {
      return null;
    }
  }

  setCitationCache<T>(cacheKey: string, payload: T, flush = true): void {
    try {
      this.db.run(
        `INSERT OR REPLACE INTO citation_cache (cache_key, payload_json, cached_at)
         VALUES (?, ?, ?)`,
        [cacheKey, JSON.stringify(payload), new Date().toISOString()]
      );
      if (flush) this.persist();
    } catch {
      // Cache writes are best-effort
    }
  }

  updateMessageContent(
    messageId: string,
    content: string,
    flush = true
  ): LegalMessage | null {
    const stmt = this.db.prepare('SELECT * FROM messages WHERE id = ?');
    stmt.bind([messageId]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const r = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();

    this.db.run('UPDATE messages SET content = ?, is_edited = 1 WHERE id = ?', [
      content,
      messageId,
    ]);
    if (flush) this.persist();

    return {
      id: String(r.id),
      matterId: String(r.matter_id),
      issueId: r.issue_id ? String(r.issue_id) : undefined,
      role: r.role as 'user' | 'assistant',
      content,
      category: (r.category ? String(r.category) : undefined) as LegalMessage['category'],
      isEditedByAttorney: true,
      initialDraftBeforeReview: r.initial_draft_before_review
        ? String(r.initial_draft_before_review)
        : undefined,
      primaryProvider: r.primary_provider as LLMProviderId,
      primaryModel: r.primary_model ? String(r.primary_model) : undefined,
      reviewModeUsed: r.review_mode_used as AdversarialReviewMode,
      assembledSystemPromptSnapshot: r.assembled_system_prompt_snapshot
        ? String(r.assembled_system_prompt_snapshot)
        : undefined,
      toolCalls: r.tool_calls_json ? JSON.parse(String(r.tool_calls_json)) : [],
      adversarialReviews: r.adversarial_reviews_json
        ? JSON.parse(String(r.adversarial_reviews_json))
        : [],
      citationAudit: r.citation_audit_json
        ? (JSON.parse(String(r.citation_audit_json)) as CitationAuditEntry[])
        : undefined,
      revisionRoundsCompleted: Number(r.revision_rounds_completed || 0),
      durationMs:
        r.duration_ms !== null && r.duration_ms !== undefined
          ? Number(r.duration_ms)
          : undefined,
      routeTier: r.route_tier ? (String(r.route_tier) as RouteTier) : undefined,
      routingLogId: r.routing_log_id ? String(r.routing_log_id) : undefined,
      piiAudit: r.pii_audit_json ? JSON.parse(String(r.pii_audit_json)) : undefined,
      createdAt: String(r.created_at),
    };
  }

  updateDocumentVersionContent(
    versionId: string,
    content: string,
    flush = true
  ): DocumentVersion | null {
    const stmt = this.db.prepare('SELECT * FROM document_versions WHERE id = ?');
    stmt.bind([versionId]);
    if (!stmt.step()) {
      stmt.free();
      return null;
    }
    const r = stmt.getAsObject() as Record<string, unknown>;
    stmt.free();

    this.db.run('UPDATE document_versions SET content = ? WHERE id = ?', [content, versionId]);

    const docId = String(r.document_id);
    if (docId) {
      this.updateDocument(docId, { content }, false);
    }

    if (flush) this.persist();

    return {
      id: String(r.id),
      documentId: docId,
      matterId: String(r.matter_id),
      versionNumber: Number(r.version_number),
      title: String(r.title),
      content,
      previousContent: r.previous_content ? String(r.previous_content) : '',
      rationaleSummary: String(r.rationale_summary),
      createdByModel: String(r.created_by_model),
      createdAt: String(r.created_at),
    };
  }

  // --- Practitioner Profiles & User-Governed System Prompts ---
  getSystemPromptSettings(): SystemPromptSettings {
    const stored = this.getKeyValue<SystemPromptSettings>('system_prompt_settings');
    if (
      !stored ||
      !Array.isArray(stored.profiles) ||
      stored.profiles.length === 0
    ) {
      return DEFAULT_SYSTEM_PROMPT_SETTINGS;
    }
    return stored;
  }

  selectPractitionerProfile(profileId: PractitionerProfileId): SystemPromptSettings {
    const current = this.getSystemPromptSettings();
    const targetProfile: PractitionerProfile =
      current.profiles.find((p) => p.id === profileId) ??
      DEFAULT_PRACTITIONER_PROFILES.find((p) => p.id === profileId) ??
      DEFAULT_PRACTITIONER_PROFILES[0];

    const updated: SystemPromptSettings = {
      ...current,
      id: targetProfile.id,
      activeProfileId: targetProfile.id,
      coreLegalMandate: targetProfile.coreLegalMandate,
      practiceAreaPresets: targetProfile.practiceAreaPresets,
      activePracticeAreaId: targetProfile.activePracticeAreaId,
      criticCitationAuditorPrompt: targetProfile.criticCitationAuditorPrompt,
      criticOpposingCounselPrompt: targetProfile.criticOpposingCounselPrompt,
      updatedAt: new Date().toISOString(),
    };
    this.setKeyValue('system_prompt_settings', updated, true);
    return updated;
  }

  saveSystemPromptSettings(
    updated: Partial<SystemPromptSettings>
  ): SystemPromptSettings {
    const current = this.getSystemPromptSettings();
    const nextCore = updated.coreLegalMandate ?? current.coreLegalMandate;
    const nextPresets = updated.practiceAreaPresets ?? current.practiceAreaPresets;
    const nextActivePractice =
      updated.activePracticeAreaId ?? current.activePracticeAreaId;
    const nextAuditor =
      updated.criticCitationAuditorPrompt ?? current.criticCitationAuditorPrompt;
    const nextOpposing =
      updated.criticOpposingCounselPrompt ?? current.criticOpposingCounselPrompt;
    const activeProfileId = updated.activeProfileId ?? current.activeProfileId;

    const updatedProfiles = current.profiles.map((prof) =>
      prof.id === activeProfileId
        ? {
            ...prof,
            coreLegalMandate: nextCore,
            practiceAreaPresets: nextPresets,
            activePracticeAreaId: nextActivePractice,
            criticCitationAuditorPrompt: nextAuditor,
            criticOpposingCounselPrompt: nextOpposing,
          }
        : prof
    );

    const merged: SystemPromptSettings = {
      ...current,
      ...updated,
      activeProfileId,
      profiles: updatedProfiles,
      coreLegalMandate: nextCore,
      practiceAreaPresets: nextPresets,
      activePracticeAreaId: nextActivePractice,
      criticCitationAuditorPrompt: nextAuditor,
      criticOpposingCounselPrompt: nextOpposing,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.setKeyValue('system_prompt_settings', merged, true);
    return merged;
  }

  resetSystemPromptSettingsToDefault(): SystemPromptSettings {
    const current = this.getSystemPromptSettings();
    const activeId = current.activeProfileId || 'vt-criminal-defense';
    const defaultProfile =
      DEFAULT_PRACTITIONER_PROFILES.find((p) => p.id === activeId) ??
      DEFAULT_PRACTITIONER_PROFILES[0];

    const fresh: SystemPromptSettings = {
      id: defaultProfile.id,
      version: 1,
      activeProfileId: defaultProfile.id,
      profiles: JSON.parse(JSON.stringify(DEFAULT_PRACTITIONER_PROFILES)),
      coreLegalMandate: defaultProfile.coreLegalMandate,
      practiceAreaPresets: JSON.parse(
        JSON.stringify(defaultProfile.practiceAreaPresets)
      ),
      activePracticeAreaId: defaultProfile.activePracticeAreaId,
      criticCitationAuditorPrompt: defaultProfile.criticCitationAuditorPrompt,
      criticOpposingCounselPrompt: defaultProfile.criticOpposingCounselPrompt,
      updatedAt: new Date().toISOString(),
    };
    this.setKeyValue('system_prompt_settings', fresh, true);
    return fresh;
  }

  // --- Dynamic Provider Resolution & Adversarial Config ---
  resolveBestAvailableProvider(preferredId?: LLMProviderId): {
    providerId: LLMProviderId;
    model: string;
  } {
    const configs = this.listProviderConfigs();

    // 1. If preferredId is ready and authenticated, keep it
    if (preferredId) {
      const match = configs.find((p) => p.id === preferredId);
      if (match && match.hasApiKey) {
        return { providerId: match.id, model: match.defaultModel };
      }
    }

    // 2. Look for ready CLI agent harnesses in priority order: codex-cli -> agy-acp -> claude-cli
    const codex = configs.find((p) => p.id === 'codex-cli');
    if (codex && codex.hasApiKey) {
      return { providerId: 'codex-cli', model: codex.defaultModel };
    }
    const agy = configs.find((p) => p.id === 'agy-acp');
    if (agy && agy.hasApiKey) {
      return { providerId: 'agy-acp', model: agy.defaultModel };
    }
    const claude = configs.find((p) => p.id === 'claude-cli');
    if (claude && claude.hasApiKey) {
      return { providerId: 'claude-cli', model: claude.defaultModel };
    }

    // 3. Look for any HTTP provider with configured API key
    const anyReady = configs.find(
      (p) => p.hasApiKey && p.id !== 'legal-simulator'
    );
    if (anyReady) {
      return { providerId: anyReady.id, model: anyReady.defaultModel };
    }

    // 4. Fallback to installed CLI agent even if auth is pending
    if (codex?.runtimeStatus?.installed) {
      return { providerId: 'codex-cli', model: codex.defaultModel };
    }
    if (agy?.runtimeStatus?.installed) {
      return { providerId: 'agy-acp', model: agy.defaultModel };
    }

    return { providerId: 'codex-cli', model: 'gpt-6-luna' };
  }

  getAdversarialConfig(): AdversarialConfig {
    const stored =
      this.getKeyValue<AdversarialConfig>('adversarial_config') ??
      DEFAULT_ADVERSARIAL_CONFIG;

    const migratedPrimaryProvider = migrateLegacyDirectProviderId(
      stored.primaryProvider
    );
    const migratedAuditorProvider = migrateLegacyDirectProviderId(
      stored.citationAuditorProvider
    );
    const migratedOpposingProvider = migrateLegacyDirectProviderId(
      stored.opposingCounselProvider
    );

    const migratedPrimaryModel =
      migrateRetiredModelId(stored.primaryModel) || stored.primaryModel;
    const migratedAuditorModel =
      migrateRetiredModelId(stored.citationAuditorModel) ||
      stored.citationAuditorModel;
    const migratedOpposingModel =
      migrateRetiredModelId(stored.opposingCounselModel) ||
      stored.opposingCounselModel;

    const raw: AdversarialConfig = {
      ...stored,
      primaryProvider: migratedPrimaryProvider,
      citationAuditorProvider: migratedAuditorProvider,
      opposingCounselProvider: migratedOpposingProvider,
      primaryModel: migratedPrimaryModel,
      citationAuditorModel: migratedAuditorModel,
      opposingCounselModel: migratedOpposingModel,
    };

    const configMigrated =
      raw.primaryProvider !== stored.primaryProvider ||
      raw.citationAuditorProvider !== stored.citationAuditorProvider ||
      raw.opposingCounselProvider !== stored.opposingCounselProvider ||
      raw.primaryModel !== stored.primaryModel ||
      raw.citationAuditorModel !== stored.citationAuditorModel ||
      raw.opposingCounselModel !== stored.opposingCounselModel;

    // Auto-heal away from uninstalled CLI agents when no explicit credential override is stored
    const isCliPrimary =
      raw.primaryProvider === 'claude-cli' ||
      raw.primaryProvider === 'codex-cli' ||
      raw.primaryProvider === 'agy-acp';

    if (isCliPrimary && !this.hasStoredApiKey(raw.primaryProvider)) {
      const targetCfg = this.listProviderConfigs().find(
        (p) => p.id === raw.primaryProvider
      );
      if (!targetCfg?.runtimeStatus?.installed || !targetCfg?.hasApiKey) {
        const resolved = this.resolveBestAvailableProvider(raw.primaryProvider);
        if (resolved.providerId !== raw.primaryProvider) {
          const updated: AdversarialConfig = {
            ...raw,
            primaryProvider: resolved.providerId,
            primaryModel: resolved.model,
          };
          this.setKeyValue('adversarial_config', updated, true);
          return updated;
        }
      }
    }

    if (configMigrated) {
      this.setKeyValue('adversarial_config', raw, true);
    }

    return raw;
  }

  saveAdversarialConfig(updated: Partial<AdversarialConfig>): AdversarialConfig {
    const current =
      this.getKeyValue<AdversarialConfig>('adversarial_config') ??
      DEFAULT_ADVERSARIAL_CONFIG;
    const merged: AdversarialConfig = {
      ...current,
      ...updated,
      primaryProvider: migrateLegacyDirectProviderId(
        updated.primaryProvider ?? current.primaryProvider
      ),
      citationAuditorProvider: migrateLegacyDirectProviderId(
        updated.citationAuditorProvider ?? current.citationAuditorProvider
      ),
      opposingCounselProvider: migrateLegacyDirectProviderId(
        updated.opposingCounselProvider ?? current.opposingCounselProvider
      ),
      primaryModel:
        migrateRetiredModelId(updated.primaryModel ?? current.primaryModel) ||
        (updated.primaryModel ?? current.primaryModel),
      citationAuditorModel:
        migrateRetiredModelId(
          updated.citationAuditorModel ?? current.citationAuditorModel
        ) || (updated.citationAuditorModel ?? current.citationAuditorModel),
      opposingCounselModel:
        migrateRetiredModelId(
          updated.opposingCounselModel ?? current.opposingCounselModel
        ) || (updated.opposingCounselModel ?? current.opposingCounselModel),
    };
    this.setKeyValue('adversarial_config', merged, true);
    return merged;
  }

  // --- CLI Runtime Overrides ---
  getCliOverrides(): Record<string, CliRuntimeOverride> {
    return this.getKeyValue<Record<string, CliRuntimeOverride>>('cli_runtime_overrides') ?? {};
  }

  // --- Provider Credentials & Configuration ---
  saveProviderCredential(params: {
    providerId: LLMProviderId;
    enabled?: boolean;
    name?: string;
    accentColor?: string;
    apiKey?: string;
    baseUrl?: string;
    defaultModel?: string;
    binaryPath?: string;
    homePath?: string;
    shadowHomePath?: string;
    customArgs?: string;
    autoCompactWindow?: string;
    idleCompaction?: ClaudeIdleCompactionMode;
    authMethod?: AntigravityAuthMethod;
    gcpProject?: string;
    gcpLocation?: string;
    environmentVars?: ProviderEnvironmentVariable[];
    favoriteModels?: string[];
    hiddenModels?: string[];
    customModels?: { id: string; label: string }[];
    reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    runtimeMode?: 'read-only' | 'approval-required' | 'auto-accept-edits' | 'full-access';
  }): ProviderConfig[] {
    const targetProviderId = migrateLegacyDirectProviderId(params.providerId);
    const existing = this.getRawProviderRow(targetProviderId);
    const overrides = this.getCliOverrides();
    const prevOverride = overrides[targetProviderId] ?? {};
    const baseCatalogId =
      prevOverride.driverKind === 'codex-cli'
        ? 'codex-cli'
        : prevOverride.driverKind === 'claude-agent-cli'
          ? 'claude-cli'
          : prevOverride.driverKind === 'antigravity-acp'
            ? 'agy-acp'
            : targetProviderId;
    const catalogEntry = PROVIDER_CATALOG.find((p) => p.id === baseCatalogId);
    const defaultModel =
      params.defaultModel ??
      existing?.default_model ??
      catalogEntry?.defaultModel ??
      '';
    const baseUrl =
      params.baseUrl ?? existing?.base_url ?? catalogEntry?.baseUrl ?? '';

    let encryptedKey = existing?.encrypted_api_key ?? '';
    if (params.apiKey !== undefined) {
      encryptedKey =
        params.apiKey.trim().length > 0
          ? this.encryptor.encrypt(params.apiKey.trim())
          : '';
    }

    this.db.run(
      `INSERT OR REPLACE INTO provider_credentials (provider_id, encrypted_api_key, base_url, default_model, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        targetProviderId,
        encryptedKey,
        baseUrl,
        defaultModel,
        new Date().toISOString(),
      ]
    );

    const hasOverrideChange =
      params.enabled !== undefined ||
      params.name !== undefined ||
      params.accentColor !== undefined ||
      params.binaryPath !== undefined ||
      params.homePath !== undefined ||
      params.shadowHomePath !== undefined ||
      params.customArgs !== undefined ||
      params.autoCompactWindow !== undefined ||
      params.idleCompaction !== undefined ||
      params.authMethod !== undefined ||
      params.gcpProject !== undefined ||
      params.gcpLocation !== undefined ||
      params.environmentVars !== undefined ||
      params.favoriteModels !== undefined ||
      params.hiddenModels !== undefined ||
      params.customModels !== undefined ||
      params.reasoningEffort !== undefined ||
      params.runtimeMode !== undefined;

    if (hasOverrideChange) {
      overrides[targetProviderId] = {
        ...prevOverride,
        enabled: params.enabled !== undefined ? params.enabled : prevOverride.enabled,
        displayName:
          params.name !== undefined ? params.name.trim() : prevOverride.displayName,
        accentColor:
          params.accentColor !== undefined
            ? params.accentColor.trim()
            : prevOverride.accentColor,
        binaryPath:
          params.binaryPath !== undefined
            ? params.binaryPath.trim()
            : prevOverride.binaryPath,
        homePath:
          params.homePath !== undefined
            ? params.homePath.trim()
            : prevOverride.homePath,
        shadowHomePath:
          params.shadowHomePath !== undefined
            ? params.shadowHomePath.trim()
            : prevOverride.shadowHomePath,
        customArgs:
          params.customArgs !== undefined
            ? params.customArgs.trim()
            : prevOverride.customArgs,
        autoCompactWindow:
          params.autoCompactWindow !== undefined
            ? params.autoCompactWindow.trim()
            : prevOverride.autoCompactWindow,
        idleCompaction: params.idleCompaction ?? prevOverride.idleCompaction,
        authMethod: params.authMethod ?? prevOverride.authMethod,
        gcpProject:
          params.gcpProject !== undefined
            ? params.gcpProject.trim()
            : prevOverride.gcpProject,
        gcpLocation:
          params.gcpLocation !== undefined
            ? params.gcpLocation.trim()
            : prevOverride.gcpLocation,
        environmentVars: params.environmentVars ?? prevOverride.environmentVars,
        favoriteModels: params.favoriteModels ?? prevOverride.favoriteModels,
        hiddenModels: params.hiddenModels ?? prevOverride.hiddenModels,
        customModels: params.customModels ?? prevOverride.customModels,
        reasoningEffort: params.reasoningEffort ?? prevOverride.reasoningEffort,
        runtimeMode: params.runtimeMode ?? prevOverride.runtimeMode,
      };
      this.setKeyValue('cli_runtime_overrides', overrides, false);
    }

    CliAgentDriverManager.invalidateStatusCache();
    this.persist();
    return this.listProviderConfigs();
  }

  addProviderInstance(params: {
    driverKind: 'codex-cli' | 'claude-agent-cli' | 'antigravity-acp';
    name?: string;
    displayName?: string;
    instanceId?: string;
    accentColor?: string;
    binaryPath?: string;
    homePath?: string;
    shadowHomePath?: string;
    customArgs?: string;
    authMethod?: AntigravityAuthMethod;
    gcpProject?: string;
    gcpLocation?: string;
  }): { providers: ProviderConfig[]; createdId: LLMProviderId } {
    const overrides = this.getCliOverrides();
    const basePrefix =
      params.driverKind === 'codex-cli'
        ? 'codex'
        : params.driverKind === 'claude-agent-cli'
          ? 'claude'
          : 'antigravity';
    const rawName = (params.name ?? params.displayName ?? '').trim();
    const rawSlug = (params.instanceId || rawName || 'instance')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    let candidateId = rawSlug.startsWith(`${basePrefix}_`)
      ? rawSlug
      : `${basePrefix}_${rawSlug || Date.now().toString(36)}`;
    let suffix = 2;
    const existingIds = new Set([
      ...PROVIDER_CATALOG.map((p) => p.id),
      ...Object.keys(overrides),
    ]);
    while (existingIds.has(candidateId)) {
      candidateId = `${basePrefix}_${rawSlug}_${suffix++}`;
    }

    const cleanLabel = rawName || `${basePrefix} (${rawSlug})`;
    const defaultShadowHome =
      params.driverKind === 'codex-cli'
        ? params.shadowHomePath?.trim() || `~/.codex-t3/${rawSlug || 'personal'}`
        : '';

    overrides[candidateId] = {
      isCustomInstance: true,
      driverKind: params.driverKind,
      enabled: true,
      displayName: cleanLabel,
      accentColor: params.accentColor?.trim() || undefined,
      binaryPath: params.binaryPath?.trim() || undefined,
      homePath: params.homePath?.trim() || undefined,
      shadowHomePath: defaultShadowHome || undefined,
      customArgs: params.customArgs?.trim() || undefined,
      authMethod: params.authMethod || 'oauth-personal',
      gcpProject: params.gcpProject?.trim() || undefined,
      gcpLocation: params.gcpLocation?.trim() || undefined,
    };
    this.setKeyValue('cli_runtime_overrides', overrides, true);
    CliAgentDriverManager.invalidateStatusCache();
    return {
      providers: this.listProviderConfigs(),
      createdId: candidateId,
    };
  }

  deleteOrResetProviderInstance(providerId: LLMProviderId): ProviderConfig[] {
    const overrides = this.getCliOverrides();
    const isDefaultCatalog = PROVIDER_CATALOG.some((p) => p.id === providerId);
    delete overrides[providerId];
    this.setKeyValue('cli_runtime_overrides', overrides, false);

    if (!isDefaultCatalog) {
      this.db.run('DELETE FROM provider_credentials WHERE provider_id = ?', [
        providerId,
      ]);
      // Also remove if it was in additionalCodexAccounts
      const onboarding = this.getAgentOnboardingSavedState();
      if (
        onboarding.additionalCodexAccounts.some(
          (a) => a.instanceId === providerId
        )
      ) {
        onboarding.additionalCodexAccounts =
          onboarding.additionalCodexAccounts.filter(
            (a) => a.instanceId !== providerId
          );
        this.setKeyValue('agent_onboarding_state', onboarding, false);
      }
    }
    CliAgentDriverManager.invalidateStatusCache();
    this.persist();
    return this.listProviderConfigs();
  }

  // --- Base Legal Tooling: CourtListener MCP Token ---
  saveCourtListenerToken(token: string): void {
    const trimmed = token.trim();
    const encrypted = trimmed ? this.encryptor.encrypt(trimmed) : '';
    this.setKeyValue('courtlistener_api_token_encrypted', encrypted, true);
    if (trimmed) {
      process.env.COURTLISTENER_API_TOKEN = trimmed;
    } else {
      delete process.env.COURTLISTENER_API_TOKEN;
    }
  }

  getCourtListenerToken(): string | null {
    const encrypted = this.getKeyValue<string>('courtlistener_api_token_encrypted');
    if (encrypted) {
      try {
        const decrypted = this.encryptor.decrypt(encrypted);
        if (decrypted && decrypted.trim().length > 0) return decrypted.trim();
      } catch {
        // Fallback
      }
    }
    return process.env.COURTLISTENER_API_TOKEN || null;
  }

  // --- Custom Legal MCP Servers ---
  listCustomMcpServers(): CustomLegalMcpServer[] {
    return this.getKeyValue<CustomLegalMcpServer[]>('custom_mcp_servers') ?? [];
  }

  saveCustomMcpServer(server: CustomLegalMcpServer): CustomLegalMcpServer[] {
    const current = this.listCustomMcpServers();
    const existingIndex = current.findIndex((s) => s.id === server.id);
    let next: CustomLegalMcpServer[];
    if (existingIndex >= 0) {
      next = [...current];
      next[existingIndex] = server;
    } else {
      next = [...current, server];
    }
    this.setKeyValue('custom_mcp_servers', next, true);
    return next;
  }

  deleteCustomMcpServer(serverId: string): CustomLegalMcpServer[] {
    const current = this.listCustomMcpServers();
    const next = current.filter((s) => s.id !== serverId);
    this.setKeyValue('custom_mcp_servers', next, true);
    return next;
  }

  private getRawProviderRow(providerId: LLMProviderId): {
    provider_id: string;
    encrypted_api_key: string;
    base_url: string;
    default_model: string;
  } | null {
    const stmt = this.db.prepare(
      'SELECT * FROM provider_credentials WHERE provider_id = ?'
    );
    stmt.bind([providerId]);
    if (stmt.step()) {
      const r = stmt.getAsObject() as {
        provider_id: string;
        encrypted_api_key: string;
        base_url: string;
        default_model: string;
      };
      stmt.free();
      return r;
    }
    stmt.free();
    return null;
  }

  private resolveConfiguredEnvApiKey(providerId: LLMProviderId): string {
    const targetId = migrateLegacyDirectProviderId(providerId);
    const overrides = this.getCliOverrides();
    const override = overrides[providerId] ?? overrides[targetId];
    if (!override?.environmentVars || override.environmentVars.length === 0) {
      return '';
    }
    const keyNamesForProvider =
      targetId === 'claude-cli'
        ? ['ANTHROPIC_API_KEY', 'ANTHROPI_API_KEY']
        : targetId === 'codex-cli'
          ? ['OPENAI_API_KEY']
          : ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];

    for (const entry of override.environmentVars) {
      const name = (entry.name || '').trim();
      const rawVal = (entry.value || '').trim();
      if (!rawVal) continue;
      if (
        keyNamesForProvider.includes(name) ||
        name.endsWith('_API_KEY')
      ) {
        const fallbackName =
          name === 'ANTHROPI_API_KEY' ? 'ANTHROPIC_API_KEY' : name;
        const resolved = CliAgentDriverManager.resolveEnvReference(
          rawVal,
          fallbackName
        );
        if (resolved && resolved.length > 0) {
          return resolved;
        }
      }
    }
    return '';
  }

  hasStoredApiKey(providerId: LLMProviderId): boolean {
    const targetId = migrateLegacyDirectProviderId(providerId);
    const row = this.getRawProviderRow(targetId) || this.getRawProviderRow(providerId);
    if (row && row.encrypted_api_key) {
      try {
        const decrypted = this.encryptor.decrypt(row.encrypted_api_key);
        const defaultVar =
          targetId === 'claude-cli'
            ? 'ANTHROPIC_API_KEY'
            : targetId === 'codex-cli'
              ? 'OPENAI_API_KEY'
              : 'GEMINI_API_KEY';
        const resolved = CliAgentDriverManager.resolveEnvReference(
          decrypted,
          defaultVar
        );
        if (resolved && resolved.trim().length > 0) {
          return true;
        }
      } catch {
        // Check environmentVars below
      }
    }
    return this.resolveConfiguredEnvApiKey(providerId).length > 0;
  }

  getDecryptedApiKey(providerId: LLMProviderId): string | null {
    const targetId = migrateLegacyDirectProviderId(providerId);
    const defaultVar =
      targetId === 'claude-cli' || targetId === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : targetId === 'codex-cli' || targetId === 'openai'
          ? 'OPENAI_API_KEY'
          : 'GEMINI_API_KEY';

    const row = this.getRawProviderRow(targetId) || this.getRawProviderRow(providerId);
    if (row && row.encrypted_api_key) {
      try {
        const decrypted = this.encryptor.decrypt(row.encrypted_api_key);
        const resolved = CliAgentDriverManager.resolveEnvReference(
          decrypted,
          defaultVar
        );
        if (resolved) return resolved;
      } catch {
        // Fallback to configured environmentVars or process.env
      }
    }

    const fromConfiguredEnvVars = this.resolveConfiguredEnvApiKey(providerId);
    if (fromConfiguredEnvVars) {
      return fromConfiguredEnvVars;
    }

    const envMap: Record<LLMProviderId, string | undefined> = {
      'agy-acp': process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
      'codex-cli': process.env.OPENAI_API_KEY,
      'claude-cli': process.env.ANTHROPIC_API_KEY,
      anthropic: process.env.ANTHROPIC_API_KEY,
      openai: process.env.OPENAI_API_KEY,
      gemini: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
      openrouter: process.env.OPENROUTER_API_KEY,
      'legal-simulator': 'simulator-built-in-key',
    };
    return envMap[targetId] ?? envMap[providerId] ?? null;
  }

  listProviderConfigs(): ProviderConfig[] {
    const cliOverrides = this.getCliOverrides();
    const rawAdv =
      this.getKeyValue<AdversarialConfig>('adversarial_config') ??
      DEFAULT_ADVERSARIAL_CONFIG;
    const rawPrivacy = this.getKeyValue<PrivacyRoutingSettings>(
      'privacy_routing_settings'
    );
    const ancillaryRegistry =
      this.getKeyValue<AncillaryModelRegistryState>('ancillary_model_registry');

    // Combine catalog default providers + any user-added provider instances
    const catalogAndCustomEntries: {
      cat: Omit<ProviderConfig, 'hasApiKey' | 'maskedApiKey'>;
      baseCliId: 'codex-cli' | 'claude-cli' | 'agy-acp' | 'legal-simulator';
      isDefaultInstance: boolean;
    }[] = PROVIDER_CATALOG.map((cat) => ({
      cat,
      baseCliId: cat.id as 'codex-cli' | 'claude-cli' | 'agy-acp' | 'legal-simulator',
      isDefaultInstance: true,
    }));

    for (const [instanceId, ov] of Object.entries(cliOverrides)) {
      if (!ov.isCustomInstance) continue;
      if (PROVIDER_CATALOG.some((c) => c.id === instanceId)) continue;
      const baseCliId: 'codex-cli' | 'claude-cli' | 'agy-acp' =
        ov.driverKind === 'claude-agent-cli'
          ? 'claude-cli'
          : ov.driverKind === 'antigravity-acp'
            ? 'agy-acp'
            : 'codex-cli';
      const template =
        PROVIDER_CATALOG.find((c) => c.id === baseCliId) ?? PROVIDER_CATALOG[0];
      catalogAndCustomEntries.push({
        cat: {
          ...template,
          id: instanceId,
          driverKind: ov.driverKind || template.driverKind,
          name: ov.displayName || `${template.name} (${instanceId})`,
        },
        baseCliId,
        isDefaultInstance: false,
      });
    }

    return catalogAndCustomEntries.map(({ cat, baseCliId, isDefaultInstance }) => {
      const row = this.getRawProviderRow(cat.id);
      const rawKey =
        this.getDecryptedApiKey(cat.id) || this.getDecryptedApiKey(baseCliId);
      const override = cliOverrides[cat.id];
      const isEnabled = override?.enabled !== undefined ? override.enabled : cat.enabled;
      const displayName = override?.displayName?.trim() || cat.name;
      const isDirty = Boolean(
        override &&
          (override.displayName ||
            override.binaryPath ||
            override.homePath ||
            override.shadowHomePath ||
            override.customArgs ||
            override.autoCompactWindow ||
            override.gcpProject ||
            override.gcpLocation ||
            (override.environmentVars && override.environmentVars.length > 0))
      );

      const rowDefaultModel = migrateRetiredModelId(row?.default_model);
      const migratedPrimaryProv = migrateLegacyDirectProviderId(
        rawAdv.primaryProvider
      );
      const migratedAuditorProv = migrateLegacyDirectProviderId(
        rawAdv.citationAuditorProvider
      );
      const migratedOpposingProv = migrateLegacyDirectProviderId(
        rawAdv.opposingCounselProvider
      );
      const migratedEconomyProv = rawPrivacy?.economyModelProvider
        ? migrateLegacyDirectProviderId(rawPrivacy.economyModelProvider)
        : undefined;

      const settingsPrimaryModel =
        migratedPrimaryProv === cat.id
          ? migrateRetiredModelId(rawAdv.primaryModel)
          : '';
      const effectiveDefaultModel =
        settingsPrimaryModel || rowDefaultModel || cat.defaultModel;

      // Merge models from Settings, live Models API / Ancillary Registry, customModels, and catalog defaults
      const modelMap = new Map<
        string,
        { id: string; label: string; isCustom?: boolean; capabilities?: string[] }
      >();
      for (const m of cat.availableModels) {
        modelMap.set(m.id, {
          ...m,
          capabilities: /flash|haiku|mini/i.test(m.id) ? ['Fast mode'] : undefined,
        });
      }

      if (ancillaryRegistry?.availableWorkingModels) {
        for (const wm of ancillaryRegistry.availableWorkingModels) {
          if (
            (migrateLegacyDirectProviderId(wm.providerId) === cat.id ||
              migrateLegacyDirectProviderId(wm.providerId) === baseCliId) &&
            wm.modelId
          ) {
            const migratedId = migrateRetiredModelId(wm.modelId);
            if (migratedId && !modelMap.has(migratedId)) {
              modelMap.set(migratedId, {
                id: migratedId,
                label: wm.modelLabel || migratedId,
              });
            }
          }
        }
      }

      for (const cm of override?.customModels || []) {
        if (cm.id && !modelMap.has(cm.id)) {
          modelMap.set(cm.id, {
            id: cm.id,
            label: cm.label || cm.id,
            isCustom: true,
          });
        }
      }

      const settingsModelsForProvider = [
        settingsPrimaryModel,
        rowDefaultModel,
        migratedAuditorProv === cat.id
          ? migrateRetiredModelId(rawAdv.citationAuditorModel)
          : '',
        migratedOpposingProv === cat.id
          ? migrateRetiredModelId(rawAdv.opposingCounselModel)
          : '',
        migratedEconomyProv === cat.id
          ? migrateRetiredModelId(rawPrivacy?.economyModel)
          : '',
      ].filter((m): m is string => Boolean(m && m.trim().length > 0));

      for (const customId of settingsModelsForProvider) {
        if (!modelMap.has(customId)) {
          modelMap.set(customId, {
            id: customId,
            label: customId,
            isCustom: true,
          });
        }
      }

      const mergedAvailableModels = Array.from(modelMap.values());

      if (
        baseCliId === 'agy-acp' ||
        baseCliId === 'codex-cli' ||
        baseCliId === 'claude-cli'
      ) {
        const hasEnvKey = Boolean(
          override?.environmentVars?.some(
            (v) =>
              (v.name === 'OPENAI_API_KEY' ||
                v.name === 'ANTHROPIC_API_KEY' ||
                v.name === 'ANTHROPI_API_KEY' ||
                v.name === 'GEMINI_API_KEY' ||
                v.name === 'GOOGLE_API_KEY') &&
              CliAgentDriverManager.resolveEnvReference(
                v.value,
                v.name === 'ANTHROPI_API_KEY' ? 'ANTHROPIC_API_KEY' : v.name
              ).length > 0
          )
        );
        const runtimeStatus = CliAgentDriverManager.probeProviderStatusSync(
          baseCliId,
          {
            customBinaryPath: override?.binaryPath,
            homePath: override?.homePath,
            shadowHomePath: override?.shadowHomePath,
            autoCompactWindow: override?.autoCompactWindow,
            authMethod: override?.authMethod,
            gcpProject: override?.gcpProject,
            gcpLocation: override?.gcpLocation,
            hasApiKey: Boolean(rawKey) || hasEnvKey,
            enabled: isEnabled,
          }
        );
        const isReady =
          isEnabled &&
          runtimeStatus.installed &&
          (runtimeStatus.authenticated || Boolean(rawKey) || hasEnvKey);
        return {
          ...cat,
          name: displayName,
          accentColor: override?.accentColor,
          isDefaultInstance,
          isDirty,
          enabled: isEnabled,
          availableModels: mergedAvailableModels,
          hasApiKey: isReady,
          maskedApiKey: runtimeStatus.installed
            ? `${runtimeStatus.version} • ${runtimeStatus.authLabel}`
            : 'CLI Not Detected on PATH',
          baseUrl: row?.base_url || cat.baseUrl,
          binaryPath: override?.binaryPath ?? '',
          homePath: override?.homePath ?? '',
          shadowHomePath: override?.shadowHomePath ?? '',
          customArgs: override?.customArgs ?? '',
          autoCompactWindow: override?.autoCompactWindow ?? '',
          idleCompaction: override?.idleCompaction ?? 'default',
          authMethod: override?.authMethod ?? 'oauth-personal',
          gcpProject: override?.gcpProject ?? '',
          gcpLocation: override?.gcpLocation ?? '',
          environmentVars: override?.environmentVars ?? [],
          favoriteModels: override?.favoriteModels ?? [],
          hiddenModels: override?.hiddenModels ?? [],
          reasoningEffort:
            override?.reasoningEffort || cat.reasoningEffort || 'medium',
          runtimeMode: override?.runtimeMode || cat.runtimeMode || 'read-only',
          defaultModel: effectiveDefaultModel,
          runtimeStatus,
        };
      }

      const hasApiKey =
        cat.id === 'legal-simulator'
          ? isEnabled
          : Boolean(rawKey && rawKey.length > 0);
      const maskedApiKey =
        cat.id === 'legal-simulator'
          ? 'Built-In Local Engine'
          : rawKey && rawKey.length > 8
            ? `${rawKey.slice(0, 4)}\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022${rawKey.slice(-4)}`
            : hasApiKey
              ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022'
              : '';

      return {
        ...cat,
        name: displayName,
        isDefaultInstance,
        isDirty,
        enabled: isEnabled,
        availableModels: mergedAvailableModels,
        hasApiKey,
        maskedApiKey,
        baseUrl: row?.base_url || cat.baseUrl,
        defaultModel: effectiveDefaultModel,
      };
    });
  }

  // --- T3-Style Agent Onboarding & Multi-Account Codex Instances ---
  getAgentOnboardingSavedState(): {
    completedAt: string | null;
    setupModes: Record<string, 'existing' | 'managed'>;
    additionalCodexAccounts: {
      instanceId: string;
      displayName: string;
      shadowHomePath: string;
      setupMode: 'existing' | 'managed';
      createdAt: string;
    }[];
  } {
    return (
      this.getKeyValue('agent_onboarding_state') ?? {
        completedAt: null,
        setupModes: {},
        additionalCodexAccounts: [],
      }
    );
  }

  completeAgentOnboarding(): void {
    const state = this.getAgentOnboardingSavedState();
    state.completedAt = new Date().toISOString();
    this.setKeyValue('agent_onboarding_state', state, true);
  }

  setAgentSetupMode(instanceId: string, setupMode: 'existing' | 'managed'): void {
    const state = this.getAgentOnboardingSavedState();
    state.setupModes[instanceId] = setupMode;
    this.setKeyValue('agent_onboarding_state', state, true);
  }

  addCodexAccountInstance(params: {
    instanceId: string;
    displayName: string;
    shadowHomePath: string;
    setupMode?: 'existing' | 'managed';
  }): void {
    const state = this.getAgentOnboardingSavedState();
    const existing = state.additionalCodexAccounts.filter(
      (a) => a.instanceId !== params.instanceId
    );
    state.additionalCodexAccounts = [
      ...existing,
      {
        instanceId: params.instanceId,
        displayName: params.displayName,
        shadowHomePath: params.shadowHomePath,
        setupMode: params.setupMode ?? 'managed',
        createdAt: new Date().toISOString(),
      },
    ];
    this.setKeyValue('agent_onboarding_state', state, true);
  }

  removeCodexAccountInstance(instanceId: string): void {
    const state = this.getAgentOnboardingSavedState();
    state.additionalCodexAccounts = state.additionalCodexAccounts.filter(
      (a) => a.instanceId !== instanceId
    );
    this.setKeyValue('agent_onboarding_state', state, true);
  }

  // --- Phase 2: Privacy Model Routing & Decision Debug Logger ---
  getPrivacyRoutingSettings(): PrivacyRoutingSettings {
    const defaultSettings: PrivacyRoutingSettings = {
      policyMode: 'smart_routing',
      debugModeEnabled: false,
      preDispatchReviewEnabled: false,
      corpusTokenBudget: DEFAULT_CORPUS_TOKEN_BUDGET,
    };
    const rawStored = this.getKeyValue<
      Omit<PrivacyRoutingSettings, 'policyMode'> & {
        policyMode?: string;
        localSlmEndpoint?: string;
        preferDirectMLorCoreML?: boolean;
      }
    >('privacy_routing_settings');
    if (!rawStored) return defaultSettings;

    const legacyAirGapped = rawStored.policyMode === 'local_only_airgapped';
    const hasLegacySlm = rawStored.localSlmEndpoint !== undefined;
    const normalizedPolicyMode =
      rawStored.policyMode === 'force_frontier' ? 'force_frontier' : 'smart_routing';

    const migratedProv = rawStored.economyModelProvider
      ? migrateLegacyDirectProviderId(rawStored.economyModelProvider)
      : rawStored.economyModelProvider;
    const migratedModel = rawStored.economyModel
      ? migrateRetiredModelId(rawStored.economyModel) || rawStored.economyModel
      : rawStored.economyModel;

    const cleaned: PrivacyRoutingSettings = {
      policyMode: normalizedPolicyMode,
      debugModeEnabled: Boolean(rawStored.debugModeEnabled),
      preDispatchReviewEnabled: Boolean(rawStored.preDispatchReviewEnabled),
      corpusTokenBudget: clampCorpusTokenBudget(rawStored.corpusTokenBudget),
      ...(migratedProv ? { economyModelProvider: migratedProv } : {}),
      ...(migratedModel ? { economyModel: migratedModel } : {}),
    };

    if (
      legacyAirGapped ||
      hasLegacySlm ||
      migratedProv !== rawStored.economyModelProvider ||
      migratedModel !== rawStored.economyModel
    ) {
      this.setKeyValue('privacy_routing_settings', cleaned, true);
    }
    return cleaned;
  }

  savePrivacyRoutingSettings(
    updated: Partial<PrivacyRoutingSettings> & { policyMode?: string }
  ): PrivacyRoutingSettings {
    const current = this.getPrivacyRoutingSettings();
    const incomingPolicy =
      updated.policyMode === 'force_frontier'
        ? 'force_frontier'
        : updated.policyMode === 'smart_routing' || updated.policyMode === 'local_only_airgapped'
          ? 'smart_routing'
          : current.policyMode;
    const merged: PrivacyRoutingSettings = {
      ...current,
      ...(updated.debugModeEnabled !== undefined
        ? { debugModeEnabled: updated.debugModeEnabled }
        : {}),
      ...(updated.preDispatchReviewEnabled !== undefined
        ? { preDispatchReviewEnabled: updated.preDispatchReviewEnabled }
        : {}),
      ...(updated.corpusTokenBudget !== undefined
        ? { corpusTokenBudget: clampCorpusTokenBudget(updated.corpusTokenBudget) }
        : {}),
      policyMode: incomingPolicy,
      ...(updated.economyModelProvider !== undefined
        ? {
            economyModelProvider: migrateLegacyDirectProviderId(
              updated.economyModelProvider
            ),
          }
        : {}),
      ...(updated.economyModel !== undefined
        ? {
            economyModel:
              migrateRetiredModelId(updated.economyModel) || updated.economyModel,
          }
        : {}),
    };
    this.setKeyValue('privacy_routing_settings', merged, true);
    return merged;
  }

  getAncillaryModelRegistry(): AncillaryModelRegistryState | null {
    return this.getKeyValue<AncillaryModelRegistryState>('ancillary_model_registry');
  }

  saveAncillaryModelRegistry(state: AncillaryModelRegistryState): void {
    this.setKeyValue('ancillary_model_registry', state, true);
  }

  insertRoutingDebugLog(log: RoutingDecisionLog, flush = true): void {
    this.db.run(
      `INSERT OR REPLACE INTO routing_debug_logs (id, matter_id, timestamp, log_json)
       VALUES (?, ?, ?, ?)`,
      [log.id, log.matterId, log.timestamp, JSON.stringify(log)]
    );
    if (flush) this.persist();
  }

  listRoutingDebugLogs(matterId?: string, limit = 50): RoutingDecisionLog[] {
    let query = 'SELECT log_json FROM routing_debug_logs';
    const params: (string | number)[] = [];
    if (matterId) {
      query += ' WHERE matter_id = ?';
      params.push(matterId);
    }
    query += ' ORDER BY timestamp DESC LIMIT ?';
    params.push(limit);

    const stmt = this.db.prepare(query);
    stmt.bind(params);
    const results: RoutingDecisionLog[] = [];
    while (stmt.step()) {
      const row = stmt.getAsObject() as { log_json: string };
      try {
        results.push(JSON.parse(row.log_json) as RoutingDecisionLog);
      } catch {
        // Skip corrupted row
      }
    }
    stmt.free();
    return results;
  }

  clearRoutingDebugLogs(matterId?: string): void {
    if (matterId) {
      this.db.run('DELETE FROM routing_debug_logs WHERE matter_id = ?', [matterId]);
    } else {
      this.db.run('DELETE FROM routing_debug_logs');
    }
    this.persist();
  }
}


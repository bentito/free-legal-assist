import {
  AdversarialReviewMode,
  AdversarialReviewRecord,
  AgentProgressEvent,
  CitationAuditEntry,
  LegalMessage,
  LLMProviderId,
  Matter,
  MatterConfidentialEntity,
  MatterDocument,
  PracticeAreaId,
  PreDispatchReviewPayload,
  ToolCallRecord,
} from '../../shared/types';
import { LegalDatabase } from '../db/database';
import { CitationVerifier } from '../tools/CitationVerifier';
import {
  clampCorpusTokenBudget,
  estimateTokens,
  ExhaustiveSearchResult,
  extractExplicitPageRequests,
  isExhaustiveRecordSearchPrompt,
  searchMatterRecordExhaustive,
} from '../tools/CorpusSearchIndex';
import { LegalToolExecutor } from '../tools/LegalToolExecutor';
import { AdversarialCoordinator } from './AdversarialCoordinator';
import { PromptAssembler } from './PromptAssembler';
import { LocalPrivacyModelRouter } from './router/LocalPrivacyModelRouter';
import { MultiLLMClient } from './providers/MultiLLMClient';

export class LegalAgentLoop {
  private llmClient: MultiLLMClient;
  private citationVerifier: CitationVerifier;
  private toolExecutor: LegalToolExecutor;
  private adversarialCoordinator: AdversarialCoordinator;
  private privacyRouter: LocalPrivacyModelRouter;

  constructor(
    private db: LegalDatabase,
    options?: {
      citationVerifier?: CitationVerifier;
      llmClient?: MultiLLMClient;
    }
  ) {
    this.llmClient = options?.llmClient ?? new MultiLLMClient(db);
    this.citationVerifier = options?.citationVerifier ?? new CitationVerifier(db);
    this.toolExecutor = new LegalToolExecutor(db, this.citationVerifier);
    this.adversarialCoordinator = new AdversarialCoordinator(this.llmClient);
    this.privacyRouter = new LocalPrivacyModelRouter(db);
  }

  getPrivacyRouter(): LocalPrivacyModelRouter {
    return this.privacyRouter;
  }

  private async retrieveTurnContext(params: {
    matter: Matter;
    docs: MatterDocument[];
    userPrompt: string;
    primaryModel: string;
    searchMatterRecord?: boolean;
    emit?: (event: Omit<AgentProgressEvent, 'matterId'>) => void;
  }): Promise<{
    toolCalls: ToolCallRecord[];
    toolContextStr: string;
    manifestText: string;
    isVermontCriminal: boolean;
    isExhaustiveMode: boolean;
    exhaustiveResult?: ExhaustiveSearchResult;
    corpusTokenBudget: number;
  }> {
    const { matter, docs, userPrompt, primaryModel, searchMatterRecord, emit } = params;
    const matterId = matter.id;
    const toolCalls: ToolCallRecord[] = [];
    const privacySettings = this.db.getPrivacyRoutingSettings();
    const corpusTokenBudget = clampCorpusTokenBudget(privacySettings.corpusTokenBudget);
    const isExhaustiveMode =
      Boolean(searchMatterRecord) || isExhaustiveRecordSearchPrompt(userPrompt);

    // Step 1: Compact Corpus Manifest (so the agent knows every file, subfolder & scanned PDF status)
    emit?.({
      phase: 'executing_tools',
      statusText: `Reviewing Matter Corpus manifest (${docs.length} exhibits)...`,
      detailText: `Executing list_matter_documents`,
    });
    const manifestCall = await this.toolExecutor.executeTool(
      matterId,
      'list_matter_documents',
      {},
      primaryModel
    );
    toolCalls.push(manifestCall);

    const manifestBudget = Math.min(3500, Math.floor(corpusTokenBudget * 0.18));
    const manifestText =
      estimateTokens(manifestCall.rawOutput) > manifestBudget
        ? `${manifestCall.rawOutput.slice(0, manifestBudget * 4)}\n[Manifest truncated to budget — ${docs.length} total exhibits indexed.]`
        : manifestCall.rawOutput;

    const remainingAfterManifest = Math.max(
      2000,
      corpusTokenBudget - estimateTokens(manifestText) - 100
    );

    // Step 2: Chunked Relevance-Ranked Search (or Exhaustive Matter Record Search)
    emit?.({
      phase: 'executing_tools',
      statusText: isExhaustiveMode
        ? 'Running exhaustive Search Matter Record across all indexed pages...'
        : 'Searching indexed Matter / Discovery chunks within token budget...',
      detailText: `Executing search_matter_corpus across ${docs.length} matter document(s) (budget: ${corpusTokenBudget.toLocaleString()} tokens)`,
    });

    let exhaustiveResult: ExhaustiveSearchResult | undefined;
    if (isExhaustiveMode) {
      const startTime = Date.now();
      const chunks = this.db.listDocumentChunksForMatter(matterId);
      exhaustiveResult = searchMatterRecordExhaustive({
        query: userPrompt,
        chunks,
        docs,
        tokenBudget: remainingAfterManifest,
      });
      const exhaustiveCall: ToolCallRecord = {
        id: `tc-exh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName: 'search_matter_corpus',
        args: {
          query: userPrompt,
          exhaustive: true,
          tokenBudget: remainingAfterManifest,
          totalMatchingPassages: exhaustiveResult.totalMatchingChunks,
          batchesCount: exhaustiveResult.batches.length,
        },
        resultSummary: `Exhaustive record search found ${exhaustiveResult.totalMatchingChunks} matching passage(s) across ${exhaustiveResult.totalMatchingDocuments} document(s) (${chunks.length} chunks scanned).`,
        rawOutput: exhaustiveResult.formattedOutput,
        durationMs: Math.max(18, Date.now() - startTime),
        status: 'completed',
      };
      toolCalls.push(exhaustiveCall);
      emit?.({
        phase: 'executing_tools',
        statusText: exhaustiveCall.resultSummary,
        toolCall: exhaustiveCall,
      });
    } else {
      const explicitPageRequests = extractExplicitPageRequests(userPrompt, docs);
      const reserveForPageReads =
        explicitPageRequests.length > 0
          ? Math.min(6000, Math.floor(remainingAfterManifest * 0.3))
          : 0;
      const searchBudget = Math.max(
        1500,
        remainingAfterManifest - reserveForPageReads
      );

      const searchCall = await this.toolExecutor.executeTool(
        matterId,
        'search_matter_corpus',
        { query: userPrompt, tokenBudget: searchBudget },
        primaryModel
      );
      toolCalls.push(searchCall);
      emit?.({
        phase: 'executing_tools',
        statusText: searchCall.resultSummary,
        toolCall: searchCall,
      });

      // Step 3: Multi-step read_document_pages follow-up for explicit page / Bates references
      // or automatic full-page expansion when a top search excerpt was clipped
      let remainingPageBudget = Math.max(
        0,
        remainingAfterManifest - estimateTokens(searchCall.rawOutput)
      );
      const followUpRequests = [...explicitPageRequests];
      if (
        followUpRequests.length === 0 &&
        remainingPageBudget >= 1000 &&
        searchCall.rawOutput.includes('…')
      ) {
        const topDocMatch = searchCall.rawOutput.match(
          /### DOCUMENT:\s*[^\n]+\(([^)\n]+)\)\n[^\n]*Page\s+(\d+)\s+of\s+\d+/
        );
        if (topDocMatch) {
          const topDocPath = topDocMatch[1].trim();
          const topPageNum = parseInt(topDocMatch[2], 10);
          const matchedDoc = docs.find(
            (d) =>
              d.relativePath === topDocPath ||
              d.fileName === topDocPath
          );
          if (matchedDoc && Number.isFinite(topPageNum) && topPageNum >= 1) {
            followUpRequests.push({
              documentId: matchedDoc.id,
              pageStart: topPageNum,
              pageEnd: topPageNum,
            });
          }
        }
      }

      for (const req of followUpRequests) {
        if (remainingPageBudget < 350) break;
        const pageCall = await this.toolExecutor.executeTool(
          matterId,
          'read_document_pages',
          {
            documentId: req.documentId,
            pageStart: req.pageStart,
            pageEnd: req.pageEnd,
            batesLabel: req.batesLabel,
            tokenBudget: remainingPageBudget,
          },
          primaryModel
        );
        toolCalls.push(pageCall);
        remainingPageBudget = Math.max(
          0,
          remainingPageBudget - estimateTokens(pageCall.rawOutput)
        );
        emit?.({
          phase: 'executing_tools',
          statusText: pageCall.resultSummary,
          toolCall: pageCall,
        });
      }
    }

    const isVermontSampleCase =
      matter.id === 'matter-vt-state-v-thorne' ||
      matter.id === 'matter-1794160132556' ||
      docs.some((d) => d.batesRange.includes('STATE-BWC') || d.batesRange.includes('AUTH-VT'));
    const isVermontCriminal =
      isVermontSampleCase ||
      matter.jurisdiction.toLowerCase().includes('vermont') ||
      matter.id.includes('vt') ||
      matter.practiceArea.startsWith('vt_');

    // Assemble tool context strictly within corpusTokenBudget
    const contextSections = toolCalls.map((t, idx) => {
      const body = idx === 0 && t.toolName === 'list_matter_documents' ? manifestText : t.rawOutput;
      return `[TOOL ${t.toolName}]:\n${body}`;
    });
    let toolContextStr = contextSections.join('\n\n');
    const maxContextChars = corpusTokenBudget * 4;
    if (toolContextStr.length > maxContextChars) {
      toolContextStr = `${toolContextStr.slice(0, maxContextChars).trimEnd()}\n\n[Corpus context capped at configured ${corpusTokenBudget.toLocaleString()}-token budget.]`;
    }

    return {
      toolCalls,
      toolContextStr,
      manifestText,
      isVermontCriminal,
      isExhaustiveMode,
      exhaustiveResult,
      corpusTokenBudget,
    };
  }

  private buildDeterministicExhaustiveReport(
    query: string,
    exhaustiveResult: ExhaustiveSearchResult,
    docs: MatterDocument[]
  ): string {
    const scannedDocs = docs.filter((d) => d.extractionStatus === 'scanned_no_text');
    const lines: string[] = [
      `## Exhaustive Matter Record Search Results`,
      ``,
      `**Query:** ${query}`,
      `**Matches Found:** ${exhaustiveResult.totalMatchingChunks} passage(s) across ${exhaustiveResult.totalMatchingDocuments} indexed document(s).`,
    ];

    if (scannedDocs.length > 0) {
      lines.push(
        ``,
        `> **Scanned PDF Notice:** ${scannedDocs.length} exhibit(s) have no embedded text layer and were not searched (${scannedDocs
          .map((d) => `${d.title} [${d.batesRange}]`)
          .join(', ')}). Use **Extract Text** in the Exhibits pane to make them searchable.`
      );
    }

    if (exhaustiveResult.allHits.length === 0) {
      lines.push(
        ``,
        `No matching passages were found in the indexed text layers of this matter.`
      );
      return lines.join('\n');
    }

    lines.push(``, `### Complete Page-Anchored Match Index`);
    exhaustiveResult.allHits.forEach((hit, idx) => {
      const pinpoint = [
        hit.chunk.batesLabel || hit.doc.batesRange,
        `Page ${hit.chunk.pageNumber}`,
        `¶¶ ${hit.chunk.paragraphStart}${
          hit.chunk.paragraphEnd && hit.chunk.paragraphEnd !== hit.chunk.paragraphStart
            ? `–${hit.chunk.paragraphEnd}`
            : ''
        }`,
      ]
        .filter(Boolean)
        .join(' · ');
      const folderTag = hit.doc.exhibitGroup ? ` *(Folder: ${hit.doc.exhibitGroup})*` : '';
      lines.push(
        ``,
        `${idx + 1}. **${hit.doc.title}**${folderTag} — \`[${pinpoint}]\``,
        `   > ${hit.excerpt.replace(/\n+/g, ' ')}`
      );
    });

    return lines.join('\n');
  }

  private rehydrateCitationAuditEntries(
    entries: CitationAuditEntry[],
    vault: Parameters<LocalPrivacyModelRouter['rehydrate']>[1]
  ): CitationAuditEntry[] {
    return entries.map((entry) => ({
      ...entry,
      draftCaseName: entry.draftCaseName
        ? this.privacyRouter.rehydrate(entry.draftCaseName, vault)
        : undefined,
      draftProposition: this.privacyRouter.rehydrate(
        entry.draftProposition || '',
        vault
      ),
      draftQuotes: entry.draftQuotes
        ? entry.draftQuotes.map((q) => this.privacyRouter.rehydrate(q, vault))
        : undefined,
      existenceDetail: this.privacyRouter.rehydrate(
        entry.existenceDetail || '',
        vault
      ),
      holdingRationale: this.privacyRouter.rehydrate(
        entry.holdingRationale || '',
        vault
      ),
      supportingExcerpt: entry.supportingExcerpt
        ? this.privacyRouter.rehydrate(entry.supportingExcerpt, vault)
        : undefined,
    }));
  }

  private scrubToolArgs(
    args: Record<string, unknown>,
    scrubString: (val: string) => string
  ): Record<string, unknown> {
    const scrubValue = (value: unknown): unknown => {
      if (typeof value === 'string') return scrubString(value);
      if (Array.isArray(value)) return value.map(scrubValue);
      if (value && typeof value === 'object') {
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          next[k] = scrubValue(v);
        }
        return next;
      }
      return value;
    };
    return scrubValue(args) as Record<string, unknown>;
  }

  /**
   * Scans all matter documents locally via the pinned ONNX PII engine and merges
   * newly discovered people, private organizations, and locations into the matter's
   * Confidential Roster (preserving existing manual entries and 'allow' overrides).
   */
  async scanMatterDocumentsForConfidentialRoster(
    matterId: string
  ): Promise<MatterConfidentialEntity[]> {
    const matter = this.db.getMatter(matterId);
    if (!matter) {
      throw new Error(`Matter not found: ${matterId}`);
    }
    const docs = this.db.listDocuments(matterId);
    const scanned = await this.privacyRouter
      .getPiiClassifier()
      .scanDocumentsForRoster(matter, docs);

    const existing = Array.isArray(matter.confidentialEntities)
      ? [...matter.confidentialEntities]
      : [];
    const seen = new Set(existing.map((e) => e.name.trim().toLowerCase()));

    for (const entry of scanned) {
      const key = entry.name.trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        existing.push(entry);
      }
    }

    this.db.updateMatter({
      matterId: matter.id,
      name: matter.name,
      clientName: matter.clientName,
      matterNumber: matter.matterNumber,
      practiceArea: matter.practiceArea,
      jurisdiction: matter.jurisdiction,
      citationStyle: matter.citationStyle,
      folderPath: matter.folderPath,
      confidentialEntities: existing,
      settled: matter.settled,
    });

    return existing;
  }

  /**
   * Read-only Pre-Dispatch Review Gate preparation:
   * retrieves local matter context, runs fail-closed ONNX PII scrubbing across prompt,
   * system prompts, corpus excerpts, filenames, and custom Bates prefixes WITHOUT
   * writing messages or making any external model calls.
   */
  async prepareTurnForDispatch(params: {
    matterId: string;
    issueId?: string;
    userPrompt: string;
    searchMatterRecord?: boolean;
    overrideReviewMode?: AdversarialReviewMode;
    overridePracticeAreaId?: PracticeAreaId;
    overridePrimaryProvider?: LLMProviderId;
    overridePrimaryModel?: string;
    extraConfidentialEntities?: MatterConfidentialEntity[];
  }): Promise<PreDispatchReviewPayload> {
    const {
      matterId,
      issueId,
      userPrompt,
      searchMatterRecord,
      overrideReviewMode,
      overridePracticeAreaId,
      overridePrimaryProvider,
      overridePrimaryModel,
      extraConfidentialEntities,
    } = params;

    const matter = this.db.getMatter(matterId);
    if (!matter) {
      throw new Error(`Matter not found: ${matterId}`);
    }

    const activeIssue = issueId ? this.db.getIssue(issueId) : null;
    const effectiveIssueId = activeIssue ? activeIssue.id : undefined;
    const promptSettings = this.db.getSystemPromptSettings();
    const privacySettings = this.db.getPrivacyRoutingSettings();
    const advConfig = {
      ...this.db.getAdversarialConfig(),
      ...(overrideReviewMode ? { mode: overrideReviewMode } : {}),
      ...(overridePrimaryProvider
        ? { primaryProvider: overridePrimaryProvider }
        : {}),
      ...(overridePrimaryModel ? { primaryModel: overridePrimaryModel } : {}),
    };

    const assembled = PromptAssembler.assembleForMatter(
      promptSettings,
      matter,
      overridePracticeAreaId || activeIssue?.practiceArea
    );
    const issueScopeHeader = activeIssue
      ? `\n\nFOCUSED CASE ISSUE: ${activeIssue.title}${
          activeIssue.specialistRole ? ` (Counsel Focus: ${activeIssue.specialistRole})` : ''
        }${activeIssue.description ? `\nIssue Scope: ${activeIssue.description}` : ''}`
      : '';
    assembled.primarySystemPrompt = `${assembled.primarySystemPrompt}${issueScopeHeader}`;

    const docs = this.db.listDocuments(matterId);
    const {
      toolContextStr,
      manifestText,
      isExhaustiveMode,
      exhaustiveResult,
    } = await this.retrieveTurnContext({
      matter,
      docs,
      userPrompt,
      primaryModel: advConfig.primaryModel,
      searchMatterRecord,
    });

    // In multi-batch exhaustive mode, audit & preview ALL batches that will be sent to cloud models
    const preDispatchCorpus =
      isExhaustiveMode && exhaustiveResult && exhaustiveResult.batches.length > 1
        ? [
            `[TOOL list_matter_documents]:\n${manifestText}`,
            ...exhaustiveResult.batches.map(
              (batch, idx) =>
                `[EXHAUSTIVE RECORD SEARCH — BATCH ${idx + 1} OF ${exhaustiveResult.batches.length}]:\n${batch}`
            ),
          ].join('\n\n')
        : toolContextStr;

    const routingResult = await this.privacyRouter.evaluateAndScrub({
      matter,
      userPrompt,
      corpusExcerpts: preDispatchCorpus,
      systemPrompts: assembled,
      documentFilenames: docs.map((d) => d.fileName),
      extraConfidentialEntities,
      turnNumber: this.db.listMessages(matterId).length + 1,
      overrideProvider: advConfig.primaryProvider,
      overrideModel: advConfig.primaryModel,
      persistLog: false,
    });

    return {
      matterId,
      issueId: effectiveIssueId,
      rawUserPrompt: userPrompt,
      scrubbedPrompt: routingResult.scrubbedPrompt,
      scrubbedSystemPrompt:
        routingResult.scrubbedSystemPrompts?.primarySystemPrompt || '',
      scrubbedCitationAuditorSystemPrompt:
        routingResult.scrubbedSystemPrompts?.citationAuditorSystemPrompt || '',
      scrubbedOpposingCounselSystemPrompt:
        routingResult.scrubbedSystemPrompts?.opposingCounselSystemPrompt || '',
      scrubbedCorpusPreview: routingResult.scrubbedCorpus.slice(0, 50000),
      scrubbedCorpusTotalChars: routingResult.scrubbedCorpus.length,
      selectedTier: routingResult.selectedTier,
      selectedProvider: routingResult.selectedProvider || advConfig.primaryProvider,
      selectedModel: routingResult.selectedModel,
      requiresApproval: Boolean(privacySettings.preDispatchReviewEnabled),
      piiAudit: routingResult.decisionLog.piiAudit,
      decisionReason: routingResult.decisionLog.classification.decisionReason,
    };
  }

  async runTurn(params: {
    matterId: string;
    issueId?: string;
    userPrompt: string;
    searchMatterRecord?: boolean;
    overrideReviewMode?: AdversarialReviewMode;
    overridePracticeAreaId?: PracticeAreaId;
    overridePrimaryProvider?: LLMProviderId;
    overridePrimaryModel?: string;
    extraConfidentialEntities?: MatterConfidentialEntity[];
    onProgress?: (event: AgentProgressEvent) => void;
  }): Promise<{
    userMessage: LegalMessage;
    assistantMessage: LegalMessage;
  }> {
    const {
      matterId,
      issueId,
      userPrompt,
      searchMatterRecord,
      overrideReviewMode,
      overridePracticeAreaId,
      overridePrimaryProvider,
      overridePrimaryModel,
      extraConfidentialEntities,
      onProgress,
    } = params;
    const turnStartTime = Date.now();

    const emit = (event: Omit<AgentProgressEvent, 'matterId'>) => {
      onProgress?.({ matterId, ...event });
    };

    const matter = this.db.getMatter(matterId);
    if (!matter) {
      throw new Error(`Matter not found: ${matterId}`);
    }

    const activeIssue = issueId ? this.db.getIssue(issueId) : null;
    const effectiveIssueId = activeIssue ? activeIssue.id : undefined;

    // 1. Prepare User Prompt (persisted only after fail-closed PII scrubbing succeeds)
    const userMessage: LegalMessage = {
      id: `msg-user-${Date.now()}`,
      matterId,
      issueId: effectiveIssueId,
      role: 'user',
      content: userPrompt,
      toolCalls: [],
      adversarialReviews: [],
      createdAt: new Date().toISOString(),
    };

    // 2. Assemble Prompt for Matter & Practice Area
    const promptSettings = this.db.getSystemPromptSettings();
    const advConfig = {
      ...this.db.getAdversarialConfig(),
      ...(overrideReviewMode ? { mode: overrideReviewMode } : {}),
      ...(overridePrimaryProvider
        ? { primaryProvider: overridePrimaryProvider }
        : {}),
      ...(overridePrimaryModel ? { primaryModel: overridePrimaryModel } : {}),
    };

    const assembled = PromptAssembler.assembleForMatter(
      promptSettings,
      matter,
      overridePracticeAreaId || activeIssue?.practiceArea
    );

    const issueScopeHeader = activeIssue
      ? `\n\nFOCUSED CASE ISSUE: ${activeIssue.title}${
          activeIssue.specialistRole ? ` (Counsel Focus: ${activeIssue.specialistRole})` : ''
        }${activeIssue.description ? `\nIssue Scope: ${activeIssue.description}` : ''}`
      : '';
    assembled.primarySystemPrompt = `${assembled.primarySystemPrompt}${issueScopeHeader}`;

    emit({
      phase: 'assembling_prompt',
      statusText: `Assembling ${assembled.profileName} System Prompt...`,
      detailText: `Forum: ${matter.jurisdiction} • Task: ${assembled.practiceAreaName}`,
    });

    const assistantMessageId = `msg-assistant-${Date.now()}`;
    const docs = this.db.listDocuments(matterId);

    // 3. Grounded Matter Corpus & Legal Verification Tool Loop
    const {
      toolCalls,
      toolContextStr,
      isVermontCriminal,
      isExhaustiveMode,
      exhaustiveResult,
      corpusTokenBudget,
    } = await this.retrieveTurnContext({
      matter,
      docs,
      userPrompt,
      primaryModel: advConfig.primaryModel,
      searchMatterRecord,
      emit,
    });

    const isInformational =
      !isExhaustiveMode && MultiLLMClient.isInformationalInquiry(userPrompt);

    // 3.5 Fail-Closed On-Device ONNX PII Shield & Deterministic Smart Routing
    const routingResult = await this.privacyRouter.evaluateAndScrub({
      matter,
      userPrompt,
      corpusExcerpts: toolContextStr,
      systemPrompts: assembled,
      documentFilenames: docs.map((d) => d.fileName),
      extraConfidentialEntities,
      turnNumber: this.db.listMessages(matterId).length + 1,
      overrideProvider: advConfig.primaryProvider,
      overrideModel: advConfig.primaryModel,
    });

    // Record user prompt only after fail-closed PII engine and leak guard succeed
    this.db.insertMessage(userMessage);

    const { scrubbedPrompt, scrubbedCorpus, vault, decisionLog, selectedTier } = routingResult;
    const scrubbedAssembled = routingResult.scrubbedSystemPrompts
      ? {
          ...assembled,
          primarySystemPrompt: routingResult.scrubbedSystemPrompts.primarySystemPrompt,
          citationAuditorSystemPrompt:
            routingResult.scrubbedSystemPrompts.citationAuditorSystemPrompt,
          opposingCounselSystemPrompt:
            routingResult.scrubbedSystemPrompts.opposingCounselSystemPrompt,
        }
      : assembled;
    const effectivePrimaryModel = routingResult.selectedModel;
    const effectivePrimaryProvider = routingResult.selectedProvider || advConfig.primaryProvider;

    emit({
      phase: 'assembling_prompt',
      statusText: `Privileged PII Shield: ${decisionLog.piiAudit.entitiesDetectedCount} identifier(s) redacted \u2022 Route: ${selectedTier}`,
      detailText: `Task: ${decisionLog.classification.inferredIntent} \u2022 Model: ${effectivePrimaryModel} (Est. Savings: $${decisionLog.costEstimate.estimatedSavingsUSD.toFixed(4)})`,
    });

    // 4. Primary Model Drafting Pass
    emit({
      phase: 'drafting_primary',
      statusText: isInformational
        ? `Preparing casework advisory response with ${effectivePrimaryProvider.toUpperCase()} (${effectivePrimaryModel})...`
        : `Drafting initial legal analysis with ${effectivePrimaryProvider.toUpperCase()} (${effectivePrimaryModel})...`,
      detailText: isInformational
        ? `Synthesizing ${matter.name} file details and procedural posture`
        : `Applying ${assembled.profileName} instructions & CourtListener MCP verification to retrieved evidence`,
    });

    let candidateDraft = '';
    let primaryCallFailed = false;
    const hasLivePrimary = this.llmClient.hasLiveCredentials(
      effectivePrimaryProvider
    );

    if (hasLivePrimary) {
      try {
        if (isExhaustiveMode && exhaustiveResult) {
          const scannedDocs = docs.filter(
            (d) => d.extractionStatus === 'scanned_no_text'
          );
          const scannedNotice =
            scannedDocs.length > 0
              ? `\n\n> **Scanned PDF Notice:** ${scannedDocs.length} exhibit(s) have no embedded text layer and were not searched (${scannedDocs
                  .map((d) => `${d.title} [${d.batesRange}]`)
                  .join(', ')}). Use **Extract Text** in the Exhibits pane to make them searchable.`
              : '';

          if (exhaustiveResult.allHits.length === 0) {
            candidateDraft = this.buildDeterministicExhaustiveReport(
              userPrompt,
              exhaustiveResult,
              docs
            );
          } else if (exhaustiveResult.batches.length === 1) {
            const singlePayload = [
              `EXHAUSTIVE MATTER RECORD SEARCH (${exhaustiveResult.totalMatchingChunks} matching passage(s) across ${exhaustiveResult.totalMatchingDocuments} document(s)):`,
              scrubbedCorpus,
              `ATTORNEY QUERY:\n${scrubbedPrompt}`,
              `Compile one complete, deduplicated, page- and Bates-anchored report preserving EVERY matching occurrence above. Do not omit any hit.`,
            ].join('\n\n');
            vault.assertNoLeaks([scrubbedAssembled.primarySystemPrompt, singlePayload]);
            const liveRes = await this.llmClient.generateText({
              provider: effectivePrimaryProvider,
              model: effectivePrimaryModel,
              systemPrompt: scrubbedAssembled.primarySystemPrompt,
              userPrompt: singlePayload,
            });
            candidateDraft =
              liveRes.text && liveRes.text.trim().length > 0
                ? `${liveRes.text.trim()}${
                    scannedNotice && !/scanned pdf notice/i.test(liveRes.text)
                      ? scannedNotice
                      : ''
                  }`
                : this.buildDeterministicExhaustiveReport(
                    userPrompt,
                    exhaustiveResult,
                    docs
                  );
          } else {
            // Map-reduce across every token-budgeted batch so 1,000+ page productions never miss hits or overflow context
            const batchSummaries: string[] = [];
            const scrubbedBatchesForAudit: string[] = [];
            const allowlist = vault.getAllowlistSet();

            for (let bIdx = 0; bIdx < exhaustiveResult.batches.length; bIdx++) {
              const rawBatch = exhaustiveResult.batches[bIdx];
              emit({
                phase: 'drafting_primary',
                statusText: `Scanning Matter Record batch ${bIdx + 1} of ${exhaustiveResult.batches.length} (${effectivePrimaryModel})...`,
                detailText: `Map-reduce pass over ${exhaustiveResult.totalMatchingChunks} matching passages`,
              });

              const batchEntities = await this.privacyRouter
                .getPiiClassifier()
                .extractContextualEntities(rawBatch, { allowlist });
              if (batchEntities.length > 0) {
                vault.registerMatterRoster(matter, batchEntities);
              }
              const scrubbedBatch = vault.scrub(rawBatch).scrubbedText;
              scrubbedBatchesForAudit.push(scrubbedBatch);
              const mapPayload = [
                `EXHAUSTIVE RECORD SEARCH — BATCH ${bIdx + 1} OF ${exhaustiveResult.batches.length}:`,
                scrubbedBatch,
                `ATTORNEY QUERY:\n${scrubbedPrompt}`,
                `List EVERY matching fact, document title, Bates stamp, page number, and key quote from this batch. Do not omit any hit.`,
              ].join('\n\n');
              vault.assertNoLeaks([scrubbedAssembled.primarySystemPrompt, mapPayload]);

              const mapRes = await this.llmClient.generateText({
                provider: effectivePrimaryProvider,
                model: effectivePrimaryModel,
                systemPrompt: scrubbedAssembled.primarySystemPrompt,
                userPrompt: mapPayload,
              });
              if (mapRes.text && mapRes.text.trim()) {
                batchSummaries.push(
                  `### Batch ${bIdx + 1}/${exhaustiveResult.batches.length}\n${mapRes.text.trim()}`
                );
              }
            }

            // Persist any new pseudonyms discovered in Batches 2..N and refresh the turn's PII audit
            this.db.saveMatterPiiVaultCipher(matter.id, vault.exportVaultEncrypted());
            decisionLog.piiAudit = vault.buildCombinedAudit(
              scrubbedPrompt,
              scrubbedBatchesForAudit.join('\n\n'),
              scrubbedAssembled.primarySystemPrompt
            );

            if (batchSummaries.length > 0) {
              // Hierarchical token-budgeted reduce: never slice or drop later batches
              const reduceBudgetTokens = Math.max(
                1500,
                Math.floor(corpusTokenBudget * 0.8)
              );
              let currentLevel = batchSummaries;
              let reduceRound = 0;

              while (reduceRound < 3) {
                const joined = currentLevel.join('\n\n');
                if (estimateTokens(joined) <= reduceBudgetTokens) {
                  const safeJoined = vault.scrub(joined).scrubbedText;
                  const reducePayload = [
                    `CONSOLIDATED EXHAUSTIVE RECORD SEARCH FINDINGS (${exhaustiveResult.totalMatchingChunks} total matching passages across ${exhaustiveResult.totalMatchingDocuments} documents):`,
                    safeJoined,
                    `ATTORNEY QUERY:\n${scrubbedPrompt}`,
                    `Synthesize all findings into one complete, deduplicated, page- and Bates-anchored report preserving every occurrence found across all batches.`,
                  ].join('\n\n');
                  vault.assertNoLeaks([
                    scrubbedAssembled.primarySystemPrompt,
                    reducePayload,
                  ]);
                  const reduceRes = await this.llmClient.generateText({
                    provider: effectivePrimaryProvider,
                    model: effectivePrimaryModel,
                    systemPrompt: scrubbedAssembled.primarySystemPrompt,
                    userPrompt: reducePayload,
                  });
                  candidateDraft =
                    reduceRes.text && reduceRes.text.trim().length > 0
                      ? reduceRes.text.trim()
                      : joined;
                  break;
                }

                // Partition currentLevel into groups that each fit within reduceBudgetTokens
                const groups: string[][] = [];
                let activeGroup: string[] = [];
                let activeTokens = 0;
                for (const item of currentLevel) {
                  const itemTokens = estimateTokens(item) + 4;
                  if (
                    activeGroup.length > 0 &&
                    activeTokens + itemTokens > reduceBudgetTokens
                  ) {
                    groups.push(activeGroup);
                    activeGroup = [];
                    activeTokens = 0;
                  }
                  activeGroup.push(item);
                  activeTokens += itemTokens;
                }
                if (activeGroup.length > 0) {
                  groups.push(activeGroup);
                }

                // Guard against non-shrinking single group
                if (groups.length <= 1) {
                  candidateDraft = joined;
                  break;
                }

                reduceRound++;
                const nextLevel: string[] = [];
                for (let gIdx = 0; gIdx < groups.length; gIdx++) {
                  emit({
                    phase: 'drafting_primary',
                    statusText: `Consolidating Matter Record findings (round ${reduceRound}, group ${gIdx + 1} of ${groups.length})...`,
                  });
                  const safeGroup = vault.scrub(groups[gIdx].join('\n\n')).scrubbedText;
                  const groupPayload = [
                    `INTERMEDIATE EXHAUSTIVE RECORD SYNTHESIS — ROUND ${reduceRound}, GROUP ${gIdx + 1} OF ${groups.length}:`,
                    safeGroup,
                    `ATTORNEY QUERY:\n${scrubbedPrompt}`,
                    `Merge and deduplicate these batch findings into concise page- and Bates-anchored entries without dropping a single matching page or Bates stamp.`,
                  ].join('\n\n');
                  vault.assertNoLeaks([
                    scrubbedAssembled.primarySystemPrompt,
                    groupPayload,
                  ]);
                  const groupRes = await this.llmClient.generateText({
                    provider: effectivePrimaryProvider,
                    model: effectivePrimaryModel,
                    systemPrompt: scrubbedAssembled.primarySystemPrompt,
                    userPrompt: groupPayload,
                  });
                  nextLevel.push(
                    groupRes.text && groupRes.text.trim().length > 0
                      ? groupRes.text.trim()
                      : groups[gIdx].join('\n\n')
                  );
                }
                currentLevel = nextLevel;
                if (reduceRound >= 3) {
                  candidateDraft = currentLevel.join('\n\n');
                }
              }

              if (
                scannedNotice &&
                candidateDraft &&
                !/scanned pdf notice/i.test(candidateDraft)
              ) {
                candidateDraft = `${candidateDraft}${scannedNotice}`;
              }
            } else {
              candidateDraft = this.buildDeterministicExhaustiveReport(
                userPrompt,
                exhaustiveResult,
                docs
              );
            }
          }
        } else {
          const primaryUserPayload = `MATTER RECORD EVIDENCE & MCP AUTHORITY VERIFICATION:\n${scrubbedCorpus}\n\nATTORNEY INSTRUCTION:\n${scrubbedPrompt}`;
          vault.assertNoLeaks([scrubbedAssembled.primarySystemPrompt, primaryUserPayload]);
          const liveRes = await this.llmClient.generateText({
            provider: effectivePrimaryProvider,
            model: effectivePrimaryModel,
            systemPrompt: scrubbedAssembled.primarySystemPrompt,
            userPrompt: primaryUserPayload,
          });
          if (liveRes.text && liveRes.text.trim().length > 0) {
            candidateDraft = liveRes.text.trim();
            if (MultiLLMClient.isDraftCutOff(candidateDraft, userPrompt)) {
              try {
                const safePartial = vault.scrub(candidateDraft).scrubbedText;
                const contPayload = [
                  `MATTER RECORD EVIDENCE & MCP AUTHORITY VERIFICATION:\n${scrubbedCorpus}`,
                  `ATTORNEY INSTRUCTION:\n${scrubbedPrompt}`,
                  `PARTIAL DRAFT ALREADY GENERATED (CUT OFF MID-DOCUMENT):\n${safePartial}`,
                  `Continue and complete the remainder of the legal work product in full (including all factual allegations with Bates pinpoints, all counts/causes of action, and the prayer for relief) without repeating the text already generated above.`,
                ].join('\n\n');
                vault.assertNoLeaks([scrubbedAssembled.primarySystemPrompt, contPayload]);
                const contRes = await this.llmClient.generateText({
                  provider: effectivePrimaryProvider,
                  model: effectivePrimaryModel,
                  systemPrompt: scrubbedAssembled.primarySystemPrompt,
                  userPrompt: contPayload,
                });
                if (contRes.text && contRes.text.trim().length > 0) {
                  candidateDraft = `${candidateDraft.trimEnd()}\n\n${contRes.text.trim()}`;
                }
              } catch {
                // Fall through to grounded completion if continuation call fails
              }

              if (MultiLLMClient.isDraftCutOff(candidateDraft, userPrompt)) {
                const completed = this.llmClient.completeCutOffLegalDraft({
                  partialDraft: candidateDraft,
                  userPrompt,
                  matter,
                  docs,
                  isRevisionPass: false,
                });
                candidateDraft = completed.draftText;
                const extraFromCompletion = await this.privacyRouter
                  .getPiiClassifier()
                  .extractContextualEntities(candidateDraft, {
                    allowlist: vault.getAllowlistSet(),
                  });
                if (extraFromCompletion.length > 0) {
                  vault.registerMatterRoster(matter, extraFromCompletion);
                }
              }
            }
          } else {
            primaryCallFailed = true;
            const emptyErr = `[${effectivePrimaryProvider.toUpperCase()} Error (${effectivePrimaryModel})]: Model returned an empty response.`;
            candidateDraft = [
              `### Model Call Error — ${effectivePrimaryProvider.toUpperCase()} (${effectivePrimaryModel})`,
              ``,
              `**Error**: ${emptyErr}`,
              ``,
              `No draft was generated because the model returned an empty response. Verify the selected model ID (**${effectivePrimaryModel}**) and credentials in **Settings → Providers & Models**, or select another model in the composer picker.`,
            ].join('\n');
            emit({
              phase: 'error',
              statusText: emptyErr,
            });
          }
        }
      } catch (err) {
        primaryCallFailed = true;
        const errMsg = (err as Error).message.replace(/[\r\n]+/g, ' ');
        const isNotLoggedIn =
          /not logged in|please run \/login|unauthenticated/i.test(errMsg);
        const readyAlternatives = this.db
          .listProviderConfigs()
          .filter(
            (p) =>
              p.enabled !== false &&
              p.hasApiKey &&
              p.id !== effectivePrimaryProvider
          )
          .flatMap((p) =>
            p.availableModels.slice(0, 2).map((m) => `\`${m.id}\``)
          )
          .slice(0, 3);
        const exampleModelsStr =
          readyAlternatives.length > 0
            ? readyAlternatives.join(', ')
            : '`gpt-6-luna`, `gemini-3.8-pro`, or `claude-sonnet-5-5`';
        const guidanceLine = isNotLoggedIn
          ? `No draft was generated because **${effectivePrimaryProvider.toUpperCase()}** is not signed in. Open **Connect Agents** or **Settings → Agent Setup & Providers** to sign in (\`claude auth login\` for Claude Pro/Max/Ultra, \`claude auth login --console\` for Anthropic Console billing, or paste an \`ANTHROPIC_API_KEY\`), or choose an active model (such as ${exampleModelsStr}) in the composer picker.`
          : `No draft was generated because the model call failed. Verify the selected model ID (**${effectivePrimaryModel}**) and API credentials in **Settings → Agent Setup & Providers**, or choose an active model (such as ${exampleModelsStr}) in the composer picker.`;
        candidateDraft = [
          `### Model Call Error — ${effectivePrimaryProvider.toUpperCase()} (${effectivePrimaryModel})`,
          ``,
          `**Error**: ${errMsg}`,
          ``,
          guidanceLine,
        ].join('\n');
        emit({
          phase: 'error',
          statusText: errMsg,
        });
      }
    } else if (
      !process.env.VITEST &&
      effectivePrimaryProvider !== 'legal-simulator'
    ) {
      primaryCallFailed = true;
      const missingCredErr = `[${effectivePrimaryProvider.toUpperCase()} Configuration Error (${effectivePrimaryModel})]: No active API key or authenticated agent session found for ${effectivePrimaryProvider}.`;
      candidateDraft = [
        `### Model Call Error — ${effectivePrimaryProvider.toUpperCase()} (${effectivePrimaryModel})`,
        ``,
        `**Error**: ${missingCredErr}`,
        ``,
        `No draft was generated. Configure your API key or sign in to this agent in **Settings → Providers & Models**, or select **Built-In Assistant** for offline test mode.`,
      ].join('\n');
      emit({
        phase: 'error',
        statusText: missingCredErr,
      });
    } else if (isExhaustiveMode && exhaustiveResult) {
      candidateDraft = this.buildDeterministicExhaustiveReport(
        userPrompt,
        exhaustiveResult,
        docs
      );
    } else {
      const simulated = this.llmClient.generateGroundedLegalDraft({
        userPrompt,
        matter,
        docs,
        isRevisionPass: false,
      });
      candidateDraft = simulated.draftText;
    }

    const initialDraftBeforeReview = candidateDraft;
    const allReviews: AdversarialReviewRecord[] = [];
    let finalCitationAudit: CitationAuditEntry[] = [];
    let revisionRoundsCompleted = 0;
    let revisedRedlineContent: string | undefined;
    let revisedRedlineRationale: string | undefined;

    // 4.5 Post-Draft Citation Extraction & CourtListener / Local Corpus Verification
    let postDraftCitationDossier = '';
    if (!primaryCallFailed && candidateDraft.trim().length > 0) {
      const verifyStart = Date.now();
      emit({
        phase: 'verifying_citations',
        statusText: 'Extracting and verifying legal citations against CourtListener & matter authorities...',
        detailText: 'Sending only extracted citation strings (zero client PII)',
      });
      const safeDraftForCitations = vault.scrub(candidateDraft).scrubbedText;
      const verification = await this.citationVerifier.verifyDraftCitations(
        matterId,
        safeDraftForCitations,
        docs
      );
      finalCitationAudit = verification.entries;
      postDraftCitationDossier = verification.dossier
        ? vault.scrub(verification.dossier).scrubbedText
        : '';

      const postVerifyToolCall: ToolCallRecord = {
        id: `tc-cit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName: 'verify_citation_lookup',
        args: {
          mode: 'post_draft',
          extractedCount: verification.entries.length,
          usedLiveCourtListener: verification.usedLiveCourtListener,
        },
        resultSummary: verification.summary,
        rawOutput: verification.rawOutput,
        durationMs: Math.max(12, Date.now() - verifyStart),
        status: 'completed',
      };
      toolCalls.push(postVerifyToolCall);
      emit({
        phase: 'verifying_citations',
        statusText: postVerifyToolCall.resultSummary,
        toolCall: postVerifyToolCall,
      });
    }

    // 5. Default Multi-LLM Adversarial Review Gate (runs for formal drafts or when review is explicitly enabled;
    // skipped for exhaustive Matter Record search indexes so critics without Batches 2..N never strip hits)
    const shouldRunReview =
      !primaryCallFailed &&
      !isExhaustiveMode &&
      advConfig.mode !== 'direct_bypass' &&
      (!isInformational || advConfig.mode === 'multi_llm_default');

    if (shouldRunReview && !isInformational) {
      emit({
        phase: 'adversarial_review',
        statusText:
          advConfig.mode === 'multi_llm_default'
            ? `Running Multi-LLM Adversarial Gate: ${advConfig.citationAuditorModel} (Citation Auditor) + ${advConfig.opposingCounselModel} (${
                isVermontCriminal ? "Deputy State's Attorney Critic" : 'Opposing Counsel'
              })...`
            : `Running Single-Critic Citation Audit (${advConfig.citationAuditorModel})...`,
        detailText:
          'Auditing citations, record pinpoints, and legal reasoning before presenting final answer',
      });

      const scrubbedToolCalls: ToolCallRecord[] = toolCalls.map((tc) => ({
        ...tc,
        args: this.scrubToolArgs(
          tc.args || {},
          (val) => vault.scrub(val).scrubbedText
        ),
        rawOutput: vault.scrub(tc.rawOutput || '').scrubbedText,
      }));

      const safeCandidateDraft = vault.scrub(candidateDraft).scrubbedText;
      vault.assertNoLeaks([
        scrubbedAssembled.citationAuditorSystemPrompt,
        scrubbedAssembled.opposingCounselSystemPrompt,
        scrubbedPrompt,
        safeCandidateDraft,
        ...(postDraftCitationDossier ? [postDraftCitationDossier] : []),
        ...scrubbedToolCalls.map((tc) => `${JSON.stringify(tc.args)}\n${tc.rawOutput}`),
      ]);

      const gateResult = await this.adversarialCoordinator.runAdversarialGate({
        messageId: assistantMessageId,
        round: 1,
        userPrompt: scrubbedPrompt,
        candidateDraft: safeCandidateDraft,
        toolCalls: scrubbedToolCalls,
        matter,
        assembledPrompts: scrubbedAssembled,
        config: advConfig,
        citationDossier: postDraftCitationDossier,
        citationAudit: finalCitationAudit,
      });

      finalCitationAudit = gateResult.updatedCitationAudit;

      const rehydratedReviews: AdversarialReviewRecord[] = gateResult.reviews.map(
        (rev) => ({
          ...rev,
          errorMessage: rev.errorMessage
            ? this.privacyRouter.rehydrate(rev.errorMessage, vault)
            : undefined,
          dissentingConsiderations: this.privacyRouter.rehydrate(
            rev.dissentingConsiderations || '',
            vault
          ),
          objections: (rev.objections || []).map((obj) => ({
            ...obj,
            location: this.privacyRouter.rehydrate(obj.location || '', vault),
            critique: this.privacyRouter.rehydrate(obj.critique || '', vault),
            requiredFix: this.privacyRouter.rehydrate(
              obj.requiredFix || '',
              vault
            ),
          })),
        })
      );

      allReviews.push(...rehydratedReviews);
      for (const rev of rehydratedReviews) {
        emit({
          phase: 'adversarial_review',
          statusText:
            rev.status === 'ERROR' || rev.verdict === 'ERROR'
              ? `${rev.criticTitle} (${rev.model}): ERROR — ${rev.errorMessage || 'Auditor unavailable'}`
              : `${rev.criticTitle} (${rev.model}): ${rev.verdict} (${rev.objections.length} objection(s))`,
          criticUpdate: rev,
        });
      }

      // 6. Automated Revision Pass if Critics Raise Material Objections
      if (gateResult.requiresRevision && advConfig.maxRevisionRounds >= 1) {
        revisionRoundsCompleted = 1;
        emit({
          phase: 'revising_after_critique',
          statusText: `Revising draft to cure ${gateResult.combinedObjections.length} adversarial objection(s)...`,
          detailText:
            'Primary model is incorporating Record Auditor & Opposing Critic objections and generating redline snapshot',
        });

        if (hasLivePrimary) {
          try {
            const objectionsFormatted = gateResult.combinedObjections
              .map(
                (o, i) =>
                  `${i + 1}. [${o.category}] (${o.location}): ${o.critique}\n   Required Fix: ${o.requiredFix}`
              )
              .join('\n');
            const safeObjectionsFormatted = vault.scrub(objectionsFormatted).scrubbedText;

            const safeDraftForRevision = vault.scrub(candidateDraft).scrubbedText;
            const isComplaintOrPetition = /\b(complaint|petition)\b/i.test(userPrompt);
            const completionInstruction = isComplaintOrPetition
              ? `Produce the COMPLETE, final, verified legal work product in full (including caption, all factual allegations with exact Bates pinpoints, all counts/causes of action, and prayer for relief), curing every objection above. Output the entire pleading directly in your response without omitting or truncating any section.`
              : `Produce the COMPLETE, final, verified legal work product in full matching the requested filing/document type (including all factual record pinpoints, legal arguments, and conclusion/relief requested), curing every objection above. Output the entire document directly in your response without omitting or truncating any section.`;

            const revUserPayload = [
              `ORIGINAL ATTORNEY PROMPT:\n${scrubbedPrompt}`,
              `RETRIEVED RECORD:\n${scrubbedCorpus}`,
              `YOUR INITIAL CANDIDATE DRAFT:\n${safeDraftForRevision}`,
              `MANDATORY ADVERSARIAL REVIEW OBJECTIONS TO CURE:\n${safeObjectionsFormatted}`,
              completionInstruction,
            ].join('\n\n');
            vault.assertNoLeaks([scrubbedAssembled.primarySystemPrompt, revUserPayload]);

            const revRes = await this.llmClient.generateText({
              provider: effectivePrimaryProvider,
              model: effectivePrimaryModel,
              systemPrompt: scrubbedAssembled.primarySystemPrompt,
              userPrompt: revUserPayload,
            });
            const revTrimmed = (revRes.text || '').trim();
            if (revTrimmed.length > 0) {
              if (MultiLLMClient.isDraftCutOff(revTrimmed, userPrompt)) {
                const completedRev = this.llmClient.completeCutOffLegalDraft({
                  partialDraft: revTrimmed,
                  userPrompt,
                  matter,
                  docs,
                  isRevisionPass: true,
                  objectionsToCure: gateResult.combinedObjections,
                });
                candidateDraft = completedRev.draftText;
                revisedRedlineContent = completedRev.proposedRedlineContent;
              } else {
                candidateDraft = revTrimmed;
                revisedRedlineContent = revTrimmed;
              }
              revisedRedlineRationale = `Cured ${gateResult.combinedObjections.length} adversarial review objections.`;
            } else {
              // Preserve the valid initial draft honestly without claiming objections were cured.
              const reason = 'Revision model returned an empty response.';
              emit({
                phase: 'revising_after_critique',
                statusText: `Revision pass failed (${reason}); preserving initial draft with unresolved objections.`,
              });
              const baseDraft = MultiLLMClient.isDraftCutOff(candidateDraft, userPrompt)
                ? this.llmClient.completeCutOffLegalDraft({
                    partialDraft: candidateDraft,
                    userPrompt,
                    matter,
                    docs,
                    isRevisionPass: false,
                  }).draftText
                : candidateDraft;
              const unresolvedSummary = gateResult.combinedObjections
                .map(
                  (o, idx) =>
                    `${idx + 1}. **Unresolved [${o.category}] (${o.location})**: ${o.requiredFix}`
                )
                .join('\n');
              candidateDraft = [
                baseDraft,
                `---`,
                `> **Revision Pass Notice (${effectivePrimaryProvider.toUpperCase()} / ${effectivePrimaryModel})**: Automated revision failed (\`${reason}\`). Your initial draft above was preserved verbatim; the ${gateResult.combinedObjections.length} adversarial review objection(s) below were **not** automatically cured and require review or retry:`,
                unresolvedSummary,
              ].join('\n\n');
              revisionRoundsCompleted = 0;
              revisedRedlineContent = undefined;
            }
          } catch (revErr) {
            const rawErrMsg = (revErr as Error)?.message || '';
            if (/confidentiality|pii engine unavailable|outbound.*guard/i.test(rawErrMsg)) {
              throw revErr;
            }
            const reason = rawErrMsg.replace(/[\r\n]+/g, ' ').trim() || 'Unknown revision error.';
            emit({
              phase: 'revising_after_critique',
              statusText: `Revision pass failed (${reason}); preserving initial draft with unresolved objections.`,
            });
            const baseDraft = MultiLLMClient.isDraftCutOff(candidateDraft, userPrompt)
              ? this.llmClient.completeCutOffLegalDraft({
                  partialDraft: candidateDraft,
                  userPrompt,
                  matter,
                  docs,
                  isRevisionPass: false,
                }).draftText
              : candidateDraft;
            const unresolvedSummary = gateResult.combinedObjections
              .map(
                (o, idx) =>
                  `${idx + 1}. **Unresolved [${o.category}] (${o.location})**: ${o.requiredFix}`
              )
              .join('\n');
            candidateDraft = [
              baseDraft,
              `---`,
              `> **Revision Pass Notice (${effectivePrimaryProvider.toUpperCase()} / ${effectivePrimaryModel})**: Automated revision failed (\`${reason}\`). Your initial draft above was preserved verbatim; the ${gateResult.combinedObjections.length} adversarial review objection(s) below were **not** automatically cured and require review or retry:`,
              unresolvedSummary,
            ].join('\n\n');
            revisionRoundsCompleted = 0;
            revisedRedlineContent = undefined;
          }
        } else {
          const revisedSim = this.llmClient.generateGroundedLegalDraft({
            userPrompt,
            matter,
            docs,
            isRevisionPass: true,
            objectionsToCure: gateResult.combinedObjections,
          });
          candidateDraft = revisedSim.draftText;
          revisedRedlineContent = revisedSim.proposedRedlineContent;
          revisedRedlineRationale = revisedSim.proposedRedlineRationale;
        }

        if (revisedRedlineContent) {
          // Rehydrate proposed redline content for the attorney workspace
          const restoredRedlineContent = this.privacyRouter.rehydrate(revisedRedlineContent, vault);
          const redlineCall = await this.toolExecutor.executeTool(
            matterId,
            'propose_document_redline',
            {
              newContent: restoredRedlineContent,
              rationaleSummary: revisedRedlineRationale,
              title: `Post-Adversarial Review Draft (${new Date().toLocaleTimeString()})`,
            },
            `${effectivePrimaryModel} (Reviewed by ${advConfig.citationAuditorModel} & ${advConfig.opposingCounselModel})`
          );
          toolCalls.push(redlineCall);
          emit({
            phase: 'revising_after_critique',
            statusText: redlineCall.resultSummary,
            toolCall: redlineCall,
          });
        }
      }
    }

    // 6.5 Re-verify citations after automated revision and audit any revised or newly added citations
    if (revisionRoundsCompleted > 0 && candidateDraft.trim().length > 0) {
      const postRevVerifyStart = Date.now();
      const priorByKey = new Map(
        finalCitationAudit.map((c) => [c.normalizedCitation.toLowerCase(), c])
      );
      const safeFinalDraft = vault.scrub(candidateDraft).scrubbedText;
      const postRevVerify = await this.citationVerifier.verifyDraftCitations(
        matterId,
        safeFinalDraft,
        docs
      );

      const postRevToolCall: ToolCallRecord = {
        id: `tc-cit-postrev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        toolName: 'verify_citation_lookup',
        args: {
          mode: 'post_revision',
          extractedCount: postRevVerify.entries.length,
          usedLiveCourtListener: postRevVerify.usedLiveCourtListener,
        },
        resultSummary: `Post-revision: ${postRevVerify.summary}`,
        rawOutput: postRevVerify.rawOutput,
        durationMs: Math.max(12, Date.now() - postRevVerifyStart),
        status: 'completed',
      };
      toolCalls.push(postRevToolCall);

      const carriedOverIds = new Set<string>();
      const mergedPostRevAudit = postRevVerify.entries.map((entry) => {
        const prior = priorByKey.get(entry.normalizedCitation.toLowerCase());
        if (
          prior &&
          entry.existenceStatus === prior.existenceStatus &&
          entry.holdingMatch === 'UNVERIFIED' &&
          prior.holdingMatch !== 'UNVERIFIED' &&
          prior.draftProposition === entry.draftProposition &&
          JSON.stringify(prior.draftQuotes || []) === JSON.stringify(entry.draftQuotes || [])
        ) {
          carriedOverIds.add(entry.id);
          return {
            ...entry,
            holdingMatch: prior.holdingMatch,
            matchedOpinionRole: prior.matchedOpinionRole,
            matchedOpinionAuthor: prior.matchedOpinionAuthor,
            holdingRationale: prior.holdingRationale,
            supportingExcerpt: entry.supportingExcerpt || prior.supportingExcerpt,
          };
        }
        return entry;
      });

      const needsPostRevAudit =
        advConfig.mode !== 'direct_bypass' &&
        !isInformational &&
        mergedPostRevAudit.some(
          (entry) =>
            !carriedOverIds.has(entry.id) &&
            (entry.existenceStatus === 'NOT_FOUND' ||
              Boolean(entry.caseNameMismatch) ||
              entry.holdingMatch === 'DISSENT_OR_CONCURRENCE_ONLY' ||
              entry.holdingMatch === 'MISQUOTED' ||
              (entry.holdingMatch === 'UNVERIFIED' &&
                entry.hasFullOpinionText !== false &&
                (entry.existenceStatus === 'VERIFIED' ||
                  entry.existenceStatus === 'VERIFIED_LOCAL_CORPUS')))
        );

      if (needsPostRevAudit) {
        emit({
          phase: 'adversarial_review',
          statusText:
            'Re-auditing revised and newly added citations for holding alignment...',
        });
        const scrubbedPostRevDossier = postRevVerify.dossier
          ? vault.scrub(postRevVerify.dossier).scrubbedText
          : '';
        const scrubbedPostRevTools: ToolCallRecord[] = toolCalls.map((tc) => ({
          ...tc,
          args: this.scrubToolArgs(
            tc.args || {},
            (val) => vault.scrub(val).scrubbedText
          ),
          rawOutput: vault.scrub(tc.rawOutput || '').scrubbedText,
        }));
        vault.assertNoLeaks([
          scrubbedAssembled.citationAuditorSystemPrompt,
          scrubbedPrompt,
          safeFinalDraft,
          ...(scrubbedPostRevDossier ? [scrubbedPostRevDossier] : []),
          ...scrubbedPostRevTools.map(
            (tc) => `${JSON.stringify(tc.args)}\n${tc.rawOutput}`
          ),
        ]);

        const postRevGate = await this.adversarialCoordinator.runAdversarialGate({
          messageId: assistantMessageId,
          round: 2,
          userPrompt: scrubbedPrompt,
          candidateDraft: safeFinalDraft,
          toolCalls: scrubbedPostRevTools,
          matter,
          assembledPrompts: scrubbedAssembled,
          config: { ...advConfig, mode: 'single_critic' },
          citationDossier: scrubbedPostRevDossier,
          citationAudit: mergedPostRevAudit,
        });

        const mergedById = new Map(mergedPostRevAudit.map((e) => [e.id, e]));
        finalCitationAudit = postRevGate.updatedCitationAudit.map((entry) => {
          const carried = carriedOverIds.has(entry.id)
            ? mergedById.get(entry.id)
            : undefined;
          if (carried && entry.holdingMatch === 'UNVERIFIED') {
            return carried;
          }
          return entry;
        });

        if (postRevGate.hasReviewerError || postRevGate.combinedObjections.length > 0) {
          const postRevReviews: AdversarialReviewRecord[] = postRevGate.reviews.map(
            (rev) => ({
              ...rev,
              errorMessage: rev.errorMessage
                ? this.privacyRouter.rehydrate(rev.errorMessage, vault)
                : undefined,
              dissentingConsiderations: this.privacyRouter.rehydrate(
                rev.dissentingConsiderations || '',
                vault
              ),
              objections: (rev.objections || []).map((obj) => ({
                ...obj,
                location: this.privacyRouter.rehydrate(obj.location || '', vault),
                critique: this.privacyRouter.rehydrate(obj.critique || '', vault),
                requiredFix: this.privacyRouter.rehydrate(
                  obj.requiredFix || '',
                  vault
                ),
              })),
            })
          );
          allReviews.push(...postRevReviews);
          // Mark revision as uncured when post-revision audit surfaced new unresolved objections
          if (postRevGate.combinedObjections.length > 0) {
            revisionRoundsCompleted = 0;
          }
        }
      } else {
        finalCitationAudit = mergedPostRevAudit;
      }
    }

    if ((!shouldRunReview || isInformational) && finalCitationAudit.length > 0) {
      finalCitationAudit = finalCitationAudit.map((entry) =>
        entry.holdingMatch === 'UNVERIFIED' &&
        /pending Citation Auditor/i.test(entry.holdingRationale)
          ? {
              ...entry,
              holdingRationale:
                'Authority text retrieved; automated Citation Auditor holding review did not run in this mode.',
            }
          : entry
      );
    }

    // 7. Inbound Re-Hydration: Restore pseudonym tokens locally before presenting to attorney
    candidateDraft = this.privacyRouter.rehydrate(candidateDraft, vault);
    const finalInitialDraft =
      initialDraftBeforeReview !== candidateDraft
        ? this.privacyRouter.rehydrate(initialDraftBeforeReview, vault)
        : undefined;
    const rehydratedCitationAudit = this.rehydrateCitationAuditEntries(
      finalCitationAudit,
      vault
    );

    // Ensure formal work product drafts always record a redline version even when critics approve in Round 1 or in direct_bypass mode
    // (Never overwrite Work Product with an exhaustive Matter Record search index)
    if (
      !isInformational &&
      !isExhaustiveMode &&
      candidateDraft.trim().length > 0 &&
      !toolCalls.some((tc) => tc.toolName === 'propose_document_redline')
    ) {
      const directRedlineCall = await this.toolExecutor.executeTool(
        matterId,
        'propose_document_redline',
        {
          newContent: candidateDraft,
          rationaleSummary: `Initial work product draft for instruction: "${userPrompt.slice(0, 80)}"`,
          title: `Work Product Draft (${new Date().toLocaleTimeString()})`,
        },
        effectivePrimaryModel
      );
      toolCalls.push(directRedlineCall);
    }

    const assistantMessage: LegalMessage = {
      id: assistantMessageId,
      matterId,
      issueId: effectiveIssueId,
      role: 'assistant',
      ...(isExhaustiveMode ? { category: 'ADVISORY' as const } : {}),
      content: candidateDraft,
      initialDraftBeforeReview: finalInitialDraft,
      primaryProvider: effectivePrimaryProvider,
      primaryModel: effectivePrimaryModel,
      routeTier: selectedTier,
      routingLogId: decisionLog.id,
      piiAudit: decisionLog.piiAudit,
      reviewModeUsed: advConfig.mode,
      assembledSystemPromptSnapshot: assembled.primarySystemPrompt,
      toolCalls,
      adversarialReviews: allReviews,
      citationAudit: rehydratedCitationAudit,
      revisionRoundsCompleted,
      durationMs: Math.max(1, Date.now() - turnStartTime),
      createdAt: new Date().toISOString(),
    };

    this.db.insertMessage(assistantMessage);

    const hasIncompleteReview = allReviews.some(
      (r) =>
        r.status === 'ERROR' ||
        r.verdict === 'ERROR' ||
        r.status === 'SKIPPED' ||
        r.verdict === 'SKIPPED'
    );
    emit({
      phase: 'completed',
      statusText: hasIncompleteReview
        ? 'Legal Agent Turn Complete — Review Incomplete (Auditor Unavailable).'
        : 'Legal Agent Turn & Multi-LLM Adversarial Review Complete.',
    });

    return {
      userMessage,
      assistantMessage,
    };
  }

  /**
   * Re-runs post-draft citation verification (CourtListener + local corpus) and the
   * Adversarial Review Gate on an existing assistant message, persisting results in place.
   */
  async retryMessageReview(params: {
    matterId: string;
    messageId: string;
    onProgress?: (event: AgentProgressEvent) => void;
  }): Promise<LegalMessage> {
    const { matterId, messageId, onProgress } = params;
    const emit = (event: Omit<AgentProgressEvent, 'matterId'>) => {
      onProgress?.({ matterId, ...event });
    };

    const matter = this.db.getMatter(matterId);
    if (!matter) {
      throw new Error(`Matter not found: ${matterId}`);
    }
    const targetMsg = this.db.getMessage(messageId);
    if (!targetMsg || targetMsg.role !== 'assistant' || targetMsg.matterId !== matterId) {
      throw new Error(`Assistant message not found in matter ${matterId}: ${messageId}`);
    }

    const threadMessages = this.db.listMessages(matterId, targetMsg.issueId);
    const targetIdx = threadMessages.findIndex((m) => m.id === messageId);
    const precedingUserMsg =
      targetIdx > 0
        ? [...threadMessages.slice(0, targetIdx)]
            .reverse()
            .find((m) => m.role === 'user')
        : undefined;
    const userPrompt =
      precedingUserMsg?.content ||
      'Verify citations and complete adversarial review for this legal draft.';

    const docs = this.db.listDocuments(matterId);
    const promptSettings = this.db.getSystemPromptSettings();
    const advConfig = this.db.getAdversarialConfig();
    const effectiveMode =
      advConfig.mode === 'direct_bypass' ? 'multi_llm_default' : advConfig.mode;
    const effectiveConfig = { ...advConfig, mode: effectiveMode };

    const activeIssue = targetMsg.issueId ? this.db.getIssue(targetMsg.issueId) : null;
    const assembled = PromptAssembler.assembleForMatter(
      promptSettings,
      matter,
      activeIssue?.practiceArea
    );

    const { toolCalls: corpusCalls, toolContextStr } = await this.retrieveTurnContext({
      matter,
      docs,
      userPrompt,
      primaryModel: targetMsg.primaryModel || effectiveConfig.primaryModel,
      emit,
    });

    const routingResult = await this.privacyRouter.evaluateAndScrub({
      matter,
      userPrompt,
      corpusExcerpts: toolContextStr,
      systemPrompts: assembled,
      documentFilenames: docs.map((d) => d.fileName),
      turnNumber: threadMessages.length + 1,
      overrideProvider: effectiveConfig.primaryProvider,
      overrideModel: effectiveConfig.primaryModel,
      persistLog: false,
    });

    const { scrubbedPrompt, vault } = routingResult;
    const scrubbedAssembled = routingResult.scrubbedSystemPrompts
      ? {
          ...assembled,
          primarySystemPrompt: routingResult.scrubbedSystemPrompts.primarySystemPrompt,
          citationAuditorSystemPrompt:
            routingResult.scrubbedSystemPrompts.citationAuditorSystemPrompt,
          opposingCounselSystemPrompt:
            routingResult.scrubbedSystemPrompts.opposingCounselSystemPrompt,
        }
      : assembled;

    const safeDraft = vault.scrub(targetMsg.content).scrubbedText;
    const verifyStart = Date.now();
    emit({
      phase: 'verifying_citations',
      statusText: 'Re-running CourtListener & local corpus citation verification...',
    });
    const verification = await this.citationVerifier.verifyDraftCitations(
      matterId,
      safeDraft,
      docs
    );
    const scrubbedDossier = verification.dossier
      ? vault.scrub(verification.dossier).scrubbedText
      : '';

    const retryVerifyCall: ToolCallRecord = {
      id: `tc-cit-retry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolName: 'verify_citation_lookup',
      args: {
        mode: 'retry_post_draft',
        extractedCount: verification.entries.length,
        usedLiveCourtListener: verification.usedLiveCourtListener,
      },
      resultSummary: verification.summary,
      rawOutput: verification.rawOutput,
      durationMs: Math.max(12, Date.now() - verifyStart),
      status: 'completed',
    };

    const existingNonVerifyCalls = (targetMsg.toolCalls || []).filter(
      (tc) => tc.toolName !== 'verify_citation_lookup'
    );
    const updatedToolCalls = [
      ...(existingNonVerifyCalls.length > 0 ? existingNonVerifyCalls : corpusCalls),
      retryVerifyCall,
    ];

    const scrubbedToolCalls: ToolCallRecord[] = updatedToolCalls.map((tc) => ({
      ...tc,
      args: this.scrubToolArgs(tc.args || {}, (val) => vault.scrub(val).scrubbedText),
      rawOutput: vault.scrub(tc.rawOutput || '').scrubbedText,
    }));

    vault.assertNoLeaks([
      scrubbedAssembled.citationAuditorSystemPrompt,
      scrubbedAssembled.opposingCounselSystemPrompt,
      scrubbedPrompt,
      safeDraft,
      ...(scrubbedDossier ? [scrubbedDossier] : []),
      ...scrubbedToolCalls.map((tc) => `${JSON.stringify(tc.args)}\n${tc.rawOutput}`),
    ]);

    emit({
      phase: 'adversarial_review',
      statusText: 'Retrying Multi-LLM Adversarial Peer Review...',
    });

    const gateResult = await this.adversarialCoordinator.runAdversarialGate({
      messageId,
      round: 1,
      userPrompt: scrubbedPrompt,
      candidateDraft: safeDraft,
      toolCalls: scrubbedToolCalls,
      matter,
      assembledPrompts: scrubbedAssembled,
      config: effectiveConfig,
      citationDossier: scrubbedDossier,
      citationAudit: verification.entries,
    });

    const rehydratedReviews: AdversarialReviewRecord[] = gateResult.reviews.map(
      (rev) => ({
        ...rev,
        errorMessage: rev.errorMessage
          ? this.privacyRouter.rehydrate(rev.errorMessage, vault)
          : undefined,
        dissentingConsiderations: this.privacyRouter.rehydrate(
          rev.dissentingConsiderations || '',
          vault
        ),
        objections: (rev.objections || []).map((obj) => ({
          ...obj,
          location: this.privacyRouter.rehydrate(obj.location || '', vault),
          critique: this.privacyRouter.rehydrate(obj.critique || '', vault),
          requiredFix: this.privacyRouter.rehydrate(obj.requiredFix || '', vault),
        })),
      })
    );

    const rehydratedCitationAudit = this.rehydrateCitationAuditEntries(
      gateResult.updatedCitationAudit,
      vault
    );

    const persisted = this.db.updateMessageReviewState(messageId, {
      adversarialReviews: rehydratedReviews,
      citationAudit: rehydratedCitationAudit,
      toolCalls: updatedToolCalls,
    });

    emit({
      phase: 'completed',
      statusText: gateResult.hasReviewerError
        ? 'Retry complete — Review still incomplete (auditor unavailable).'
        : 'Peer Review & Citation Audit Retry Complete.',
    });

    return persisted || targetMsg;
  }

  /**
   * Synthesizes findings and drafted sections across multiple Case Issues (or matter drafts)
   * into a unified Master Brief work-product document and redline version (§10.3).
   */
  async synthesizeMasterBrief(params: {
    matterId: string;
    issueIds?: string[];
    briefTitle?: string;
    onProgress?: (event: AgentProgressEvent) => void;
  }): Promise<{
    assistantMessage: LegalMessage;
    synthesizedContent: string;
    includedIssueCount: number;
  }> {
    const { matterId, issueIds, briefTitle, onProgress } = params;
    const emit = (event: Omit<AgentProgressEvent, 'matterId'>) => {
      onProgress?.({ matterId, ...event });
    };

    const matter = this.db.getMatter(matterId);
    if (!matter) {
      throw new Error(`Matter not found: ${matterId}`);
    }

    const allIssues = this.db.listIssues(matterId);
    const targetIssues =
      issueIds && issueIds.length > 0
        ? allIssues.filter((i) => issueIds.includes(i.id))
        : allIssues;

    const docs = this.db.listDocuments(matterId);
    const facts = this.db.listChronologyFacts(matterId);
    const allMessages = this.db.listMessages(matterId);

    emit({
      phase: 'assembling_prompt',
      statusText: 'Synthesizing Case Issues into Master Brief...',
      detailText: `Combining ${targetIssues.length || 1} issue workstreams across ${docs.length} matter exhibits`,
    });

    const romanNumerals = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
    const issueSections: { title: string; role?: string; body: string; issueId?: string }[] = [];

    for (const issue of targetIssues) {
      const issueMsgs = allMessages.filter(
        (m) => m.issueId === issue.id && m.role === 'assistant' && m.category !== 'ADVISORY'
      );
      const latestDraft = issueMsgs[issueMsgs.length - 1];
      const cleanedBody = latestDraft
        ? latestDraft.content
            .replace(/^>\s*\[!NOTE\][\s\S]*?\n\n/, '')
            .trim()
        : `### ${issue.title}\n\n- **Issue Focus**: ${issue.description || issue.title}\n- **Governing Record**: Grounded in ${
            docs
              .filter((d) => d.category !== 'WORK_PRODUCT')
              .slice(0, 3)
              .map((d) => `${d.title} (${d.batesRange})`)
              .join('; ') || matter.jurisdiction
          }.`;
      issueSections.push({
        title: issue.title,
        role: issue.specialistRole,
        body: cleanedBody,
        issueId: issue.id,
      });
    }

    // Fallback if no issue-specific drafts exist yet: include top-level work product drafts
    if (issueSections.length === 0) {
      const generalDrafts = allMessages.filter(
        (m) => !m.issueId && m.role === 'assistant' && m.category !== 'ADVISORY'
      );
      for (let idx = 0; idx < generalDrafts.length; idx++) {
        issueSections.push({
          title: `Principal Legal Argument ${idx + 1}`,
          body: generalDrafts[idx].content
            .replace(/^>\s*\[!NOTE\][\s\S]*?\n\n/, '')
            .trim(),
        });
      }
    }

    const effectiveTitle =
      briefTitle?.trim() ||
      `${matter.name} — Consolidated Master Brief (${matter.matterNumber})`;

    const exhibitListMd = docs
      .filter((d) => d.category !== 'WORK_PRODUCT')
      .map((d) => `- **${d.title}** (\`${d.batesRange}\`): ${d.summary}`)
      .join('\n');

    const chronologyMd =
      facts.length > 0
        ? facts
            .map(
              (f) =>
                `- **${f.factDate}**: ${f.eventDescription} *(${f.sourceCitation})* [${f.status}]`
            )
            .join('\n')
        : exhibitListMd || `- Record grounded in ${matter.jurisdiction} filings.`;

    const synthesizedSectionsMd = issueSections
      .map((sec, idx) => {
        const roman = romanNumerals[idx] || String(idx + 1);
        const roleTag = sec.role ? ` *(${sec.role})*` : '';
        return `## SECTION ${roman}: ${sec.title.toUpperCase()}${roleTag}\n\n${sec.body}`;
      })
      .join('\n\n---\n\n');

    const masterBriefContent = [
      `# ${effectiveTitle.toUpperCase()}`,
      ``,
      `**Governing Forum**: ${matter.jurisdiction}`,
      `**Docket / Matter No.**: ${matter.matterNumber}`,
      `**Client / Party**: ${matter.clientName}`,
      `**Citation Style**: ${matter.citationStyle}`,
      `**Synthesized Case Issues**: ${
        targetIssues.map((i) => i.title).join(' • ') || 'Consolidated Matter Workstreams'
      }`,
      ``,
      `---`,
      ``,
      `## CONSOLIDATED STATEMENT OF THE RECORD & MATERIAL FACTS`,
      ``,
      chronologyMd,
      ``,
      `---`,
      ``,
      synthesizedSectionsMd ||
        `## SECTION I: CONSOLIDATED LEGAL ANALYSIS\n\nAll arguments grounded in the ${matter.name} evidentiary record (${matter.matterNumber}).`,
      ``,
      `---`,
      ``,
      `## CONCLUSION & CONSOLIDATED PRAYER FOR RELIEF`,
      ``,
      `WHEREFORE, based upon the foregoing synthesized issue analyses, verified record pinpoints, and controlling authorities in ${matter.jurisdiction}, Counsel for ${matter.clientName} respectfully requests that the Court grant the relief set forth across Sections ${
        issueSections.map((_, i) => romanNumerals[i] || String(i + 1)).join(', ') || 'I'
      } above.`,
    ].join('\n');

    const advConfig = this.db.getAdversarialConfig();
    const redlineCall = await this.toolExecutor.executeTool(
      matterId,
      'propose_document_redline',
      {
        newContent: masterBriefContent,
        rationaleSummary: `Synthesized Master Brief combining ${
          targetIssues.length || issueSections.length || 1
        } Case Issue workstream(s) into a unified pleading.`,
        title: effectiveTitle,
      },
      `${advConfig.primaryModel} (Master Brief Synthesis)`
    );

    for (const issue of targetIssues) {
      this.db.updateIssueStatus(issue.id, 'synthesized', false);
    }

    const assistantMessage: LegalMessage = {
      id: `msg-master-brief-${Date.now()}`,
      matterId,
      role: 'assistant',
      category: 'WORK_PRODUCT',
      content: masterBriefContent,
      primaryProvider: advConfig.primaryProvider,
      primaryModel: advConfig.primaryModel,
      reviewModeUsed: advConfig.mode,
      toolCalls: [redlineCall],
      adversarialReviews: [],
      revisionRoundsCompleted: 0,
      createdAt: new Date().toISOString(),
    };
    this.db.insertMessage(assistantMessage);

    emit({
      phase: 'completed',
      statusText: `Synthesized Master Brief across ${targetIssues.length || issueSections.length || 1} Case Issue(s).`,
    });

    return {
      assistantMessage,
      synthesizedContent: masterBriefContent,
      includedIssueCount: targetIssues.length || issueSections.length || 1,
    };
  }

  /**
   * Merges findings and drafted work product from a forked or specialized Case Issue
   * back into its parent Case Issue (or the Matter's primary workstream) and updates
   * the Matter's Master Brief redline, modeled on T3 Code's `merge_back` transfer.
   */
  async mergeBackIssue(params: {
    issueId: string;
    targetIssueId?: string | null;
    onProgress?: (event: AgentProgressEvent) => void;
  }): Promise<{
    mergedMessage: LegalMessage;
    targetIssueId: string | null;
  }> {
    const sourceIssue = this.db.getIssue(params.issueId);
    if (!sourceIssue) {
      throw new Error(`Case Issue not found: ${params.issueId}`);
    }

    const matterId = sourceIssue.matterId;
    const matter = this.db.getMatter(matterId);
    if (!matter) {
      throw new Error(`Matter not found: ${matterId}`);
    }

    const resolvedTargetIssueId =
      params.targetIssueId !== undefined
        ? params.targetIssueId
        : sourceIssue.parentIssueId &&
          sourceIssue.parentIssueId !== 'primary' &&
          this.db.getIssue(sourceIssue.parentIssueId)
        ? sourceIssue.parentIssueId
        : null;

    const targetIssue = resolvedTargetIssueId
      ? this.db.getIssue(resolvedTargetIssueId)
      : null;

    const sourceMessages = this.db.listMessages(matterId, sourceIssue.id);
    const assistantTurns = sourceMessages.filter(
      (m) => m.role === 'assistant' && !m.id.startsWith('msg-fork-')
    );
    const latestAssistant =
      assistantTurns[assistantTurns.length - 1] ??
      sourceMessages.filter((m) => m.role === 'assistant').slice(-1)[0];

    const findingsBody = latestAssistant
      ? latestAssistant.content.replace(/^>\s*\[!NOTE\][\s\S]*?\n\n/, '').trim()
      : `Completed analysis for **${sourceIssue.title}** (${
          sourceIssue.description || matter.jurisdiction
        }).`;

    const mergedContent = [
      `# INCORPORATED ISSUE ANALYSIS: ${sourceIssue.title.toUpperCase()}`,
      ``,
      `**Merged From Case Issue**: ${sourceIssue.title}${
        sourceIssue.specialistRole ? ` • *${sourceIssue.specialistRole}*` : ''
      }`,
      `**Target Workstream**: ${targetIssue ? targetIssue.title : `${matter.name} (Primary Matter Record)`}`,
      `**Docket / Forum**: ${matter.matterNumber} • ${matter.jurisdiction}`,
      ``,
      `---`,
      ``,
      findingsBody,
    ].join('\n');

    const advConfig = this.db.getAdversarialConfig();
    const redlineCall = await this.toolExecutor.executeTool(
      matterId,
      'propose_document_redline',
      {
        newContent: mergedContent,
        rationaleSummary: `Incorporated findings from "${sourceIssue.title}" into ${
          targetIssue ? targetIssue.title : matter.name
        }.`,
        title: `${matter.name} — Incorporated ${sourceIssue.title}`,
      },
      `${advConfig.primaryModel} (Issue Synthesis)`
    );

    this.db.updateIssueStatus(sourceIssue.id, 'synthesized', false);
    this.db.setActiveIssueId(matterId, resolvedTargetIssueId, false);

    const mergedMessage: LegalMessage = {
      id: `msg-merge-back-${Date.now()}`,
      matterId,
      issueId: resolvedTargetIssueId || undefined,
      role: 'assistant',
      category: 'WORK_PRODUCT',
      content: mergedContent,
      primaryProvider: advConfig.primaryProvider,
      primaryModel: advConfig.primaryModel,
      reviewModeUsed: advConfig.mode,
      toolCalls: [redlineCall],
      adversarialReviews: latestAssistant?.adversarialReviews ?? [],
      citationAudit: latestAssistant?.citationAudit,
      revisionRoundsCompleted: latestAssistant?.revisionRoundsCompleted ?? 0,
      createdAt: new Date().toISOString(),
    };
    this.db.insertMessage(mergedMessage, true);

    params.onProgress?.({
      matterId,
      phase: 'completed',
      statusText: `Merged "${sourceIssue.title}" back into ${
        targetIssue ? targetIssue.title : 'Primary Case Workstream'
      }.`,
    });

    return {
      mergedMessage,
      targetIssueId: resolvedTargetIssueId,
    };
  }
}

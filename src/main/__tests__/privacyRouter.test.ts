import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LegalDatabase } from '../db/database';
import { LegalAgentLoop } from '../agent/LegalAgentLoop';
import { PiiScrubberVault } from '../agent/router/PiiScrubberVault';
import { OnnxRouterEngine } from '../agent/router/OnnxRouterEngine';
import { OnnxPiiClassifier, computeShieldedRanges } from '../agent/router/OnnxPiiClassifier';
import { WordPieceTokenizer } from '../agent/router/WordPieceTokenizer';
import { RoutingDebugLogger } from '../agent/router/RoutingDebugLogger';
import { LocalPrivacyModelRouter } from '../agent/router/LocalPrivacyModelRouter';
import { Matter, RoutingDecisionLog } from '../../shared/types';

describe('Phase 2 Item 7: LocalPrivacyModelRouter, PiiScrubberVault & RoutingDebugLogger', () => {
  let tmpDir: string;
  let db: LegalDatabase;
  let sampleMatter: Matter;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-router-test-'));
    db = new LegalDatabase(tmpDir);
    await db.initialize();

    sampleMatter = {
      id: 'matter-vt-state-v-thorne',
      name: 'State of Vermont v. Marcus Thorne',
      clientName: 'Marcus Thorne',
      matterNumber: '26-CR-04118',
      practiceArea: 'vt_suppression_art11',
      jurisdiction: 'Vermont Superior Court, Washington Criminal Division',
      citationStyle: 'Vermont Rules / Public Domain (20XX VT XX)',
      folderPath: '~/Matters/26-CR-04118-Thorne',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('PiiScrubberVault & Evidentiary Allowlist Protection', () => {
    it('accurately strips client names and docket IDs while preserving Bluebook citations, Bates stamps, and timestamps', () => {
      const vault = new PiiScrubberVault();
      vault.registerMatterRoster(sampleMatter);

      const rawInput =
        'Marcus Thorne was stopped under docket 26-CR-04118. ' +
        'At 23:21:10 on BWC footage [STATE-BWC-0014], the officer initiated an exit order. ' +
        'Defense argues under State v. Sprague, 2003 VT 20, ¶ 16, State v. Bauder, 2007 VT 16, and ' +
        'Vt. Const. ch. I, art. 11 that exit orders require reasonable suspicion. ' +
        'See also 13 V.S.A. § 7554 and deposition [DEF-DEP-0018].';

      const { scrubbedText, audit } = vault.scrub(rawInput);

      // Verify PII is scrubbed
      expect(scrubbedText).not.toContain('Marcus Thorne');
      expect(scrubbedText).toContain('[CLIENT_DEFENDANT_1]');
      expect(scrubbedText).not.toContain('26-CR-04118');
      expect(scrubbedText).toContain('[DOCKET_ID_1]');

      // CRITICAL: Verify citations, Bates stamps, and BWC timestamps are 100% PRESERVED
      expect(scrubbedText).toContain('23:21:10');
      expect(scrubbedText).toContain('[STATE-BWC-0014]');
      expect(scrubbedText).toContain('2003 VT 20');
      expect(scrubbedText).toContain('2007 VT 16');
      expect(scrubbedText).toContain('Vt. Const. ch. I, art. 11');
      expect(scrubbedText).toContain('13 V.S.A. § 7554');
      expect(scrubbedText).toContain('[DEF-DEP-0018]');

      // Verify audit metrics & attorney-readable local redaction entries
      expect(audit.entitiesDetectedCount).toBeGreaterThanOrEqual(2);
      expect(audit.tokensMasked).toContain('[CLIENT_DEFENDANT_1]');
      expect(audit.tokensMasked).toContain('[DOCKET_ID_1]');
      expect(audit.rehydrationSuccessful).toBe(true);
      expect(audit.redactedEntries).toBeDefined();
      expect(
        audit.redactedEntries?.some(
          (e) =>
            e.placeholder === '[CLIENT_DEFENDANT_1]' &&
            e.localValue === 'Marcus Thorne' &&
            e.categoryLabel === 'Client / Party Name'
        )
      ).toBe(true);
      expect(
        audit.redactedEntries?.some(
          (e) =>
            e.placeholder === '[DOCKET_ID_1]' &&
            e.localValue === '26-CR-04118' &&
            e.categoryLabel === 'Docket / Case Number'
        )
      ).toBe(true);

      // Test Reversible Re-Hydration
      const rehydrated = vault.rehydrate(scrubbedText);
      expect(rehydrated).toContain('Marcus Thorne');
      expect(rehydrated).toContain('26-CR-04118');
      expect(rehydrated).toBe(rawInput);
    });

    it('scrubs structured PII regexes: SSN, phone numbers, emails, addresses, driver licenses, and accounts', () => {
      const vault = new PiiScrubberVault();
      vault.registerMatterRoster(sampleMatter);

      const confidentialText =
        'Client Marcus Thorne (SSN: 987-65-4321, DOB: 05/14/1986) resides at 142 North Main Street. ' +
        'Contact phone: (802) 555-0199, email: marcus.thorne@example.com. ' +
        'Driver License DL: V8921829. Card: 4111-2222-3333-4444. Ref pinpoint [STATE-0001].';

      const { scrubbedText, audit } = vault.scrub(confidentialText);

      expect(scrubbedText).not.toContain('987-65-4321');
      expect(scrubbedText).toContain('[SSN_REDACTED_1]');

      expect(scrubbedText).not.toContain('(802) 555-0199');
      expect(scrubbedText).toContain('[PHONE_REDACTED_1]');

      expect(scrubbedText).not.toContain('marcus.thorne@example.com');
      expect(scrubbedText).toContain('[EMAIL_REDACTED_1]');

      expect(scrubbedText).not.toContain('142 North Main Street');
      expect(scrubbedText).toContain('[ADDRESS_REDACTED_1]');

      expect(scrubbedText).not.toContain('V8921829');
      expect(scrubbedText).toContain('[DL_NUMBER_1]');

      expect(scrubbedText).not.toContain('4111-2222-3333-4444');
      expect(scrubbedText).toContain('[ACCOUNT_REDACTED_1]');

      // Bates stamp must NOT be scrubbed
      expect(scrubbedText).toContain('[STATE-0001]');

      // Full inbound re-hydration test
      const restored = vault.rehydrate(scrubbedText);
      expect(restored).toContain('Marcus Thorne');
      expect(restored).toContain('987-65-4321');
      expect(restored).toContain('(802) 555-0199');
      expect(restored).toContain('marcus.thorne@example.com');
      expect(restored).toContain('142 North Main Street');
      expect(restored).toContain('V8921829');
      expect(restored).toContain('4111-2222-3333-4444');
      expect(restored).toBe(confidentialText);
    });

    it('encrypts and restores pseudonym vault mappings using safeStorage / encryptor', () => {
      const vault = new PiiScrubberVault();
      vault.registerMatterRoster(sampleMatter);
      vault.scrub('Marcus Thorne phone 802-555-1234');

      const cipher = vault.exportVaultEncrypted();
      expect(typeof cipher).toBe('string');
      expect(cipher.length).toBeGreaterThan(0);

      const restoredVault = new PiiScrubberVault();
      restoredVault.importVaultDecrypted(cipher);

      expect(restoredVault.rehydrate('Defendant [CLIENT_DEFENDANT_1] called [PHONE_REDACTED_1]')).toBe(
        'Defendant Marcus Thorne called 802-555-1234'
      );
    });
  });

  describe('OnnxPiiClassifier & Contextual NER', () => {
    it('detects uncataloged law enforcement officers and judges as contextual legal entities', async () => {
      const classifier = new OnnxPiiClassifier();
      const text =
        'Trooper Daniel Kelly conducted the stop while Officer David Chen operated the BWC. ' +
        'Presiding Judge Mary Miles Teachout reviewed the warrant application.';

      const entities = await classifier.extractContextualEntities(text);

      expect(entities.length).toBeGreaterThanOrEqual(3);
      expect(entities.some((e) => e.name === 'Trooper Daniel Kelly' && e.category === 'OFFICER_NAME')).toBe(true);
      expect(entities.some((e) => e.name === 'Officer David Chen' && e.category === 'OFFICER_NAME')).toBe(true);
      expect(entities.some((e) => e.name === 'Judge Mary Miles Teachout' && e.category === 'JUDGE_NAME')).toBe(true);
    });
  });

  describe('OnnxRouterEngine: Complexity Classification & Logits', () => {
    it('routes substantive constitutional suppression inquiries to FRONTIER_REASONING with high complexity score', async () => {
      const engine = new OnnxRouterEngine();
      const result = await engine.classify({
        userPrompt: 'Draft motion to suppress exit order under Vt. Const. art. 11 and State v. Sprague',
        corpusExcerpt: 'Affidavit of Trooper Kelly contradicts BWC footage at 23:21:10 regarding exit order justification.',
      });

      expect(result.recommendedTier).toBe('FRONTIER_REASONING');
      expect(result.onnxComplexityScore).toBeGreaterThanOrEqual(0.80);
      expect(result.inferredIntent).toBe('vt_suppression_art11');
      expect(result.onnxLogits.FRONTIER_REASONING).toBeGreaterThan(0.70);
      expect(result.decisionReason).toContain('Vt. Const. art. 11');
    });

    it('routes citation verification and format inquiries to FAST_ECONOMY with low complexity score', async () => {
      const engine = new OnnxRouterEngine();
      const result = await engine.classify({
        userPrompt: 'Format citation according to Bluebook and verify public domain format for 2003 VT 20',
      });

      expect(result.recommendedTier).toBe('FAST_ECONOMY');
      expect(result.onnxComplexityScore).toBeLessThan(0.40);
      expect(result.inferredIntent).toBe('format_citation');
      expect(result.onnxLogits.FAST_ECONOMY).toBeGreaterThan(0.70);
    });

    it('routes citation verification to FAST_ECONOMY even when corpus excerpts contain landmark suppression citations like Sprague or exit order', async () => {
      const engine = new OnnxRouterEngine();
      const result = await engine.classify({
        userPrompt: 'Format citation according to Bluebook and verify public domain format for 2003 VT 20 regarding John Doe',
        corpusExcerpt: 'State v. Sprague, 2003 VT 20, 175 Vt. 123; State v. Bauder, 2007 VT 16. Trooper exit order unjustified.',
      });

      expect(result.recommendedTier).toBe('FAST_ECONOMY');
      expect(result.onnxComplexityScore).toBeLessThan(0.40);
      expect(result.inferredIntent).toBe('format_citation');
      expect(result.onnxLogits.FAST_ECONOMY).toBeGreaterThan(0.70);
    });

    it('routes substantive pleadings to FRONTIER_REASONING deterministically without LOCAL_PRIVATE/air-gapped tiers', async () => {
      const engine = new OnnxRouterEngine();
      const result = await engine.classify({
        userPrompt: 'Draft complex constitutional suppression motion under Vt. Const. art. 11',
      });

      expect(result.recommendedTier).toBe('FRONTIER_REASONING');
      expect(result.onnxLogits.LOCAL_PRIVATE).toBe(0);
      expect(result.onnxLogits.FRONTIER_REASONING).toBeGreaterThanOrEqual(0.80);
    });
  });

  describe('RoutingDebugLogger & Dual Persistence (SQLite + JSONL)', () => {
    it('records structured routing decisions to SQLite and append-only JSONL log', async () => {
      const logger = new RoutingDebugLogger(db);

      const sampleDecision: RoutingDecisionLog = {
        id: 'route-evt-test-001',
        timestamp: new Date().toISOString(),
        matterId: sampleMatter.id,
        turnNumber: 1,
        metrics: {
          rawPromptLength: 120,
          corpusExcerptTokens: 450,
          totalInputTokens: 570,
        },
        classification: {
          inferredIntent: 'vt_suppression_art11',
          onnxComplexityScore: 0.884,
          onnxLogits: {
            LOCAL_PRIVATE: 0.042,
            FAST_ECONOMY: 0.118,
            FRONTIER_REASONING: 0.84,
          },
          decisionReason: 'High substantive constitutional complexity (Vt. Const. art. 11 exit order)',
        },
        selectedTier: 'FRONTIER_REASONING',
        selectedModel: 'claude-opus-5-5',
        costEstimate: {
          selectedModelCostUSD: 0.0085,
          frontierBaselineCostUSD: 0.0085,
          estimatedSavingsUSD: 0.0,
        },
        piiAudit: {
          entitiesDetectedCount: 3,
          categories: { CLIENT_NAME: 1, DOCKET_ID: 1, OFFICER_NAME: 1 },
          tokensMasked: ['[CLIENT_DEFENDANT_1]', '[DOCKET_ID_1]', '[LAW_ENFORCEMENT_WITNESS_1]'],
          rehydrationSuccessful: true,
        },
      };

      await logger.logDecision(sampleDecision);

      // Verify SQLite persistence
      const sqliteLogs = logger.getLogs(sampleMatter.id);
      expect(sqliteLogs.length).toBe(1);
      expect(sqliteLogs[0].id).toBe('route-evt-test-001');
      expect(sqliteLogs[0].selectedTier).toBe('FRONTIER_REASONING');
      expect(sqliteLogs[0].classification.inferredIntent).toBe('vt_suppression_art11');

      // Verify JSONL file persistence
      const jsonlPath = logger.getJsonlPath();
      expect(fs.existsSync(jsonlPath)).toBe(true);
      const jsonlContent = fs.readFileSync(jsonlPath, 'utf8');
      expect(jsonlContent).toContain('route-evt-test-001');
      expect(jsonlContent).toContain('FRONTIER_REASONING');

      // Test export bundle
      const exportJson = await logger.exportLogs();
      const parsedExport = JSON.parse(exportJson);
      expect(parsedExport.totalDecisions).toBe(1);
      expect(parsedExport.decisions[0].id).toBe('route-evt-test-001');

      // Test clearing logs
      logger.clearLogs();
      expect(logger.getLogs().length).toBe(0);
      expect(fs.readFileSync(jsonlPath, 'utf8')).toBe('');
    });
  });

  describe('LocalPrivacyModelRouter & Policy Modes', () => {
    it('applies smart_routing policy by default, calculating cost delta and saving telemetry', async () => {
      const router = new LocalPrivacyModelRouter(db);

      const evaluation = await router.evaluateAndScrub({
        matter: sampleMatter,
        userPrompt: 'Format citation according to Bluebook for 2003 VT 20 regarding Marcus Thorne',
      });

      expect(evaluation.selectedTier).toBe('FAST_ECONOMY');
      expect(evaluation.scrubbedPrompt).not.toContain('Marcus Thorne');
      expect(evaluation.scrubbedPrompt).toContain('[CLIENT_DEFENDANT_1]');
      expect(evaluation.scrubbedPrompt).toContain('2003 VT 20');
      expect(evaluation.decisionLog.costEstimate.estimatedSavingsUSD).toBeGreaterThanOrEqual(0);

      // Verify log was recorded into SQLite
      const logs = db.listRoutingDebugLogs(sampleMatter.id);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs[0].selectedTier).toBe('FAST_ECONOMY');
    });

    it('respects force_frontier policy mode while still performing full PII scrubbing', async () => {
      db.savePrivacyRoutingSettings({ policyMode: 'force_frontier' });
      const router = new LocalPrivacyModelRouter(db);

      const evaluation = await router.evaluateAndScrub({
        matter: sampleMatter,
        userPrompt: 'Format citation for Bluebook regarding client Marcus Thorne',
      });

      expect(evaluation.selectedTier).toBe('FRONTIER_REASONING');
      expect(evaluation.scrubbedPrompt).not.toContain('Marcus Thorne');
      expect(evaluation.scrubbedPrompt).toContain('[CLIENT_DEFENDANT_1]');
    });

    it('migrates legacy local_only_airgapped preference cleanly to smart_routing and strips localSlmEndpoint', async () => {
      db.setKeyValue('privacy_routing_settings', {
        policyMode: 'local_only_airgapped',
        debugModeEnabled: false,
        preDispatchReviewEnabled: true,
        localSlmEndpoint: 'http://127.0.0.1:11434',
      });

      const migrated = db.getPrivacyRoutingSettings();
      expect(migrated.policyMode).toBe('smart_routing');
      expect(migrated.preDispatchReviewEnabled).toBe(true);
      expect('localSlmEndpoint' in migrated).toBe(false);

      const router = new LocalPrivacyModelRouter(db);
      const evaluation = await router.evaluateAndScrub({
        matter: sampleMatter,
        userPrompt: 'Draft complex constitutional motion under Vt. Const. art. 11 for Marcus Thorne',
      });
      expect(evaluation.selectedTier).toBe('FRONTIER_REASONING');
      expect(evaluation.selectedModel).not.toBe('local-legal-engine');
    });
  });

  describe('LegalAgentLoop End-to-End Integration with Privacy Router', () => {
    it('executes a legal turn with PII scrubbing, route tier selection, and re-hydrated assistant output', async () => {
      const loop = new LegalAgentLoop(db);

      const progressEvents: string[] = [];
      const result = await loop.runTurn({
        matterId: sampleMatter.id,
        userPrompt: 'Draft Motion to Suppress Exit Order under Vt. Const. art. 11 for Marcus Thorne based on BWC [STATE-BWC-0014]',
        onProgress: (event) => {
          progressEvents.push(`${event.phase}: ${event.statusText}`);
        },
      });

      // Verify progress events include PII shield status
      const shieldEvent = progressEvents.find((p) => p.includes('Privileged PII Shield'));
      expect(shieldEvent).toBeDefined();

      // Verify returned assistant message has Phase 2 routing metadata
      expect(result.assistantMessage.routeTier).toBe('FRONTIER_REASONING');
      expect(result.assistantMessage.routingLogId).toBeDefined();
      expect(result.assistantMessage.piiAudit).toBeDefined();
      expect(result.assistantMessage.piiAudit?.rehydrationSuccessful).toBe(true);

      // Verify assistant content was fully re-hydrated back to real client name
      expect(result.assistantMessage.content).toContain('Marcus Thorne');
      expect(result.assistantMessage.content).not.toContain('[CLIENT_DEFENDANT_1]');

      // Verify decision log was persisted in SQLite
      const logs = db.listRoutingDebugLogs(sampleMatter.id);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs[0].id).toBe(result.assistantMessage.routingLogId);
      expect(logs[0].piiAudit.rehydrationSuccessful).toBe(true);

      // Verify messages reloaded from database retain routeTier and piiAudit
      const persistedMessages = db.listMessages(sampleMatter.id);
      const persistedAssistant = persistedMessages.find((m) => m.id === result.assistantMessage.id);
      expect(persistedAssistant).toBeDefined();
      expect(persistedAssistant?.routeTier).toBe('FRONTIER_REASONING');
      expect(persistedAssistant?.routingLogId).toBe(result.assistantMessage.routingLogId);
      expect(persistedAssistant?.piiAudit?.entitiesDetectedCount).toBeGreaterThanOrEqual(1);
    });

    it('Issue #6 regression: routes short Complaint drafting prompts to FRONTIER_REASONING (preserving user model) and grounds fallback in uploaded exhibits instead of Apex sample data', async () => {
      // 1. Create a new matter with auto-generated unique case number
      const nextNum1 = db.generateNextMatterNumber('general_litigation');
      const tnMatter: Matter = {
        id: 'matter-tn-circuit-1',
        name: 'Smith v. Cumberland Contractors LLC',
        clientName: 'Evelyn Smith',
        matterNumber: nextNum1,
        practiceArea: 'general_litigation',
        jurisdiction: 'Tennessee Circuit Court, Davidson County',
        citationStyle: 'The Bluebook (21st Ed.)',
        folderPath: `~/Matters/${nextNum1}`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      db.insertMatter(tnMatter);

      // Verify a second matter gets a distinct case number
      const nextNum2 = db.generateNextMatterNumber('general_litigation');
      expect(nextNum2).not.toBe(nextNum1);

      // 2. Upload a demand letter exhibit to the new matter
      db.insertDocument({
        id: 'doc-tn-demand-letter',
        matterId: tnMatter.id,
        title: 'Pre-Suit Demand Letter to Cumberland Contractors LLC',
        fileName: 'Demand_Letter_Cumberland.docx',
        category: 'EXHIBIT',
        batesRange: 'EX-0001',
        pageCount: 2,
        summary: 'Formal pre-suit demand letter regarding $85,000 breach of roof reconstruction contract in Nashville, TN.',
        content:
          '# FORMAL DEMAND NOTICE\n\nOn August 12, 2026, Cumberland Contractors LLC abandoned the commercial roof replacement project at 410 Broadway, Nashville, Tennessee after receiving $85,000 in progress payments.\n\nEvelyn Smith demands full reimbursement of $85,000 plus $22,400 in water damage remediation costs within fourteen (14) days prior to filing a Complaint in Tennessee Circuit Court.',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // 3. Ask the exact Issue #6 prompt with Claude Sonnet 5.5 selected
      const loop = new LegalAgentLoop(db);
      const turnRes = await loop.runTurn({
        matterId: tnMatter.id,
        userPrompt: 'Please draft a Complaint for TN Circuit Court using the attached demand letter.',
        overridePrimaryProvider: 'claude-cli',
        overridePrimaryModel: 'claude-sonnet-5-5',
      });

      // Must route to FRONTIER_REASONING and preserve Claude Sonnet 5.5 (NOT downgrade to Fast Economy)
      expect(turnRes.assistantMessage.routeTier).toBe('FRONTIER_REASONING');
      expect(turnRes.assistantMessage.primaryModel).toBe('claude-sonnet-5-5');
      expect(turnRes.assistantMessage.primaryProvider).toBe('claude-cli');

      // Output and peer-review notes must use the uploaded demand letter and TN Circuit Court matter, NEVER Apex / Abry Partners / MSA 8.2
      expect(turnRes.assistantMessage.content).toContain('Cumberland Contractors LLC');
      expect(turnRes.assistantMessage.content).toContain('EX-0001');
      expect(turnRes.assistantMessage.content).not.toContain('Abry Partners');
      expect(turnRes.assistantMessage.content).not.toContain('MSA § 8.2');
      expect(turnRes.assistantMessage.content).not.toContain('APEX-');

      for (const review of turnRes.assistantMessage.adversarialReviews) {
        const serialized = JSON.stringify(review);
        expect(serialized).not.toContain('Abry Partners');
        expect(serialized).not.toContain('APEX-');
        expect(serialized).toContain('EX-0001');
      }
    });

    it('Custom Vermont criminal matter does not leak State v. Thorne / Trooper Keller sample facts into drafts or critic reviews', async () => {
      const vtCustomNum = db.generateNextMatterNumber('vt_suppression_art11');
      const vtCustomMatter: Matter = {
        id: 'matter-vt-custom-mercier',
        name: 'State of Vermont v. Jordan Mercier',
        clientName: 'Jordan Mercier',
        matterNumber: vtCustomNum,
        practiceArea: 'vt_suppression_art11',
        jurisdiction: 'Vermont Superior Court, Rutland Criminal Division',
        citationStyle: 'Vermont Supreme Court / Bluebook',
        folderPath: `~/Matters/${vtCustomNum}`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      db.insertMatter(vtCustomMatter);

      db.insertDocument({
        id: 'doc-vt-mercier-affidavit',
        matterId: vtCustomMatter.id,
        title: 'Affidavit of Officer S. Morales (Rutland City Police)',
        fileName: 'Affidavit_Morales.docx',
        category: 'PLEADING',
        batesRange: 'EX-0001',
        pageCount: 2,
        summary: 'Stop on Route 7 in Rutland City and warrantless backpack search.',
        content:
          'On November 3, 2026, Officer S. Morales stopped Jordan Mercier on Route 7 in Rutland City for a cracked windshield and searched a zippered canvas backpack on the back seat without consent or a warrant.',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const loop = new LegalAgentLoop(db);
      const res = await loop.runTurn({
        matterId: vtCustomMatter.id,
        userPrompt: 'Please draft a Motion to Suppress the backpack search.',
      });

      expect(res.assistantMessage.content).toContain('Jordan Mercier');
      expect(res.assistantMessage.content).toContain('EX-0001');
      expect(res.assistantMessage.content).not.toContain('Marcus Thorne');
      expect(res.assistantMessage.content).not.toContain('Trooper Keller');
      expect(res.assistantMessage.content).not.toContain('STATE-BWC-0009');

      for (const rev of res.assistantMessage.adversarialReviews) {
        const str = JSON.stringify(rev);
        expect(str).not.toContain('Trooper Keller');
        expect(str).not.toContain('STATE-BWC-0009');
        expect(str).toContain('EX-0001');
      }
    });
  });

  describe('Issue #16: Built-In ONNX PII Engine (Fail-Closed), Anti-Mosaic Tagging, Auto-Roster & Pre-Dispatch Gate', () => {
    it('runs real pinned ONNX PII inference while strictly preserving H:M:S timestamps and multi-jurisdiction legal citations', async () => {
      const classifier = new OnnxPiiClassifier();
      const text =
        'Unlisted witness Sarah Jenkins from Northstar Logistics LLC met at 142 North Main Street, Montpelier on November 3, 2026 ' +
        'regarding a $418,732.19 demand. Body camera timestamp 23:21:10 remained clear. ' +
        'Governing law in Vermont Superior Court cites State v. Sprague, 2003 VT 20, 942 F.3d 110, 512 F. Supp. 3d 400, ' +
        '141 S. Ct. 2019, 42 U.S.C. § 1983, 29 C.F.R. § 1910.1200, Fed. R. Civ. P. 12(b)(6), and Fed. R. Evid. 404(b).';

      const entities = await classifier.extractContextualEntities(text);
      expect(classifier.isReady()).toBe(true);
      expect(entities.some((e) => e.name.toLowerCase().includes('sarah jenkins'))).toBe(true);

      const vault = new PiiScrubberVault();
      vault.registerMatterRoster(sampleMatter, entities);
      const { scrubbedText } = vault.scrub(text);

      // Must redact person, calendar date, street address, and exact dollar figure
      expect(scrubbedText).not.toContain('Sarah Jenkins');
      expect(scrubbedText).not.toContain('November 3, 2026');
      expect(scrubbedText).not.toContain('142 North Main Street');
      expect(scrubbedText).not.toContain('$418,732.19');

      // H:M:S timestamp and multi-jurisdiction authorities MUST remain 100% untouched
      expect(scrubbedText).toContain('23:21:10');
      expect(scrubbedText).toContain('State v. Sprague');
      expect(scrubbedText).toContain('2003 VT 20');
      expect(scrubbedText).toContain('942 F.3d 110');
      expect(scrubbedText).toContain('512 F. Supp. 3d 400');
      expect(scrubbedText).toContain('141 S. Ct. 2019');
      expect(scrubbedText).toContain('42 U.S.C. § 1983');
      expect(scrubbedText).toContain('29 C.F.R. § 1910.1200');
      expect(scrubbedText).toContain('Fed. R. Civ. P. 12(b)(6)');
      expect(scrubbedText).toContain('Fed. R. Evid. 404(b)');
    }, 30000);

    it('fails closed when the pinned ONNX model directory is missing (never silently falls back to regex-only)', async () => {
      const brokenClassifier = new OnnxPiiClassifier('/nonexistent/lexharness/pii-model');
      await expect(
        brokenClassifier.extractContextualEntities('Contact Sarah Jenkins at 802-555-0100')
      ).rejects.toThrow(/Local ONNX PII engine unavailable/i);
    });

    it('blocks leaks across system prompts, exhibit filenames, custom Bates prefixes, and critic tool args while rehydrating cleanly', async () => {
      const matter = db.insertMatter({
        id: 'matter-zero-bleed-test',
        name: 'Evelyn Vance v. Cumberland Contractors LLC',
        clientName: 'Evelyn Vance',
        matterNumber: '26-CV-09112',
        practiceArea: 'general_litigation',
        jurisdiction: 'Vermont Superior Court, Civil Division',
        citationStyle: 'The Bluebook (21st Ed.)',
        folderPath: '/Users/counsel/Matters/26-CV-09112-Evelyn-Vance',
        confidentialEntities: [
          {
            id: 'term-helios',
            name: 'Project Helios',
            category: 'CONFIDENTIAL_TERM',
            mode: 'redact',
            source: 'manual',
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Verify caption auto-populated opposing party Cumberland Contractors LLC
      expect(
        matter.confidentialEntities?.some(
          (e) => e.name === 'Cumberland Contractors LLC' && e.category === 'OPPOSING_PARTY'
        )
      ).toBe(true);

      db.insertDocument({
        id: 'doc-vance-demand',
        matterId: matter.id,
        title: 'Evelyn Vance Demand Letter',
        fileName: 'Evelyn_Vance_Demand_Nov3.docx',
        category: 'EXHIBIT',
        batesRange: 'VANCE-0014',
        pageCount: 3,
        summary: 'Demand regarding Project Helios breach.',
        content:
          'On November 3, 2026 at 14:22:09, Evelyn Vance demanded $418,732.19 from Cumberland Contractors LLC over Project Helios [VANCE-0014].',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      db.saveProviderCredential({
        providerId: 'claude-cli',
        apiKey: 'sk-ant-test-zero-bleed',
      });
      db.saveProviderCredential({
        providerId: 'agy-acp',
        apiKey: 'test-agy-zero-bleed',
      });
      db.saveProviderCredential({
        providerId: 'codex-cli',
        apiKey: 'sk-openai-test-zero-bleed',
      });

      const capturedBodies: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const bodyStr = String(init?.body || '');
        capturedBodies.push(bodyStr);
        const url = String(_input);
        if (url.includes('anthropic')) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'text',
                  text: 'Memorandum regarding [CLIENT_DEFENDANT_1] and [OPPOSING_PARTY_1] citing [BATES_1-0014] for [CONFIDENTIAL_TERM_1] at 14:22:09.',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '{"verdict":"APPROVE","severity":"NONE","objections":[],"dissentingConsiderations":"Clean draft referencing [CLIENT_DEFENDANT_1] and [BATES_1-0014]."}',
                    },
                  ],
                },
              },
            ],
            choices: [
              {
                message: {
                  content:
                    '{"verdict":"APPROVE","severity":"NONE","objections":[],"dissentingConsiderations":"Clean draft referencing [CLIENT_DEFENDANT_1] and [BATES_1-0014]."}',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      try {
        const loop = new LegalAgentLoop(db);
        const res = await loop.runTurn({
          matterId: matter.id,
          userPrompt:
            'Draft a demand memo for Evelyn Vance against Cumberland Contractors LLC over Project Helios citing [VANCE-0014].',
          overridePrimaryProvider: 'claude-cli',
          overridePrimaryModel: 'claude-sonnet-5-5',
          overrideReviewMode: 'multi_llm_default',
        });

        expect(capturedBodies.length).toBeGreaterThanOrEqual(2);
        for (const body of capturedBodies) {
          expect(body).not.toContain('Evelyn');
          expect(body).not.toContain('Vance');
          expect(body).not.toContain('26-CV-09112');
          expect(body).not.toContain('/Users/counsel');
          expect(body).not.toContain('Evelyn_Vance_Demand_Nov3.docx');
          expect(body).not.toContain('VANCE-0014');
          expect(body).not.toContain('Project Helios');
          expect(body).not.toContain('Cumberland Contractors LLC');
          expect(body).not.toContain('November 3, 2026');
          expect(body).not.toContain('$418,732.19');
          expect(body).toContain('14:22:09');
        }

        // Rehydrated draft restores client, opposing party, custom Bates stamp, and term
        expect(res.assistantMessage.content).toContain('Evelyn Vance');
        expect(res.assistantMessage.content).toContain('Cumberland Contractors LLC');
        expect(res.assistantMessage.content).toContain('[VANCE-0014]');
        expect(res.assistantMessage.content).toContain('Project Helios');
        expect(res.assistantMessage.content).toContain('14:22:09');
      } finally {
        globalThis.fetch = originalFetch;
      }
    }, 30000);

    it('auto-populates roster from documents, respects allowlist overrides, persists encrypted vault across turns, and enforces Pre-Dispatch Review Gate', async () => {
      const matter = db.insertMatter({
        id: 'matter-roster-gate-test',
        name: 'Scan & Gate Test Matter',
        clientName: 'Dana Morales',
        matterNumber: '26-CV-07777',
        practiceArea: 'general_litigation',
        jurisdiction: 'Vermont Superior Court',
        citationStyle: 'The Bluebook (21st Ed.)',
        folderPath: '~/Matters/26-CV-07777',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      db.insertDocument({
        id: 'doc-scan-1',
        matterId: matter.id,
        title: 'Witness Interview Notes',
        fileName: 'notes.txt',
        category: 'EXHIBIT',
        batesRange: 'EX-0010',
        pageCount: 1,
        summary: 'Interview summary.',
        content: 'Witness Rachel Holloway reported seeing Dana Morales speak with Officer Brian Miller regarding Meridian Corp.',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const loop = new LegalAgentLoop(db);
      const scannedRoster = await loop.scanMatterDocumentsForConfidentialRoster(matter.id);
      expect(
        scannedRoster.some((e) => e.name.toLowerCase().includes('rachel holloway'))
      ).toBe(true);
      expect(
        scannedRoster.some((e) => e.name.toLowerCase().includes('brian miller'))
      ).toBe(true);

      // Test allowlist toggle ('Keep Visible')
      const updatedRoster = [
        ...scannedRoster,
        {
          id: 'allow-meridian',
          name: 'Meridian Corp',
          category: 'ORGANIZATION' as const,
          mode: 'allow' as const,
          source: 'manual' as const,
        },
      ];
      db.updateMatter({
        matterId: matter.id,
        name: matter.name,
        clientName: matter.clientName,
        matterNumber: matter.matterNumber,
        practiceArea: matter.practiceArea,
        jurisdiction: matter.jurisdiction,
        citationStyle: matter.citationStyle,
        folderPath: matter.folderPath,
        confidentialEntities: updatedRoster,
      });

      // Enable Pre-Dispatch Review Gate and verify zero external calls + zero persisted messages
      db.savePrivacyRoutingSettings({ preDispatchReviewEnabled: true });
      const msgCountBefore = db.listMessages(matter.id).length;

      const preview = await loop.prepareTurnForDispatch({
        matterId: matter.id,
        userPrompt: 'Review statement by Rachel Holloway about Meridian Corp and Codename Viper.',
        extraConfidentialEntities: [
          {
            id: 'extra-viper',
            name: 'Codename Viper',
            category: 'CONFIDENTIAL_TERM',
            mode: 'redact',
            source: 'manual',
          },
        ],
      });

      expect(preview.requiresApproval).toBe(true);
      expect(preview.scrubbedPrompt).not.toContain('Rachel Holloway');
      expect(preview.scrubbedPrompt).not.toContain('Codename Viper');
      expect(preview.scrubbedPrompt).toContain('Meridian Corp'); // Explicitly allowlisted!
      expect(preview.scrubbedSystemPrompt).not.toContain('Dana Morales');
      expect(preview.scrubbedSystemPrompt).not.toContain('26-CV-07777');
      expect(db.listMessages(matter.id).length).toBe(msgCountBefore);

      // Verify encrypted vault persistence keeps consistent placeholder tokens across turns & deletes cleanly on deleteMatter
      const router = loop.getPrivacyRouter();
      const t1 = await router.evaluateAndScrub({
        matter: db.getMatter(matter.id)!,
        userPrompt: 'Check statement of Rachel Holloway and Officer Brian Miller.',
      });
      const t2 = await router.evaluateAndScrub({
        matter: db.getMatter(matter.id)!,
        userPrompt: 'Cross-examine Officer Brian Miller before Rachel Holloway.',
      });
      expect(t1.vault.getPseudonym('Rachel Holloway')).toBe(t2.vault.getPseudonym('Rachel Holloway'));
      expect(t1.vault.getPseudonym('Officer Brian Miller')).toBe(t2.vault.getPseudonym('Officer Brian Miller'));
      expect(db.getMatterPiiVaultCipher(matter.id)).toBeTruthy();

      db.deleteMatter(matter.id);
      expect(db.getMatterPiiVaultCipher(matter.id)).toBeNull();
    }, 30000);

    it('sanitizes localValue PII in JSONL and exportLogs, and purges deleted matter entries from JSONL', async () => {
      const logger = new RoutingDebugLogger(db);
      const otherMatterId = 'matter-keep-me';
      const baseDecision = (id: string, matterId: string, localName: string, ssn: string): RoutingDecisionLog => ({
        id,
        timestamp: new Date().toISOString(),
        matterId,
        turnNumber: 1,
        metrics: { rawPromptLength: 80, corpusExcerptTokens: 20, totalInputTokens: 100 },
        classification: {
          inferredIntent: 'general_litigation_analysis',
          onnxComplexityScore: 0.54,
          onnxLogits: { LOCAL_PRIVATE: 0, FAST_ECONOMY: 0.38, FRONTIER_REASONING: 0.62 },
          decisionReason: 'Standard legal inquiry',
        },
        selectedTier: 'FRONTIER_REASONING',
        selectedModel: 'claude-sonnet-5-5',
        costEstimate: { selectedModelCostUSD: 0.0015, frontierBaselineCostUSD: 0.0015, estimatedSavingsUSD: 0 },
        piiAudit: {
          entitiesDetectedCount: 2,
          categories: { CLIENT_NAME: 1, SSN: 1 },
          tokensMasked: ['[CLIENT_DEFENDANT_1]', '[SSN_REDACTED_1]'],
          rehydrationSuccessful: true,
          redactedEntries: [
            {
              placeholder: '[CLIENT_DEFENDANT_1]',
              localValue: localName,
              category: 'CLIENT_NAME',
              categoryLabel: 'Client / Party Name',
              occurrenceCount: 1,
            },
            {
              placeholder: '[SSN_REDACTED_1]',
              localValue: ssn,
              category: 'SSN',
              categoryLabel: 'Social Security / Tax ID',
              occurrenceCount: 1,
            },
          ],
        },
      });

      const delMatter = db.insertMatter({
        id: 'matter-delete-jsonl',
        name: 'Delete Me v. Acme',
        clientName: 'Marcus Thorne',
        matterNumber: '26-CV-00011',
        practiceArea: 'general_litigation',
        jurisdiction: 'Vermont Superior Court',
        citationStyle: 'Bluebook',
        folderPath: '~/Matters/del',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await logger.logDecision(baseDecision('evt-del-1', delMatter.id, 'Marcus Thorne', '987-65-4321'));
      await logger.logDecision(baseDecision('evt-keep-1', otherMatterId, 'Clara Vance', '111-22-3333'));

      // SQLite keeps localValue for in-app drawer display
      const sqliteLogs = logger.getLogs(delMatter.id);
      expect(sqliteLogs[0].piiAudit.redactedEntries?.[0].localValue).toBe('Marcus Thorne');

      // JSONL and exported bundle MUST NOT contain raw localValue PII
      const jsonlRaw = fs.readFileSync(logger.getJsonlPath(), 'utf8');
      expect(jsonlRaw).not.toContain('Marcus Thorne');
      expect(jsonlRaw).not.toContain('987-65-4321');
      expect(jsonlRaw).not.toContain('Clara Vance');
      expect(jsonlRaw).not.toContain('111-22-3333');
      expect(jsonlRaw).toContain('[HELD_LOCAL_ONLY]');

      const exported = await logger.exportLogs();
      expect(exported).not.toContain('Marcus Thorne');
      expect(exported).not.toContain('987-65-4321');
      expect(exported).not.toContain('Clara Vance');
      expect(exported).toContain('[HELD_LOCAL_ONLY]');

      // deleteMatter purges deleted matter lines from JSONL while keeping other matters
      db.deleteMatter(delMatter.id);
      const afterDeleteJsonl = fs.readFileSync(logger.getJsonlPath(), 'utf8');
      expect(afterDeleteJsonl).not.toContain('evt-del-1');
      expect(afterDeleteJsonl).toContain('evt-keep-1');
    });

    it('strips accents in WordPieceTokenizer and detects/redacts accented names, private orgs, and locations without shielding custom Bates stamps', async () => {
      const tokenizerPath = path.join(
        process.cwd(),
        'resources',
        'models',
        'bert-small-pii-detection-int8',
        'tokenizer.json'
      );
      const tokenizer = new WordPieceTokenizer(tokenizerPath);
      const chunks = tokenizer.encodeChunks('José García and Renée Müller met Élodie Moreau.');
      const contentIds = chunks[0].inputIds.slice(1, -1);
      expect(contentIds).not.toContain(100); // Zero [UNK] tokens

      const sample =
        'Witnesses José García and Renée Müller met Élodie Moreau from Northstar Logistics LLC in Montpelier regarding [THORNE-0014].';
      const shielded = computeShieldedRanges(
        'Ref [CLIENT_DEFENDANT_1], [STATE-BWC-0014], and [THORNE-0014].'
      );
      const shieldedTexts = shielded.map(([s, e]) =>
        'Ref [CLIENT_DEFENDANT_1], [STATE-BWC-0014], and [THORNE-0014].'.slice(s, e)
      );
      expect(shieldedTexts).toContain('[CLIENT_DEFENDANT_1]');
      expect(shieldedTexts).toContain('[STATE-BWC-0014]');
      expect(shieldedTexts).not.toContain('[THORNE-0014]');

      const classifier = new OnnxPiiClassifier();
      const entities = await classifier.extractContextualEntities(sample);
      expect(entities.some((e) => e.name.includes('Northstar Logistics'))).toBe(true);
      expect(entities.some((e) => e.name.includes('Montpelier'))).toBe(true);
      expect(entities.some((e) => e.name.toLowerCase().includes('josé') || e.name.toLowerCase().includes('garcía'))).toBe(true);
      expect(entities.some((e) => e.name.toLowerCase().includes('renée') || e.name.toLowerCase().includes('müller'))).toBe(true);

      const vault = new PiiScrubberVault();
      vault.registerMatterRoster(sampleMatter, entities);
      const { scrubbedText } = vault.scrub(sample);
      expect(scrubbedText).not.toContain('José García');
      expect(scrubbedText).not.toContain('Renée Müller');
      expect(scrubbedText).not.toContain('Northstar Logistics LLC');
      expect(scrubbedText).not.toContain('Montpelier');
      expect(scrubbedText).not.toContain('THORNE-0014');
    }, 30000);

    it('hardens Stage A2 regexes, assertNoLeaks (client surname + 2nd custom Bates), persistent vault allowlisting, and extraConfidentialEntities allow overrides', async () => {
      // 1. Phone regex avoids bare 10+ digit IDs; dollar/date regexes catch $7500 and 10/14/2025 while keeping timestamps & DOB
      const vRegex = new PiiScrubberVault();
      const resRegex = vRegex.scrub(
        'Ref ID 1000000000 and acctnum 123456789012, phone (802) 555-0199 and 802-555-1234, ' +
          'paid $7500 on 10/14/2025, DOB: 05/14/1986, BWC 23:21:10.'
      ).scrubbedText;
      expect(resRegex).toContain('1000000000');
      expect(resRegex).toContain('123456789012');
      expect(resRegex).not.toContain('(802) 555-0199');
      expect(resRegex).not.toContain('802-555-1234');
      expect(resRegex).not.toContain('$7500');
      expect(resRegex).not.toContain('10/14/2025');
      expect(resRegex).toContain('[DOB_REDACTED_1]');
      expect(resRegex).toContain('23:21:10');

      // 2. assertNoLeaks catches bare client surname and 2nd+ custom Bates stamp
      const vLeak = new PiiScrubberVault();
      vLeak.registerMatterRoster(sampleMatter);
      expect(() => vLeak.assertNoLeaks(['Leaked surname Thorne alone here'])).toThrow(/Outbound confidentiality guard/i);

      const vBates = new PiiScrubberVault();
      vBates.scrub('See [THORNE-0014] and [THORNE-0015].');
      expect(() => vBates.assertNoLeaks(['Leaked [THORNE-0015] here'])).toThrow(/Outbound confidentiality guard/i);
      expect(() => vBates.assertNoLeaks(['Leaked [THORNE-0099] here'])).toThrow(/Outbound confidentiality guard/i);

      // 3. Persistent v2 vault + Keep Visible on client name keeps full name verbatim (no duplicate token), and allowlisted custom Bates stays visible
      const vPersist = new PiiScrubberVault();
      vPersist.registerMatterRoster(sampleMatter);
      vPersist.scrub('Marcus Thorne referenced [THORNE-0014].');
      const cipher = vPersist.exportVaultEncrypted();

      const matterWithAllow: Matter = {
        ...sampleMatter,
        confidentialEntities: [
          {
            id: 'allow-client',
            name: 'Marcus Thorne',
            category: 'CLIENT_NAME',
            mode: 'allow',
            source: 'manual',
          },
          {
            id: 'allow-bates',
            name: 'THORNE',
            category: 'CONFIDENTIAL_TERM',
            mode: 'allow',
            source: 'manual',
          },
        ],
      };
      const vReloaded = new PiiScrubberVault();
      vReloaded.importVaultDecrypted(cipher);
      vReloaded.registerMatterRoster(matterWithAllow);
      const reloadedOut = vReloaded.scrub('Marcus Thorne referenced [THORNE-0014] and THORNE-0015.').scrubbedText;
      expect(reloadedOut).toBe('Marcus Thorne referenced [THORNE-0014] and THORNE-0015.');

      // 4. extraConfidentialEntities with mode: 'allow' is honored by LocalPrivacyModelRouter
      const routerMatter = db.insertMatter({
        id: 'matter-extra-allow',
        name: 'Dana Morales v. Helix Corp',
        clientName: 'Dana Morales',
        matterNumber: '26-CV-04444',
        practiceArea: 'general_litigation',
        jurisdiction: 'Vermont Superior Court',
        citationStyle: 'Bluebook',
        folderPath: '~/Matters/26-CV-04444',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const router = new LocalPrivacyModelRouter(db);
      const evalRes = await router.evaluateAndScrub({
        matter: routerMatter,
        userPrompt: 'Review claim against Helix Corp.',
        extraConfidentialEntities: [
          {
            id: 'ad-hoc-allow',
            name: 'Helix Corp',
            category: 'OPPOSING_PARTY',
            mode: 'allow',
            source: 'manual',
          },
        ],
        persistLog: false,
      });
      expect(evalRes.scrubbedPrompt).toContain('Helix Corp');
    }, 30000);

    it('persists deletion of caption opposing party, assigns unique IDs on rename, prevents orphaned user messages on fail-closed error, exposes full Pre-Dispatch previews, and scrubs fallback critic objections', async () => {
      // 1. Caption opposing party deletion persists & rename produces distinct ID
      const m = db.insertMatter({
        id: 'matter-caption-id-test',
        name: 'Alice Rivera v. Northwind LLC',
        clientName: 'Alice Rivera',
        matterNumber: '26-CV-05555',
        practiceArea: 'general_litigation',
        jurisdiction: 'Vermont Superior Court',
        citationStyle: 'Bluebook',
        folderPath: '~/Matters/26-CV-05555',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const northwindEntry = m.confidentialEntities?.find((e) => e.name === 'Northwind LLC');
      expect(northwindEntry).toBeDefined();
      expect(northwindEntry?.id).not.toBe('caption-opposing-1');

      const afterDelete = db.updateMatter({
        matterId: m.id,
        name: m.name,
        clientName: m.clientName,
        matterNumber: m.matterNumber,
        practiceArea: m.practiceArea,
        jurisdiction: m.jurisdiction,
        citationStyle: m.citationStyle,
        folderPath: m.folderPath,
        confidentialEntities: [],
      });
      expect(afterDelete?.confidentialEntities ?? []).toEqual([]);

      const afterRename = db.updateMatter({
        matterId: m.id,
        name: 'Alice Rivera v. Harborline Inc',
        clientName: m.clientName,
        matterNumber: m.matterNumber,
        practiceArea: m.practiceArea,
        jurisdiction: m.jurisdiction,
        citationStyle: m.citationStyle,
        folderPath: m.folderPath,
        confidentialEntities: [northwindEntry!],
      });
      const ids = (afterRename?.confidentialEntities || []).map((e) => e.id);
      expect(ids.length).toBe(2);
      expect(new Set(ids).size).toBe(2);

      // 2. Fail-closed ONNX error leaves zero orphaned user messages
      const brokenLoop = new LegalAgentLoop(db);
      (brokenLoop as unknown as { privacyRouter: LocalPrivacyModelRouter }).privacyRouter =
        new LocalPrivacyModelRouter(db, new OnnxPiiClassifier('/nonexistent/onnx-dir'));
      await expect(
        brokenLoop.runTurn({
          matterId: m.id,
          userPrompt: 'Should fail closed before persisting message.',
        })
      ).rejects.toThrow(/Local ONNX PII engine unavailable/i);
      expect(db.listMessages(m.id).length).toBe(0);

      // 3. prepareTurnForDispatch returns >1200 char corpus + both critic system prompts & scans critic prompts
      db.insertDocument({
        id: 'doc-long-corpus',
        matterId: m.id,
        title: 'Long Discovery Record',
        fileName: 'long_record.txt',
        category: 'EXHIBIT',
        batesRange: 'EX-0100',
        pageCount: 5,
        summary: 'Extended record text.',
        content: `${'A'.repeat(1600)} Witness Tomas Lindqvist appeared late in the transcript.`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const promptSettings = db.getSystemPromptSettings();
      db.saveSystemPromptSettings({
        criticCitationAuditorPrompt: `${promptSettings.criticCitationAuditorPrompt}\nAudit note mentioning Sofia Navarro.`,
      });
      const loop = new LegalAgentLoop(db);
      const preview = await loop.prepareTurnForDispatch({
        matterId: m.id,
        userPrompt: 'Analyze the extended record.',
      });
      expect(preview.scrubbedCorpusPreview.length).toBeGreaterThan(1200);
      expect(preview.scrubbedCorpusTotalChars).toBeGreaterThan(1200);
      expect(preview.scrubbedCitationAuditorSystemPrompt).toBeDefined();
      expect(preview.scrubbedCitationAuditorSystemPrompt).not.toContain('Sofia Navarro');
      expect(preview.scrubbedOpposingCounselSystemPrompt).toBeDefined();

      // 4. Live revision pass scrubs structured critic objections cleanly (critic returns valid JSON REVISE containing raw matter/client info)
      db.saveProviderCredential({ providerId: 'claude-cli', apiKey: 'sk-ant-test-rev' });
      db.saveProviderCredential({ providerId: 'agy-acp', apiKey: 'test-agy-rev' });
      db.saveProviderCredential({ providerId: 'codex-cli', apiKey: 'sk-openai-test-rev' });

      const criticReviseJson = JSON.stringify({
        verdict: 'REVISE',
        severity: 'MEDIUM',
        objections: [
          {
            category: 'RECORD_MISMATCH',
            location: 'Statement of Facts — Alice Rivera v. Northwind LLC',
            critique: 'Draft omits Harborline Inc notice.',
            requiredFix: 'Add exhibit pinpoint for Alice Rivera and Harborline Inc.',
          },
        ],
        dissentingConsiderations: '',
      });
      const capturedRevBodies: string[] = [];
      let anthropicCalls = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const bodyStr = String(init?.body || '');
        if (url.includes('anthropic')) {
          anthropicCalls++;
          if (bodyStr.includes('PRIMARY MODEL CANDIDATE OUTPUT')) {
            return new Response(
              JSON.stringify({
                content: [{ type: 'text', text: criticReviseJson }],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (bodyStr.includes('MANDATORY ADVERSARIAL REVIEW OBJECTIONS TO CURE')) {
            capturedRevBodies.push(bodyStr);
          }
          return new Response(
            JSON.stringify({
              content: [{ type: 'text', text: 'Draft analysis for [CLIENT_DEFENDANT_1] citing [EX-0100].' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: criticReviseJson }] } }],
            choices: [{ message: { content: criticReviseJson } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      try {
        const turn = await loop.runTurn({
          matterId: m.id,
          userPrompt: 'Draft memo for Alice Rivera.',
          overridePrimaryProvider: 'claude-cli',
          overridePrimaryModel: 'claude-sonnet-5-5',
          overrideReviewMode: 'multi_llm_default',
        });
        // 1 primary draft + 1 opposingCounsel critic (claude-cli default) + 1 revision pass
        expect(anthropicCalls).toBe(3);
        expect(capturedRevBodies.length).toBe(1);
        expect(capturedRevBodies[0]).not.toContain('Alice Rivera');
        expect(capturedRevBodies[0]).not.toContain('Northwind LLC');
        expect(capturedRevBodies[0]).not.toContain('Harborline Inc');
        expect(turn.assistantMessage.content).not.toContain('Revision Pass Failed');
      } finally {
        globalThis.fetch = origFetch;
      }
    }, 30000);
  });
});

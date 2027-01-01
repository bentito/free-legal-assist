import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LegalDatabase } from '../db/database';
import { PromptAssembler } from '../agent/PromptAssembler';
import { LegalAgentLoop } from '../agent/LegalAgentLoop';
import { AdversarialCoordinator } from '../agent/AdversarialCoordinator';
import { MultiLLMClient } from '../agent/providers/MultiLLMClient';
import { CliAgentDriverManager } from '../agent/providers/CliAgentDriverManager';
import { MatterFolderWatcher } from '../tools/MatterFolderWatcher';
import { LegalToolExecutor } from '../tools/LegalToolExecutor';
import {
  CitationVerifier,
  extractCitationsFromDraft,
  splitCombinedOpinion,
} from '../tools/CitationVerifier';
import { exportDocxBuffer } from '../tools/DocxParser';
import { TOUR_STEPS } from '../../renderer/components/TutorialOverlay';
import { CustomLegalMcpServer } from '../../shared/types';

describe('LexHarness: Practitioner Profiles, Matter Settings, Legal MCP Toolsets & Multi-LLM Loop', () => {
  let tmpDir: string;
  let db: LegalDatabase;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-test-'));
    db = new LegalDatabase(tmpDir);
    await db.initialize();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults to Vermont Criminal Defense Lawyer profile (1st) and General Legal Practice (2nd), and seeds State of Vermont v. Marcus Thorne', () => {
    const promptSettings = db.getSystemPromptSettings();
    expect(promptSettings.activeProfileId).toBe('vt-criminal-defense');
    expect(promptSettings.profiles.length).toBe(2);
    expect(promptSettings.profiles[0].id).toBe('vt-criminal-defense');
    expect(promptSettings.profiles[0].name).toBe('Vermont Criminal Defense Lawyer');
    expect(promptSettings.profiles[1].id).toBe('general-legal-practice');
    expect(promptSettings.profiles[1].name).toBe('General Legal Practice');

    const vtMatter = db.getMatter('matter-vt-state-v-thorne');
    expect(vtMatter).not.toBeNull();
    expect(vtMatter?.name).toBe('State of Vermont v. Marcus Thorne');
    expect(vtMatter?.matterNumber).toContain('26-CR-04118');
    expect(vtMatter?.jurisdiction).toContain('Vermont Superior Court');

    const docs = db.listDocuments('matter-vt-state-v-thorne');
    expect(docs.length).toBe(5);
  });

  it('allows revisiting and updating Matter settings (name, docket ID, client, jurisdiction, citation style, folder path)', () => {
    const updated = db.updateMatter({
      matterId: 'matter-vt-state-v-thorne',
      name: 'State of Vermont v. Marcus Thorne (Amended Information)',
      clientName: 'Marcus A. Thorne',
      matterNumber: '26-CR-04118-AM',
      practiceArea: 'vt_bail_conditions',
      jurisdiction: 'Vermont Superior Court, Washington Criminal Division',
      citationStyle: 'Vermont Rules / Public Domain (20XX VT XX)',
      folderPath: '~/Matters/26-CR-04118-AM-Thorne',
    });

    expect(updated).not.toBeNull();
    expect(updated?.name).toBe('State of Vermont v. Marcus Thorne (Amended Information)');
    expect(updated?.clientName).toBe('Marcus A. Thorne');
    expect(updated?.matterNumber).toBe('26-CR-04118-AM');
    expect(updated?.practiceArea).toBe('vt_bail_conditions');
    expect(updated?.jurisdiction).toBe('Vermont Superior Court, Washington Criminal Division');
    expect(updated?.folderPath).toBe('~/Matters/26-CR-04118-AM-Thorne');
  });

  it('switches between Vermont Criminal Defense Lawyer and General Legal Practice profiles and persists custom prompt edits', async () => {
    const switched = db.selectPractitionerProfile('general-legal-practice');
    expect(switched.activeProfileId).toBe('general-legal-practice');
    expect(switched.activePracticeAreaId).toBe('general_litigation');

    const switchedBack = db.selectPractitionerProfile('vt-criminal-defense');
    expect(switchedBack.activeProfileId).toBe('vt-criminal-defense');
    expect(switchedBack.activePracticeAreaId).toBe('vt_suppression_art11');

    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const assembled = PromptAssembler.assembleForMatter(switchedBack, matter);
    expect(assembled.profileName).toBe('Vermont Criminal Defense Lawyer');
    expect(assembled.primarySystemPrompt).toContain('Chapter I, Article 11');
    expect(assembled.primarySystemPrompt).toContain('State v. Sprague');
  });

  it('executes local LegalAgentLoop under Vermont Criminal Defense profile with CourtListener MCP toolset and Multi-LLM Adversarial Gate', async () => {
    const loop = new LegalAgentLoop(db);
    const phasesSeen: string[] = [];

    const result = await loop.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      userPrompt:
        'Draft a V.R.Cr.P. 12(b)(3) Motion to Suppress and 12(d) Motion to Dismiss challenging Trooper Keller’s exit order and locked console search.',
      onProgress: (evt) => {
        phasesSeen.push(evt.phase);
      },
    });

    expect(phasesSeen).toContain('assembling_prompt');
    expect(phasesSeen).toContain('executing_tools');
    expect(phasesSeen).toContain('drafting_primary');
    expect(phasesSeen).toContain('adversarial_review');
    expect(phasesSeen).toContain('revising_after_critique');
    expect(phasesSeen).toContain('completed');

    expect(result.assistantMessage.toolCalls.length).toBeGreaterThanOrEqual(2);
    const searchToolCall = result.assistantMessage.toolCalls.find(
      (tc) => tc.toolName === 'search_matter_corpus'
    );
    expect(searchToolCall).toBeDefined();
    expect(searchToolCall?.status).toBe('completed');

    expect(result.assistantMessage.adversarialReviews.length).toBe(2);
    expect(result.assistantMessage.revisionRoundsCompleted).toBe(1);
    expect(result.assistantMessage.content).toContain('State v. Sprague');
    expect(result.assistantMessage.content).toContain('V.R.Cr.P. 12(d)');

    // Verify turn with explicit Assistant & Model selection
    const customAgentTurn = await loop.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      userPrompt: 'Analyze state constitutional search doctrine under Chapter I, Article 11.',
      overridePrimaryProvider: 'legal-simulator',
      overridePrimaryModel: 'lexharness-local-v1',
    });
    expect(customAgentTurn.assistantMessage.primaryProvider).toBe('legal-simulator');
    expect(customAgentTurn.assistantMessage.primaryModel).toBe('lexharness-local-v1');
  });

  it('deletes a Matter and cascades deletion of messages, documents, versions, and chronology facts', () => {
    const initialMatters = db.listMatters();
    expect(initialMatters.length).toBe(2);

    const { remainingMatters, nextActiveMatterId } = db.deleteMatter(
      'matter-apex-meridian'
    );
    expect(remainingMatters.length).toBe(1);
    expect(nextActiveMatterId).toBe('matter-vt-state-v-thorne');
    expect(db.listDocuments('matter-apex-meridian').length).toBe(0);
    expect(db.listMessages('matter-apex-meridian').length).toBe(0);
    expect(db.listChronologyFacts('matter-apex-meridian').length).toBe(0);
  });

  it('allows deleting the last remaining matter and does not bounce back or re-seed on relaunch', async () => {
    expect(db.listMatters().length).toBe(2);
    db.deleteMatter('matter-apex-meridian');
    expect(db.listMatters().length).toBe(1);

    const { remainingMatters, nextActiveMatterId } = db.deleteMatter(
      'matter-vt-state-v-thorne'
    );
    expect(remainingMatters.length).toBe(0);
    expect(nextActiveMatterId).toBe('');
    expect(db.listMatters().length).toBe(0);

    // Simulate quitting and relaunching the app with the existing database file on disk
    const reopenedDb = new LegalDatabase(tmpDir);
    await reopenedDb.initialize();
    expect(reopenedDb.listMatters().length).toBe(0);
    expect(reopenedDb.getLastActiveMatterId()).toBe('');
  });

  it('exposes T3-style CLI Agent Harnesses (agy-acp, codex-cli, claude-cli) and persists binary path, reasoning effort, and runtime mode overrides', () => {
    const providers = db.listProviderConfigs();
    const providerIds = providers.map((p) => p.id);
    expect(providerIds).toContain('agy-acp');
    expect(providerIds).toContain('codex-cli');
    expect(providerIds).toContain('claude-cli');

    const updatedProviders = db.saveProviderCredential({
      providerId: 'codex-cli',
      binaryPath: '/opt/homebrew/bin/codex',
      reasoningEffort: 'xhigh',
      runtimeMode: 'read-only',
    });

    const codexCfg = updatedProviders.find((p) => p.id === 'codex-cli');
    expect(codexCfg?.binaryPath).toBe('/opt/homebrew/bin/codex');
    expect(codexCfg?.reasoningEffort).toBe('xhigh');
    expect(codexCfg?.runtimeMode).toBe('read-only');

    // Add a multi-instance provider (e.g. Antigravity personal) and verify T3 Code runtime config + configProblem flagging
    const { providers: afterAdd } = db.addProviderInstance({
      driverKind: 'antigravity-acp',
      name: 'Antigravity (personal)',
      authMethod: 'oauth-business',
      gcpLocation: 'us-central1',
    });
    const agyPersonal = afterAdd.find((p) => p.name === 'Antigravity (personal)');
    expect(agyPersonal).toBeDefined();
    expect(agyPersonal?.isDefaultInstance).toBe(false);
    expect(
      agyPersonal?.runtimeStatus?.configProblems.some((msg) =>
        msg.includes('GCP project is required')
      )
    ).toBe(true);

    // Fix the missing GCP project and verify the problem clears
    const afterFix = db.saveProviderCredential({
      providerId: agyPersonal!.id,
      gcpProject: 'vermont-defense-ai',
    });
    const fixedAgy = afterFix.find((p) => p.id === agyPersonal!.id);
    expect(
      fixedAgy?.runtimeStatus?.configProblems.some((msg) =>
        msg.includes('GCP project is required')
      )
    ).toBe(false);

    // Delete the custom instance
    const afterDelete = db.deleteOrResetProviderInstance(agyPersonal!.id);
    expect(afterDelete.some((p) => p.id === agyPersonal!.id)).toBe(false);
  });

  it('manages prompt governance, local matter corpus tools, and leaves MCP tooling native to agents', async () => {
    const promptSettings = db.getSystemPromptSettings();
    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const assembled = PromptAssembler.assembleForMatter(promptSettings, matter);

    // Verifies Layer 1 core mandate, Layer 2 task persona, and Layer 3 forum rules are assembled
    expect(assembled.primarySystemPrompt).toContain('ETHICAL GUARDRAILS');
    expect(assembled.primarySystemPrompt).toContain('State v. Sprague');
    expect(assembled.primarySystemPrompt).toContain('13 V.S.A.');

    // Verifies local matter documents and chronology facts are indexable
    const docs = db.listDocuments(matter.id);
    expect(docs.length).toBeGreaterThan(0);
    const facts = db.listChronologyFacts(matter.id);
    expect(facts.length).toBeGreaterThan(0);
  });

  it('builds T3-style Connect your agents onboarding state and creates isolated Codex shadow-home accounts', () => {
    const savedInitial = db.getAgentOnboardingSavedState();
    expect(savedInitial.completedAt).toBeNull();

    // Add a secondary ChatGPT account ("Work")
    const instanceId = 'codex_work_test';
    const sharedHome = path.join(tmpDir, 'mock-codex-home');
    fs.mkdirSync(sharedHome, { recursive: true });
    fs.writeFileSync(path.join(sharedHome, 'config.toml'), '# shared config\n');

    const shadowHome = path.join(tmpDir, 'providers', 'codex', instanceId, 'shadow');
    CliAgentDriverManager.ensureCodexShadowHomeLayout(sharedHome, shadowHome);
    expect(fs.existsSync(shadowHome)).toBe(true);
    expect(fs.existsSync(path.join(shadowHome, 'config.toml'))).toBe(true);

    db.addCodexAccountInstance({
      instanceId,
      displayName: 'ChatGPT - Work',
      shadowHomePath: shadowHome,
      setupMode: 'managed',
    });

    const saved = db.getAgentOnboardingSavedState();
    const onboardingState = CliAgentDriverManager.buildAgentOnboardingState({
      ...saved,
      cliOverrides: db.getCliOverrides(),
    });
    expect(onboardingState.machineLabel.length).toBeGreaterThan(0);
    expect(
      onboardingState.agentInstances.some((i) => i.instanceId === 'codex-cli')
    ).toBe(true);
    expect(
      onboardingState.agentInstances.some((i) => i.displayName === 'ChatGPT - Work')
    ).toBe(true);
    expect(
      onboardingState.agentInstances.some((i) => i.instanceId === 'claude-cli')
    ).toBe(true);

    db.completeAgentOnboarding();
    expect(db.getAgentOnboardingSavedState().completedAt).not.toBeNull();
  });

  it('assures CourtListener MCP baseline availability and auto-installs on default agent if missing', () => {
    const tempHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'lexharness-cl-assurance-')
    );

    try {
      // 1. Initial probe in empty directory should be not configured
      const initialProbe = CliAgentDriverManager.probeCourtListenerMcp({
        homeDir: tempHome,
      });
      expect(initialProbe.hasInstalledAgent).toBe(false);
      expect(initialProbe.status).toBe('not_configured');
      expect(initialProbe.signupUrl).toContain('courtlistener.com');

      // 2. ensureCourtListenerAssurance installs CourtListener MCP on default agent (Codex)
      const assuredState = CliAgentDriverManager.ensureCourtListenerAssurance({
        homeDir: tempHome,
      });
      expect(assuredState.hasInstalledAgent).toBe(true);
      expect(assuredState.configuredAgentDriver).toBe('codex');
      expect(assuredState.status).toBe('needs_token');

      // Verify Codex config.toml was created with the courtlistener block
      const codexConfigPath = path.join(tempHome, '.codex', 'config.toml');
      expect(fs.existsSync(codexConfigPath)).toBe(true);
      const codexContent = fs.readFileSync(codexConfigPath, 'utf8');
      expect(codexContent).toContain('[mcp_servers.courtlistener]');
      expect(codexContent).toContain('courtlistener-mcp');

      // 3. Save token in database and sync to agent config
      const testToken = 'cl_secret_live_api_token_test_12345';
      db.saveCourtListenerToken(testToken);
      expect(db.getCourtListenerToken()).toBe(testToken);

      CliAgentDriverManager.installCourtListenerMcpOnAgent({
        driver: 'codex',
        token: testToken,
        homeDir: tempHome,
      });

      const updatedProbe = CliAgentDriverManager.probeCourtListenerMcp({
        homeDir: tempHome,
        token: testToken,
      });
      expect(updatedProbe.hasInstalledAgent).toBe(true);
      expect(updatedProbe.hasAuthToken).toBe(true);
      expect(updatedProbe.status).toBe('ready');
      expect(updatedProbe.maskedAuthToken).toBe('cl_s••••••••2345');

      const updatedCodexContent = fs.readFileSync(codexConfigPath, 'utf8');
      expect(updatedCodexContent).toContain('COURTLISTENER_API_TOKEN');

      // 4. Test installation on Claude Agent (~/.claude.json)
      CliAgentDriverManager.installCourtListenerMcpOnAgent({
        driver: 'claudeAgent',
        token: testToken,
        homeDir: tempHome,
      });
      const claudeJsonPath = path.join(tempHome, '.claude.json');
      expect(fs.existsSync(claudeJsonPath)).toBe(true);
      const claudeData = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      expect(claudeData.mcpServers?.courtlistener?.command).toBe('npx');
      expect(claudeData.mcpServers?.courtlistener?.args).toEqual([
        '-y',
        'courtlistener-mcp',
      ]);
      expect(
        claudeData.mcpServers?.courtlistener?.env?.COURTLISTENER_API_TOKEN
      ).toBe(testToken);

      // Verify installedDrivers lists both codex and claudeAgent
      const multiProbe = CliAgentDriverManager.probeCourtListenerMcp({
        homeDir: tempHome,
        token: testToken,
      });
      expect(multiProbe.installedDrivers).toContain('codex');
      expect(multiProbe.installedDrivers).toContain('claudeAgent');
      expect(multiProbe.configuredAgentDisplayName).toBeTruthy();
    } finally {
      try {
        fs.rmSync(tempHome, { recursive: true, force: true });
      } catch {
        // Cleanup
      }
    }
  });

  it('manages custom legal MCP servers and injects configs across agent runtimes', () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-custom-mcp-'));
    try {
      // 1. Database persistence
      const customServer: CustomLegalMcpServer = {
        id: 'sec-edgar',
        name: 'SEC EDGAR Filings',
        description: 'SEC EDGAR corporate filings search via MCP',
        command: 'npx',
        args: ['-y', 'sec-edgar-mcp'],
        env: { SEC_USER_AGENT: 'LawFirm legal@firm.com' },
        targetDriver: 'all',
        enabled: true,
        createdAt: new Date().toISOString(),
      };

      const initialList = db.listCustomMcpServers();
      expect(Array.isArray(initialList)).toBe(true);

      const savedList = db.saveCustomMcpServer(customServer);
      expect(savedList.some((s) => s.id === 'sec-edgar')).toBe(true);
      expect(db.listCustomMcpServers().some((s) => s.id === 'sec-edgar')).toBe(true);

      // 2. Install on Codex and Claude agent configs
      CliAgentDriverManager.installCustomMcpServerOnAgent({
        server: customServer,
        homeDir: tempHome,
      });

      // Codex config check
      const codexPath = path.join(tempHome, '.codex', 'config.toml');
      expect(fs.existsSync(codexPath)).toBe(true);
      const codexText = fs.readFileSync(codexPath, 'utf8');
      expect(codexText).toContain('[mcp_servers.sec-edgar]');
      expect(codexText).toContain('sec-edgar-mcp');

      // Claude config check
      const claudePath = path.join(tempHome, '.claude.json');
      expect(fs.existsSync(claudePath)).toBe(true);
      const claudeJson = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
      expect(claudeJson.mcpServers?.['sec-edgar']?.command).toBe('npx');
      expect(claudeJson.mcpServers?.['sec-edgar']?.env?.SEC_USER_AGENT).toBe('LawFirm legal@firm.com');

      // 3. Remove custom MCP server from agent configs
      CliAgentDriverManager.removeCustomMcpServerFromAgent({
        serverId: 'sec-edgar',
        homeDir: tempHome,
      });

      const updatedCodex = fs.readFileSync(codexPath, 'utf8');
      expect(updatedCodex).not.toContain('[mcp_servers.sec-edgar]');

      const updatedClaude = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
      expect(updatedClaude.mcpServers?.['sec-edgar']).toBeUndefined();

      // 4. Delete from database
      const afterDelete = db.deleteCustomMcpServer('sec-edgar');
      expect(afterDelete.some((s) => s.id === 'sec-edgar')).toBe(false);
      expect(db.listCustomMcpServers().some((s) => s.id === 'sec-edgar')).toBe(false);
    } finally {
      try {
        fs.rmSync(tempHome, { recursive: true, force: true });
      } catch {
        // Cleanup
      }
    }
  });

  it('auto-selects installed ready agent harnesses (codex-cli / agy-acp) and prevents selecting uninstalled Claude', () => {
    // 1. Verify probeProviderStatusSync detects when Claude CLI is not found on PATH
    const claudeStatus = CliAgentDriverManager.probeProviderStatusSync('claude-cli');
    if (!fs.existsSync('/usr/local/bin/claude') && !fs.existsSync('/opt/homebrew/bin/claude')) {
      expect(claudeStatus.installed).toBe(false);
      expect(claudeStatus.authLabel).toBe('CLI Not Installed');
    }

    // 2. Verify database auto-heals away from uninstalled Claude / unauthenticated providers
    const resolved = db.resolveBestAvailableProvider('claude-cli');
    // If Claude is not installed, it must auto-resolve to an installed provider
    if (!claudeStatus.installed) {
      expect(resolved.providerId).not.toBe('claude-cli');
      expect(['codex-cli', 'agy-acp']).toContain(resolved.providerId);
    }

    // 3. Verify getAdversarialConfig auto-heals if configured with an uninstalled provider
    db.saveAdversarialConfig({
      primaryProvider: 'claude-cli',
      primaryModel: 'claude-sonnet-5-5',
    });
    const healedConfig = db.getAdversarialConfig();
    if (!claudeStatus.installed) {
      expect(healedConfig.primaryProvider).not.toBe('claude-cli');
      expect(healedConfig.primaryProvider).not.toBe('anthropic');
      expect(['codex-cli', 'agy-acp']).toContain(healedConfig.primaryProvider);
    }

    // 4. Verify probeCourtListenerMcp does not pick Claude as active hosting driver when Claude is uninstalled
    const realProbe = CliAgentDriverManager.probeCourtListenerMcp({});
    if (!claudeStatus.installed) {
      expect(realProbe.configuredAgentDriver).not.toBe('claudeAgent');
    }

    // 5. Verify parseClaudeAuthInfo does NOT falsely report Ready/authenticated just because ~/.claude and ~/.claude.json exist
    const unauthClaudeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'lexharness-claude-unauth-')
    );
    try {
      const unauthJsonPath = path.join(unauthClaudeDir, '.claude.json');
      fs.writeFileSync(
        unauthJsonPath,
        JSON.stringify({
          numStartups: 3,
          machineID: 'test-machine',
          mcpServers: { courtlistener: { command: 'npx', args: ['-y', 'courtlistener-mcp'] } },
        }),
        'utf8'
      );

      const unauthParse = CliAgentDriverManager.parseClaudeAuthInfo({
        effectiveHome: unauthClaudeDir,
        claudeJsonPath: unauthJsonPath,
        hasApiKey: false,
      });
      expect(unauthParse.authenticated).toBe(false);

      // With API key configured, it reports authenticated
      const apiKeyParse = CliAgentDriverManager.parseClaudeAuthInfo({
        effectiveHome: unauthClaudeDir,
        claudeJsonPath: unauthJsonPath,
        hasApiKey: true,
      });
      expect(apiKeyParse.authenticated).toBe(true);
      expect(apiKeyParse.authLabel).toBe('Anthropic API Key');

      // With oauthAccount in .claude.json, it reports authenticated with email
      fs.writeFileSync(
        unauthJsonPath,
        JSON.stringify({
          oauthAccount: {
            accountUuid: 'uuid-123',
            emailAddress: 'counsel@firm.org',
          },
        }),
        'utf8'
      );
      const oauthParse = CliAgentDriverManager.parseClaudeAuthInfo({
        effectiveHome: unauthClaudeDir,
        claudeJsonPath: unauthJsonPath,
        hasApiKey: false,
      });
      expect(oauthParse.authenticated).toBe(true);
      expect(oauthParse.email).toBe('counsel@firm.org');
    } finally {
      fs.rmSync(unauthClaudeDir, { recursive: true, force: true });
    }

    // 6. Verify OAuth URL extraction across ANSI/OSC-8 terminal sequences and awaiting-code detection
    const fullOAuthUrl =
      'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference+user%3Asessions%3Aclaude_code+user%3Amcp_servers+user%3Afile_upload+user%3Aplugins+user%3Aprivacy_consents%3Awrite&code_challenge=AefrJP6vJVf6SwYZtJ075nS_l46tZIstgF1n9lNxITc&code_challenge_method=S256&state=TOIESEU3f6PAZiH3vrRcGsBmDJ--SswvHFdjE5OYYOE';
    const rawOscOutput = `Opening browser to sign in…\r\nIf the browser didn't open, visit: \x1b]8;;${fullOAuthUrl}\x07${fullOAuthUrl}\x1b]8;;\x07\r\nPaste code here if prompted > `;
    expect(CliAgentDriverManager.extractDetectedAuthUrl(rawOscOutput)).toBe(
      fullOAuthUrl
    );
    expect(CliAgentDriverManager.isAwaitingTerminalInput(rawOscOutput)).toBe(
      true
    );

    // 7. Verify environment variable references ($ANTHROPIC_API_KEY, ${ANTHROPIC_API_KEY}, $ANTHROPI_API_KEY) resolve in clear-text Environment Variables & API keys
    const prevAnthropicEnv = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-from-shell-env-999';
    try {
      expect(
        CliAgentDriverManager.resolveEnvReference('$ANTHROPIC_API_KEY')
      ).toBe('sk-ant-test-from-shell-env-999');
      expect(
        CliAgentDriverManager.resolveEnvReference('${ANTHROPIC_API_KEY}')
      ).toBe('sk-ant-test-from-shell-env-999');
      expect(
        CliAgentDriverManager.resolveEnvReference(
          '$ANTHROPI_API_KEY',
          'ANTHROPIC_API_KEY'
        )
      ).toBe('sk-ant-test-from-shell-env-999');

      db.saveProviderCredential({
        providerId: 'claude-cli',
        apiKey: '',
        environmentVars: [
          {
            name: 'ANTHROPIC_API_KEY',
            value: '$ANTHROPI_API_KEY',
            sensitive: false,
          },
        ],
      });
      expect(db.hasStoredApiKey('claude-cli')).toBe(true);
      expect(db.getDecryptedApiKey('claude-cli')).toBe(
        'sk-ant-test-from-shell-env-999'
      );
    } finally {
      if (prevAnthropicEnv === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = prevAnthropicEnv;
      }
    }
  });

  it('migrates legacy SQLite databases with messages.thread_id NOT NULL without errors', async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-legacy-test-'));
    try {
      // 1. Synthesize a legacy database with thread_id TEXT NOT NULL
      const SQL = await initSqlJs();
      const rawDb = new SQL.Database();
      rawDb.run(`
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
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
        INSERT INTO messages VALUES (
          'legacy-msg-1',
          'thread-123',
          'user',
          'Legacy prompt',
          NULL,
          'codex-cli',
          'gpt-5',
          'multi_llm_default',
          NULL,
          '[]',
          '[]',
          0,
          '2026-11-01T00:00:00.000Z'
        );
      `);
      const buffer = Buffer.from(rawDb.export());
      fs.writeFileSync(path.join(legacyDir, 'lexharness.sqlite'), buffer);

      // 2. Initialize LegalDatabase on this directory — migration must succeed
      const migratedDb = new LegalDatabase(legacyDir);
      await migratedDb.initialize();

      // 3. Test insertMessage without thread_id (simulating legal:run-turn)
      const newMsg = migratedDb.insertMessage({
        id: 'new-msg-2',
        matterId: 'matter-vt-state-v-thorne',
        role: 'assistant',
        content: 'Review complete',
        createdAt: new Date().toISOString(),
      });
      expect(newMsg.id).toBe('new-msg-2');

      // 4. Verify listMessages returns both messages plus 2 seeded initial messages
      const msgs = migratedDb.listMessages('matter-vt-state-v-thorne');
      expect(msgs.length).toBe(4);
      expect(msgs.some((m) => m.id === 'legacy-msg-1')).toBe(true);
      expect(msgs.some((m) => m.id === 'new-msg-2')).toBe(true);
    } finally {
      try {
        fs.rmSync(legacyDir, { recursive: true, force: true });
      } catch {
        // Cleanup
      }
    }
  });

  it('loads, inspects, and closes the John Doe tutorial sample casework', async () => {
    // 1. Load sample case into fresh test db
    const sampleMatter = db.loadTutorialSampleCase();
    expect(sampleMatter.id).toBe('matter-1794160132556');
    expect(sampleMatter.name).toBe('John Doe v State of Vermont');

    // 2. Verify documents are loaded (Work product + Discovery exhibits)
    const docs = db.listDocuments('matter-1794160132556');
    expect(docs.length).toBeGreaterThanOrEqual(5);
    const wpDoc = docs.find((d) => d.category === 'WORK_PRODUCT');
    expect(wpDoc).toBeDefined();
    expect(wpDoc?.title).toContain('John Doe v State of Vermont');

    // 3. Verify document versions
    const versions = db.listDocumentVersions('matter-1794160132556');
    expect(versions.length).toBeGreaterThanOrEqual(2);
    const curedVer = versions.find((v) => v.versionNumber === 2);
    expect(curedVer?.rationaleSummary).toContain('Cured 2 critical objections');

    // 4. Verify thread messages, Case Issues, and adversarial reviews
    const msgs = db.listMessages('matter-1794160132556');
    expect(msgs.length).toBe(2);
    const assistantMsg = msgs.find((m) => m.role === 'assistant');
    expect(assistantMsg?.adversarialReviews.length).toBe(2);
    expect(assistantMsg?.toolCalls.length).toBeGreaterThanOrEqual(4);

    const sampleIssues = db.listIssues('matter-1794160132556');
    expect(sampleIssues.length).toBeGreaterThanOrEqual(1);
    expect(sampleIssues[0].title).toBe('Trooper Keller BWC Impeachment Matrix');
    expect(db.getActiveIssueId('matter-1794160132556')).toBeNull();

    // 5. Test running a live turn inside the John Doe tutorial sample casework
    const loop = new LegalAgentLoop(db);
    const tutorialTurn = await loop.runTurn({
      matterId: 'matter-1794160132556',
      userPrompt:
        'Draft the Article 11 exit order suppression argument for John Doe.',
    });
    expect(tutorialTurn.assistantMessage.content).toContain('State v. Sprague');
    expect(tutorialTurn.assistantMessage.content).toContain('STATE-BWC-0009');
    expect(tutorialTurn.assistantMessage.adversarialReviews.length).toBe(2);

    // 6. Test closeTutorialSampleCase with fallback
    const closeRes = db.closeTutorialSampleCase(
      'matter-1794160132556',
      'matter-vt-state-v-thorne',
      false
    );
    expect(closeRes.activeMatterId).toBe('matter-vt-state-v-thorne');

    // 6. Test closeTutorialSampleCase with removeSample
    const removeRes = db.closeTutorialSampleCase(
      'matter-1794160132556',
      'matter-vt-state-v-thorne',
      true
    );
    expect(removeRes.activeMatterId).toBe('matter-vt-state-v-thorne');
    expect(db.listMatters().some((m) => m.id === 'matter-1794160132556')).toBe(false);
  });

  it('allows direct inline editing of assistant messages and document versions', async () => {
    // 1. Edit an existing message
    const updatedMsg = db.updateMessageContent(
      'msg-vt-assistant-1',
      'Custom attorney-edited text for Motion to Suppress Marcus Thorne.'
    );
    expect(updatedMsg).not.toBeNull();
    expect(updatedMsg?.content).toBe(
      'Custom attorney-edited text for Motion to Suppress Marcus Thorne.'
    );
    expect(updatedMsg?.isEditedByAttorney).toBe(true);

    const msgs = db.listMessages('matter-vt-state-v-thorne');
    const reloadedMsg = msgs.find((m) => m.id === 'msg-vt-assistant-1');
    expect(reloadedMsg?.content).toBe(
      'Custom attorney-edited text for Motion to Suppress Marcus Thorne.'
    );
    expect(reloadedMsg?.isEditedByAttorney).toBe(true);

    // 2. Edit a document version and check document content synchronization
    const versions = db.listDocumentVersions('matter-vt-state-v-thorne');
    expect(versions.length).toBeGreaterThan(0);
    const targetVersion = versions[0];
    const updatedVersion = db.updateDocumentVersionContent(
      targetVersion.id,
      'Directly modified motion clause by counsel.'
    );
    expect(updatedVersion).not.toBeNull();
    expect(updatedVersion?.content).toBe(
      'Directly modified motion clause by counsel.'
    );

    const docs = db.listDocuments('matter-vt-state-v-thorne');
    const matchedDoc = docs.find((d) => d.id === targetVersion.documentId);
    expect(matchedDoc?.content).toBe(
      'Directly modified motion clause by counsel.'
    );
  });

  it('detects informational casework inquiries like "What motion are we working on?" for advisory feedback', () => {
    expect(
      MultiLLMClient.isInformationalInquiry('What motion are we working on?')
    ).toBe(true);
    expect(
      MultiLLMClient.isInformationalInquiry('what case are we in?')
    ).toBe(true);
    expect(
      MultiLLMClient.isInformationalInquiry('give me an update on progress and feedback')
    ).toBe(true);
    expect(
      MultiLLMClient.isInformationalInquiry('Draft a complete Motion to Suppress under Article 11')
    ).toBe(false);
  });

  it('auto-syncs and watches a Matter folderPath for newly dropped discovery files (§11.2)', async () => {
    const matterFolder = path.join(tmpDir, 'matter-discovery-folder');
    fs.mkdirSync(matterFolder, { recursive: true });

    // Point active matter to the local folder
    db.updateMatter({
      matterId: 'matter-vt-state-v-thorne',
      name: 'State of Vermont v. Marcus Thorne',
      clientName: 'Marcus Thorne (Defendant)',
      matterNumber: '26-CR-04118 (Chittenden Unit)',
      practiceArea: 'vt_suppression_art11',
      jurisdiction: 'Vermont Superior Court, Criminal Division',
      citationStyle: 'Vermont Supreme Court Public Domain / Bluebook',
      folderPath: matterFolder,
    });

    // Drop two new files into the linked folder
    fs.writeFileSync(
      path.join(matterFolder, '06_Supplemental_Dispatch_Log.txt'),
      '# SUPPLEMENTAL CAD DISPATCH LOG\n\n02:11:04 - Unit 44 initiated stop on I-89 Southbound.',
      'utf8'
    );
    fs.writeFileSync(
      path.join(matterFolder, '07_Trooper_Shift_Schedule.csv'),
      'Officer,Unit,ShiftStart,ShiftEnd\nTrooper Keller,44,22:00,06:00',
      'utf8'
    );
    // Also place a temporary Office lock file that must be ignored
    fs.writeFileSync(
      path.join(matterFolder, '~$06_Supplemental_Dispatch_Log.docx'),
      'lockfile',
      'utf8'
    );

    const watcher = new MatterFolderWatcher(db, { debounceMs: 50 });
    try {
      const firstSync = watcher.syncMatterFolder('matter-vt-state-v-thorne');
      expect(firstSync.folderExists).toBe(true);
      expect(firstSync.syncedCount).toBe(2);
      expect(firstSync.newDocuments.map((d) => d.fileName)).toEqual([
        '06_Supplemental_Dispatch_Log.txt',
        '07_Trooper_Shift_Schedule.csv',
      ]);

      // Re-running sync without new files should not duplicate
      const secondSync = watcher.syncMatterFolder('matter-vt-state-v-thorne');
      expect(secondSync.syncedCount).toBe(0);

      // Verify live fs.watch auto-sync when a supplemental deposition file is saved to disk
      const autoSyncPromise = new Promise<number>((resolve) => {
        watcher.watchMatter('matter-vt-state-v-thorne', (res) => {
          resolve(res.syncedCount);
        });
      });

      fs.writeFileSync(
        path.join(matterFolder, '08_Supplemental_Deposition_Transcript.txt'),
        'Q. Did you activate your cruiser dashcam prior to the exit order?\nA. Yes.',
        'utf8'
      );

      const syncedFromWatch = await Promise.race([
        autoSyncPromise,
        new Promise<number>((resolve) =>
          setTimeout(() => {
            const manual = watcher.syncMatterFolder('matter-vt-state-v-thorne');
            resolve(manual.syncedCount);
          }, 400)
        ),
      ]);
      expect(syncedFromWatch).toBe(1);

      const allDocs = db.listDocuments('matter-vt-state-v-thorne');
      const depDoc = allDocs.find(
        (d) => d.fileName === '08_Supplemental_Deposition_Transcript.txt'
      );
      expect(depDoc).toBeDefined();
      expect(depDoc?.category).toBe('DEPOSITION');
    } finally {
      watcher.stopWatching();
    }
  });

  it('supports isolated Case Issues, Focused Counsel Inquiries, and Master Brief Synthesis (§10.1–§10.3)', async () => {
    const loop = new LegalAgentLoop(db);

    // 1. Create two Case Issues within the same Matter
    const issueA = db.insertIssue({
      id: 'issue-exit-order',
      matterId: 'matter-vt-state-v-thorne',
      title: 'Art. 11 Exit Order Suppression',
      practiceArea: 'vt_suppression_art11',
      specialistRole: 'Suppression & Constitutional Counsel',
      description: 'Challenge unlawful exit order under State v. Sprague.',
      status: 'open',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const issueB = db.insertIssue({
      id: 'issue-bwc-impeachment',
      matterId: 'matter-vt-state-v-thorne',
      title: 'Trooper Keller BWC Impeachment Matrix',
      practiceArea: 'vt_discovery_impeachment',
      specialistRole: 'Discovery & Deposition Impeachment Analyst',
      parentIssueId: issueA.id,
      description: 'Cross-reference Paragraph 5 of Affidavit against BWC timestamps.',
      status: 'open',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    expect(db.listIssues('matter-vt-state-v-thorne').length).toBe(2);

    // 2. Run isolated turns inside Issue A and Issue B
    const turnA = await loop.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      issueId: issueA.id,
      userPrompt: 'Draft the Article 11 exit order suppression argument under State v. Sprague.',
    });
    expect(turnA.assistantMessage.issueId).toBe(issueA.id);
    expect(turnA.assistantMessage.assembledSystemPromptSnapshot).toContain(
      'FOCUSED CASE ISSUE: Art. 11 Exit Order Suppression'
    );

    const turnB = await loop.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      issueId: issueB.id,
      userPrompt: 'Prepare the impeachment table comparing Trooper Keller Affidavit and BWC.',
    });
    expect(turnB.assistantMessage.issueId).toBe(issueB.id);

    // Verify per-issue message isolation while matter-wide listMessages retains everything
    const msgsA = db.listMessages('matter-vt-state-v-thorne', issueA.id);
    const msgsB = db.listMessages('matter-vt-state-v-thorne', issueB.id);
    const allMsgs = db.listMessages('matter-vt-state-v-thorne');
    expect(msgsA.length).toBe(2);
    expect(msgsB.length).toBe(2);
    expect(allMsgs.length).toBeGreaterThanOrEqual(6);

    // 3. Synthesize Master Brief across both Case Issues (§10.3)
    const versionsBefore = db.listDocumentVersions('matter-vt-state-v-thorne').length;
    const synthesis = await loop.synthesizeMasterBrief({
      matterId: 'matter-vt-state-v-thorne',
      briefTitle: 'State v. Marcus Thorne — Consolidated Master Suppression Brief',
    });

    expect(synthesis.includedIssueCount).toBe(2);
    expect(synthesis.synthesizedContent).toContain('SECTION I: ART. 11 EXIT ORDER SUPPRESSION');
    expect(synthesis.synthesizedContent).toContain(
      'SECTION II: TROOPER KELLER BWC IMPEACHMENT MATRIX'
    );
    expect(synthesis.synthesizedContent).toContain(
      'CONSOLIDATED STATEMENT OF THE RECORD & MATERIAL FACTS'
    );

    // Verify a new DocumentVersion redline was created and issues were marked synthesized
    const versionsAfter = db.listDocumentVersions('matter-vt-state-v-thorne');
    expect(versionsAfter.length).toBe(versionsBefore + 1);
    expect(versionsAfter[0].title).toBe(
      'State v. Marcus Thorne — Consolidated Master Suppression Brief'
    );

    const updatedIssues = db.listIssues('matter-vt-state-v-thorne');
    expect(updatedIssues.every((i) => i.status === 'synthesized')).toBe(true);

    // 4. Test T3-style checkpoint forking (forkIssue) and incorporating back (mergeBackIssue)
    const forkedIssue = db.forkIssue({
      matterId: 'matter-vt-state-v-thorne',
      sourceIssueId: issueA.id,
      upToMessageId: turnA.assistantMessage.id,
      title: 'Bauder Exigent Circumstances Fork',
      practiceArea: 'vt_suppression_art11',
      specialistRole: 'Appellate Preservation Auditor',
      relationshipToParent: 'fork',
    });

    expect(forkedIssue.parentIssueId).toBe(issueA.id);
    expect(forkedIssue.relationshipToParent).toBe('fork');
    expect(forkedIssue.forkedFromMessageId).toBe(turnA.assistantMessage.id);

    const forkedMsgs = db.listMessages('matter-vt-state-v-thorne', forkedIssue.id);
    expect(forkedMsgs.length).toBe(2);

    await loop.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      issueId: forkedIssue.id,
      userPrompt: 'Draft the warrantless console search challenge under State v. Bauder.',
    });

    const mergedRes = await loop.mergeBackIssue({
      issueId: forkedIssue.id,
      targetIssueId: issueA.id,
    });
    expect(mergedRes.targetIssueId).toBe(issueA.id);
    expect(mergedRes.mergedMessage.content).toContain(
      'INCORPORATED ISSUE ANALYSIS: BAUDER EXIGENT CIRCUMSTANCES FORK'
    );
    expect(db.getIssue(forkedIssue.id)?.settled).toBe(true);
    expect(db.getIssue(forkedIssue.id)?.status).toBe('synthesized');

    // 5. Verify Case Issue settling, reopening, deletion, and listAllIssues
    db.setIssueSettled(issueA.id, false);
    expect(db.getIssue(issueA.id)?.settled).toBe(false);
    db.setIssueSettled(issueA.id, true);
    expect(db.getIssue(issueA.id)?.settled).toBe(true);
    expect(db.getIssue(issueA.id)?.settledAt).toBeDefined();

    const allIssuesInDb = db.listAllIssues();
    expect(allIssuesInDb.length).toBe(3);

    db.setActiveIssueId('matter-vt-state-v-thorne', issueB.id);
    expect(db.getActiveIssueId('matter-vt-state-v-thorne')).toBe(issueB.id);
    db.deleteIssue(issueB.id);
    expect(db.getIssue(issueB.id)).toBeNull();
    expect(db.listMessages('matter-vt-state-v-thorne', issueB.id).length).toBe(0);
    expect(db.getActiveIssueId('matter-vt-state-v-thorne')).toBeNull();
  });

  it('auto-syncs .docx and .rtf files from a Matter folder while ignoring unsupported extensions', () => {
    const matterFolder = path.join(tmpDir, 'matter-docx-rtf-sync');
    fs.mkdirSync(matterFolder, { recursive: true });

    db.updateMatter({
      matterId: 'matter-apex-meridian',
      name: 'Apex Biometrics v. Meridian Cloud Systems',
      clientName: 'Apex Biometrics, Inc.',
      matterNumber: '2026-CV-04192-DEL',
      practiceArea: 'general_litigation',
      jurisdiction: 'Delaware Court of Chancery',
      citationStyle: 'The Bluebook (21st Ed.)',
      folderPath: matterFolder,
    });

    // Write a real .docx file into the matter folder
    const docxBuf = exportDocxBuffer({
      title: 'Supplemental Breach Notice',
      content: '# SUPPLEMENTAL BREACH NOTICE\n\n1. Meridian failed to cure SLA outage.',
    });
    fs.writeFileSync(
      path.join(matterFolder, '09_Supplemental_Contract_Amendment.docx'),
      docxBuf
    );

    // Write an .rtf file into the matter folder
    fs.writeFileSync(
      path.join(matterFolder, '10_Court_Scheduling_Order.rtf'),
      '{\\rtf1\\ansi\\deff0 {\\fonttbl{\\f0 Times New Roman;}}\\f0\\fs24 SCHEDULING ORDER: Discovery closes December 15.\\par}',
      'utf8'
    );

    // Write unsupported and hidden files that must be ignored
    fs.writeFileSync(path.join(matterFolder, 'photo.png'), 'binary', 'utf8');
    fs.writeFileSync(path.join(matterFolder, '.DS_Store'), 'meta', 'utf8');

    const watcher = new MatterFolderWatcher(db);
    const res = watcher.syncMatterFolder('matter-apex-meridian');
    expect(res.folderExists).toBe(true);
    expect(res.syncedCount).toBe(2);

    const contractDoc = res.newDocuments.find(
      (d) => d.fileName === '09_Supplemental_Contract_Amendment.docx'
    );
    expect(contractDoc?.category).toBe('CONTRACT');
    expect(contractDoc?.content).toContain('Meridian failed to cure SLA outage');

    const rtfDoc = res.newDocuments.find(
      (d) => d.fileName === '10_Court_Scheduling_Order.rtf'
    );
    expect(rtfDoc?.content).toContain('SCHEDULING ORDER: Discovery closes December 15.');
  });

  it('verifies the Interactive Guided Tour (TOUR_STEPS) has up-to-date coverage, an intro card explaining LexHarness vs. chatbots, per-point target selectors, and distinct icons', () => {
    expect(TOUR_STEPS.length).toBe(7);

    // 1. Verify first card explains LexHarness: why coding agents beat chatbots for task work, repurposing from software engineering via Settings prompts, and current/upcoming profiles
    const introCard = TOUR_STEPS[0];
    expect(introCard.id).toBe('why_lexharness');
    const introText = `${introCard.title} ${introCard.subtitle} ${introCard.content.join(' ')}`;
    expect(introText).toContain('Coding Agents');
    expect(introText).toContain('Chatbots');
    expect(introText).toContain('Task Work');
    expect(introText).toContain('software engineering');
    expect(introText).toContain('system prompts in Settings');
    expect(introText).toContain('Vermont Criminal Defense');
    expect(introText).toContain('General Legal Practice');
    expect(introText).toContain('locales and practice types coming soon');
    expect(introCard.points.length).toBeGreaterThanOrEqual(5);

    // Verify intro card automatically opens Settings and Connect Agents dialogs to spotlight off-main-screen setup
    expect(introCard.points.some((p) => p.openDialog === 'settings')).toBe(true);
    expect(introCard.points.some((p) => p.openDialog === 'connect_agents')).toBe(true);

    // 2. Verify every card has per-point target selectors and all referenced #tour-* IDs exist in the renderer UI (including Settings & Connect Agents modals)
    const appSource = fs.readFileSync(
      path.join(__dirname, '../../renderer/App.tsx'),
      'utf8'
    );
    const rightPaneSource = fs.readFileSync(
      path.join(__dirname, '../../renderer/components/RightWorkspacePane.tsx'),
      'utf8'
    );
    const settingsModalSource = fs.readFileSync(
      path.join(__dirname, '../../renderer/components/PromptGovernanceModal.tsx'),
      'utf8'
    );
    const connectAgentsModalSource = fs.readFileSync(
      path.join(__dirname, '../../renderer/components/ConnectAgentsModal.tsx'),
      'utf8'
    );
    const updateButtonSource = fs.readFileSync(
      path.join(__dirname, '../../renderer/components/DesktopUpdateButton.tsx'),
      'utf8'
    );
    const combinedRendererSource = `${appSource}\n${rightPaneSource}\n${settingsModalSource}\n${connectAgentsModalSource}\n${updateButtonSource}`;

    for (const step of TOUR_STEPS) {
      expect(step.points.length).toBeGreaterThan(0);
      expect(step.content).toEqual(step.points.map((p) => p.text));
      const cardId = step.targetSelector.replace(/^#/, '');
      expect(combinedRendererSource).toContain(cardId);

      for (const pt of step.points) {
        expect(pt.targetSelector.startsWith('#tour-')).toBe(true);
        const pointDomId = pt.targetSelector.replace(/^#/, '');
        expect(combinedRendererSource).toContain(pointDomId);
      }
    }

    // 3. Verify unique icons are used for Guided Tour (Compass) vs Sample Legal Prompts (ScrollText), not Sparkles
    expect(appSource).toContain('<Compass');
    expect(appSource).toContain('<ScrollText');
    expect(appSource).not.toContain('<Sparkles');

    // 4. Verify all major features are covered across the tutorial steps and wasted/redundant icon descriptions are removed
    const combinedText = TOUR_STEPS.map(
      (s) => `${s.title} ${s.subtitle} ${s.content.join(' ')} ${s.keyHighlight || ''}`
    ).join('\n');

    expect(combinedText).toContain('Case Issues');
    expect(combinedText).toContain('Settled');
    expect(combinedText).toContain('.docx');
    expect(combinedText).toContain('.pdf');
    expect(combinedText).toContain('.xlsx');
    expect(combinedText).toContain('Sync Folder');
    expect(combinedText).toContain('Privileged PII Shield');
    expect(combinedText).toContain('Citation & Record Auditor');
    expect(combinedText).toContain('Opposing Counsel');
    expect(combinedText).toContain('Spin Off Issue');
    expect(combinedText).toContain('Synthesize Master Brief');
    expect(combinedText).toContain('Export .docx');
    expect(combinedText).toContain('Tracked Changes');
    expect(combinedText).toContain('Search Matter Record');
    expect(combinedText).toContain('Scanned / No Text Layer');

    expect(combinedText.toLowerCase()).not.toContain('quiet');
    expect(combinedText.toLowerCase()).not.toContain('vertically resizable');
    expect(combinedText.toLowerCase()).not.toContain('folder icon');
    expect(combinedText.toLowerCase()).not.toContain('pen icon');
    expect(combinedText.toLowerCase()).not.toContain('scroll icon');
    expect(combinedText.toLowerCase()).not.toContain('gear icon');
    expect(combinedText.toLowerCase()).not.toContain('plug icon');
    expect(combinedText.toLowerCase()).not.toContain('bar-chart icon');

    // 5. Verify GitHub Pages Web Tutorial (docs/index.html) and README.md stay 100% synchronized with TOUR_STEPS
    const readmeSource = fs.readFileSync(
      path.join(__dirname, '../../../README.md'),
      'utf8'
    );
    const docsHtmlSource = fs.readFileSync(
      path.join(__dirname, '../../../docs/index.html'),
      'utf8'
    );

    expect(readmeSource).toContain('https://bentito.github.io/free-legal-assist/#tour');
    expect(docsHtmlSource).toContain('WEB_TOUR_STEPS');

    // Verify adaptive mobile & tablet capabilities in docs/index.html
    expect(docsHtmlSource).toContain('id="mobile-nav-drawer"');
    expect(docsHtmlSource).toContain('id="web-mobile-pane-bar"');
    expect(docsHtmlSource).toContain('id="web-pane-docket"');
    expect(docsHtmlSource).toContain('id="web-pane-main"');
    expect(docsHtmlSource).toContain('id="web-pane-inspector"');
    expect(docsHtmlSource).toContain('switchMobileWorkspacePane');
    expect(docsHtmlSource).toContain('detectPaneForSelector');
    expect(docsHtmlSource).toContain('toggleMobileStageScaleMode');
    expect(docsHtmlSource).toContain('setupTouchSwipeGestures');

    for (const step of TOUR_STEPS) {
      expect(docsHtmlSource).toContain(`id: '${step.id}'`);
      expect(docsHtmlSource).toContain(step.title);
      expect(docsHtmlSource).toContain(step.subtitle);
      for (const pt of step.points) {
        expect(docsHtmlSource).toContain(pt.targetSelector);
        expect(docsHtmlSource).toContain(pt.text);
        const domId = pt.targetSelector.replace(/^#/, '');
        expect(docsHtmlSource).toContain(`id="${domId}"`);
      }
    }
  });

  it('prevents cut-off or empty drafts after adversarial review, records turn durationMs, and completes truncated complaints grounded in uploaded exhibits (Issue #8)', async () => {
    db.selectPractitionerProfile('general-legal-practice');
    const now = new Date().toISOString();

    db.insertMatter({
      id: 'matter-shelby-test-2',
      name: 'Test 2',
      clientName: 'Shanice Burks',
      matterNumber: '26-CV-00002',
      practiceArea: 'general_litigation',
      jurisdiction: 'Circuit Court for Shelby County, Tennessee (30th Judicial District at Memphis)',
      citationStyle: 'The Bluebook (21st Ed.)',
      folderPath: '~/Matters/26-CV-00002-Test-2',
      createdAt: now,
      updatedAt: now,
    });

    db.insertDocument({
      id: 'doc-demand-letter-wt',
      matterId: 'matter-shelby-test-2',
      title: 'Shanice Banks Demand Letter - WT',
      fileName: 'Shanice Banks Demand Letter - WT.docx',
      category: 'WORK_PRODUCT',
      batesRange: 'DOC-0002',
      pageCount: 2,
      summary: 'Pre-suit personal injury demand letter for September 30, 2025 drive-through collision in Memphis.',
      content: [
        '# PRE-SUIT SETTLEMENT DEMAND — SHANICE BURKS',
        '1. Date of Loss: September 30, 2025. Claimant Shanice Burks was stopped in a drive-through line in Memphis, Shelby County, Tennessee when the insured driver negligently rear-ended her vehicle.',
        '2. Liability: The insured driver failed to maintain a proper lookout and struck Ms. Burks from behind while her vehicle was stationary.',
        '3. Injuries and Medical Treatment: Ms. Burks sustained cervical and lumbar spine injuries requiring emergency evaluation and physical therapy in Memphis.',
        '4. Demand: Claimant demands policy limits compensation within 10 business days of July 9, 2026.',
      ].join('\n\n'),
      createdAt: now,
      updatedAt: now,
    });

    const loop = new LegalAgentLoop(db);
    const llmClient = new MultiLLMClient(db);

    // 1. Verify isDraftCutOff detects the exact mid-word cut-off from Issue #8 ("### COMPLAINT FOR P")
    const cutOffRound1 = [
      '# PRIVILEGED & CONFIDENTIAL – ATTORNEY WORK PRODUCT',
      '## PART B: DRAFT COMPLAINT',
      '**IN THE CIRCUIT COURT OF TENNESSEE FOR THE THIRTIETH JUDICIAL DISTRICT AT MEMPHIS, SHELBY COUNTY**',
      '**SHANICE BURKS,**\nPlaintiff,\nv.\n**[DEFENDANT NAME],**\nDefendant.',
      '---',
      '### COMPLAINT FOR P',
    ].join('\n\n');

    const promptText = 'Draft a Complaint for Circuit Court Shelby County with attached document.';
    expect(MultiLLMClient.isDraftCutOff(cutOffRound1, promptText)).toBe(true);

    // 2. Verify completeCutOffLegalDraft repairs "### COMPLAINT FOR P" and appends facts, causes of action, and prayer for relief
    const docs = db.listDocuments('matter-shelby-test-2');
    const matter = db.getMatter('matter-shelby-test-2')!;
    const completed = llmClient.completeCutOffLegalDraft({
      partialDraft: cutOffRound1,
      userPrompt: promptText,
      matter,
      docs,
      isRevisionPass: true,
      objectionsToCure: [
        {
          category: 'RECORD_MISMATCH',
          location: 'Statement of Facts',
          critique: 'Include DOC-0002 Bates pinpoints.',
          requiredFix: 'Add [DOC-0002] pinpoints to factual allegations.',
        },
      ],
    });

    expect(completed.draftText).not.toMatch(/COMPLAINT FOR P$/);
    expect(completed.draftText).toContain('COMPLAINT FOR DAMAGES AND DEMAND FOR JURY TRIAL');
    expect(completed.draftText).toContain('STATEMENT OF MATERIAL FACTS');
    expect(completed.draftText).toContain('September 30, 2025');
    expect(completed.draftText).toContain('DOC-0002');
    expect(completed.draftText).toContain('CAUSES OF ACTION');
    expect(completed.draftText).toContain('COUNT I');
    expect(completed.draftText).toContain('PRAYER FOR RELIEF');
    expect(completed.draftText).toContain('WHEREFORE');
    expect(MultiLLMClient.isDraftCutOff(completed.draftText, promptText)).toBe(false);

    // 3. Verify full LegalAgentLoop.runTurn produces a non-empty, complete Complaint, saves a redline version, and records durationMs
    const turnResult = await loop.runTurn({
      matterId: 'matter-shelby-test-2',
      userPrompt: promptText,
      overrideReviewMode: 'multi_llm_default',
      overridePrimaryProvider: 'anthropic',
      overridePrimaryModel: 'claude-sonnet-4-5',
    });

    expect(turnResult.assistantMessage.content.trim().length).toBeGreaterThan(400);
    expect(turnResult.assistantMessage.content).toContain('DOC-0002');
    expect(turnResult.assistantMessage.content).toContain('COUNT I');
    expect(turnResult.assistantMessage.content).toContain('WHEREFORE');
    expect(turnResult.assistantMessage.durationMs).toBeGreaterThanOrEqual(1);

    const versions = db.listDocumentVersions('matter-shelby-test-2');
    expect(versions.length).toBeGreaterThanOrEqual(1);
    expect(versions[0].content).toContain('WHEREFORE');
  });

  it('parses T3-style compact release notes, manages in-app update state transitions, throttles download progress, and tracks unapplied install records', async () => {
    const {
      extractReleaseNoteItems,
      extractReleaseNoteSummary,
      normalizeDesktopUpdateReleaseNotes,
    } = await import('../updates/releaseNotesParser');
    const {
      createInitialDesktopUpdateState,
      reduceDesktopUpdateStateOnCheckFailure,
      reduceDesktopUpdateStateOnCheckStart,
      reduceDesktopUpdateStateOnDownloadComplete,
      reduceDesktopUpdateStateOnDownloadFailure,
      reduceDesktopUpdateStateOnDownloadProgress,
      reduceDesktopUpdateStateOnDownloadStart,
      reduceDesktopUpdateStateOnNoUpdate,
      reduceDesktopUpdateStateOnUpdateAvailable,
      resolveNotAppliedInstallVersion,
      shouldBroadcastDownloadProgress,
    } = await import('../updates/updateMachine');
    const {
      DesktopUpdaterService,
      isMissingUpdateMetadataError,
      sanitizeUpdaterErrorMessage,
    } = await import('../updates/DesktopUpdaterService');
    const { shouldShowReleaseNotesPopover } = await import(
      '../../renderer/components/DesktopUpdateButton'
    );

    // 1. Verify T3-style release notes summary extraction (matches image.png layout)
    const t3StyleNote = [
      'v0.1.11 · 67 changes from 25 contributors',
      '',
      '- **Review drafts.** Pending pull request comments and review summaries now survive a reload or window close. (#412)',
      '- **Settings edits.** Text entered in Settings is now saved when you leave using Navigation: Back. (#418, #419)',
      '- **Diff comments.** IME composition no longer discards a diff comment draft or sends it unfinished.',
      '- **Worktree cleanup.** Storage cleanup can now remove large linked worktrees that take longer than 30 seconds to inspect.',
      '',
      '### Plus 59 more bug fixes.',
      '',
      '<details>',
      '<summary>Full changelog</summary>',
      '- Internal commit 1',
      '- Internal commit 2',
      '</details>',
    ].join('\n');

    const summaryParsed = extractReleaseNoteItems(t3StyleNote);
    expect(summaryParsed.items).toHaveLength(4);
    expect(summaryParsed.items[0]).toBe(
      '**Review drafts.** Pending pull request comments and review summaries now survive a reload or window close.'
    );
    expect(summaryParsed.items[1]).toBe(
      '**Settings edits.** Text entered in Settings is now saved when you leave using Navigation: Back.'
    );
    expect(summaryParsed.footer).toBe('Plus 59 more bug fixes.');
    expect(summaryParsed.stats).toBe('67 changes from 25 contributors');

    // Verify multi-release normalization & MAX_RELEASE_NOTE_GROUPS (3) cap
    const multiRelease = normalizeDesktopUpdateReleaseNotes(
      [
        { version: 'v0.9.3', note: t3StyleNote, releaseDate: '2026-11-24T10:00:00Z' },
        { version: 'v0.9.2', note: '- **Fast citations.** Verified VT citations.' },
        { version: 'v0.9.1', note: '- **Redline export.** Improved Word tables.' },
        { version: 'v0.9.0', note: '- **Mobile tour.** Added adaptive mobile panes.' },
      ],
      '0.9.3',
      '2026-11-24T10:00:00Z'
    );
    expect(multiRelease.releaseNotes).toHaveLength(3);
    expect(multiRelease.omittedReleaseCount).toBe(1);
    expect(multiRelease.releaseNotes[0].version).toBe('0.9.3');
    expect(multiRelease.releaseNotes[0].releasedAt).toBe('2026-11-24');

    // Verify direct extractReleaseNoteSummary auto-computes footer when > 4 bullets are present
    const sixBulletSummary = extractReleaseNoteSummary(
      [
        '- **One.** First item.',
        '- **Two.** Second item.',
        '- **Three.** Third item.',
        '- **Four.** Fourth item.',
        '- **Five.** Fifth item.',
        '- **Six.** Sixth item.',
      ].join('\n')
    );
    expect(sixBulletSummary.items).toHaveLength(4);
    expect(sixBulletSummary.footer).toBe('Plus 2 more improvements.');

    // 2. Verify updateMachine state transitions, 10% download throttling, and downloaded preservation
    const initial = createInitialDesktopUpdateState('0.9.0', {
      hostArch: 'arm64',
      appArch: 'arm64',
      runningUnderArm64Translation: false,
    });
    const checking = reduceDesktopUpdateStateOnCheckStart(
      { ...initial, enabled: true, status: 'idle' },
      '2026-11-24T11:00:00Z'
    );
    expect(checking.status).toBe('checking');

    const available = reduceDesktopUpdateStateOnUpdateAvailable(
      checking,
      'v0.9.1',
      '2026-11-24T11:00:01Z',
      multiRelease.releaseNotes,
      multiRelease.omittedReleaseCount
    );
    expect(available.status).toBe('available');
    expect(available.availableVersion).toBe('0.9.1');
    expect(available.releaseNotes).toHaveLength(3);

    const downloading = reduceDesktopUpdateStateOnDownloadStart(available);
    expect(downloading.status).toBe('downloading');
    expect(downloading.downloadPercent).toBe(0);

    // 0% -> 4% stays in same 10% bucket (no broadcast), 0% -> 12% crosses 10% milestone (broadcasts)
    expect(shouldBroadcastDownloadProgress(downloading, 4)).toBe(false);
    expect(shouldBroadcastDownloadProgress(downloading, 12)).toBe(true);

    const prog12 = reduceDesktopUpdateStateOnDownloadProgress(downloading, 12);
    expect(shouldBroadcastDownloadProgress(prog12, 18)).toBe(false);
    expect(shouldBroadcastDownloadProgress(prog12, 21)).toBe(true);
    expect(shouldBroadcastDownloadProgress(prog12, 100)).toBe(true);

    const dlFailed = reduceDesktopUpdateStateOnDownloadFailure(
      prog12,
      'Network disconnected'
    );
    expect(dlFailed.status).toBe('available');
    expect(dlFailed.errorContext).toBe('download');
    expect(dlFailed.canRetry).toBe(true);

    const downloaded = reduceDesktopUpdateStateOnDownloadComplete(
      prog12,
      '0.9.1'
    );
    expect(downloaded.status).toBe('downloaded');
    expect(downloaded.downloadedVersion).toBe('0.9.1');
    expect(downloaded.downloadPercent).toBe(100);

    // Subsequent offline check failure or no-update check must preserve already-downloaded update
    const afterFailedRecheck = reduceDesktopUpdateStateOnCheckFailure(
      downloaded,
      'Offline',
      '2026-11-24T12:00:00Z'
    );
    expect(afterFailedRecheck.status).toBe('downloaded');
    expect(afterFailedRecheck.downloadedVersion).toBe('0.9.1');

    const afterNoUpdateRecheck = reduceDesktopUpdateStateOnNoUpdate(
      downloaded,
      '2026-11-24T12:05:00Z'
    );
    expect(afterNoUpdateRecheck.status).toBe('downloaded');
    expect(afterNoUpdateRecheck.downloadedVersion).toBe('0.9.1');

    // 3. Verify install record detection when an update did not apply
    expect(
      resolveNotAppliedInstallVersion(
        { fromVersion: '0.9.0', targetVersion: '0.9.1' },
        '0.9.0'
      )
    ).toBe('0.9.1');
    expect(
      resolveNotAppliedInstallVersion(
        { fromVersion: '0.9.0', targetVersion: '0.9.1' },
        '0.9.1'
      )
    ).toBeNull();

    // 4. Verify DesktopUpdaterService install record persistence & recovery
    const prevMock = process.env.LEXHARNESS_MOCK_UPDATES;
    process.env.LEXHARNESS_MOCK_UPDATES = '1';
    try {
      const service1 = new DesktopUpdaterService({
        userDataDir: tmpDir,
        currentVersion: '0.9.0',
        isPackaged: false,
        isDevelopment: true,
      });
      const checkRes = await service1.checkForUpdates();
      expect(checkRes.checked).toBe(true);
      expect(checkRes.state.status).toBe('downloaded');
      expect(checkRes.state.downloadedVersion).toBe('0.9.1');
      expect(checkRes.state.releaseNotes.length).toBeGreaterThan(0);

      const installRes = await service1.installUpdate();
      expect(installRes.accepted).toBe(true);

      // Simulate relaunch still on 0.9.0 -> detects notAppliedVersion === '0.9.1'
      const service2 = new DesktopUpdaterService({
        userDataDir: tmpDir,
        currentVersion: '0.9.0',
        isPackaged: false,
        isDevelopment: true,
      });
      expect(service2.getState().notAppliedVersion).toBe('0.9.1');
    } finally {
      if (prevMock === undefined) {
        delete process.env.LEXHARNESS_MOCK_UPDATES;
      } else {
        process.env.LEXHARNESS_MOCK_UPDATES = prevMock;
      }
    }

    // 5. Regression: missing latest-mac.yml / 404 stack trace is detected, sanitized, and popover is hidden on idle/up-to-date/error without update
    const raw404Error =
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/bentito/free-legal-assist/releases/download/v0.9.0/latest-mac.yml): HttpError: 404 "method: GET url: https://github.com/bentito/free-legal-assist/releases/download/v0.9.0/latest-mac.yml\\n\\nPlease double check that your authentication token is correct." Headers: { "cache-control": "no-cache" } at createHttpError (/Users/btofel/app.asar/httpExecutor.js:53:12)';
    expect(isMissingUpdateMetadataError(raw404Error)).toBe(true);
    const sanitized = sanitizeUpdaterErrorMessage(raw404Error);
    expect(sanitized).toBe(
      'Update metadata is not available for the latest GitHub release yet.'
    );
    expect(sanitized).not.toContain('Headers:');
    expect(sanitized).not.toContain('httpExecutor.js');

    // Verify popover is ONLY shown when an update is available, downloading, or downloaded (matching T3 Code MU(showUpdateDetails, state))
    expect(shouldShowReleaseNotesPopover(initial)).toBe(false);
    expect(
      shouldShowReleaseNotesPopover(
        reduceDesktopUpdateStateOnNoUpdate(initial, '2026-11-24T12:00:00Z')
      )
    ).toBe(false);
    expect(
      shouldShowReleaseNotesPopover(
        reduceDesktopUpdateStateOnCheckFailure(
          initial,
          sanitized,
          '2026-11-24T12:00:00Z'
        )
      )
    ).toBe(false);
    expect(shouldShowReleaseNotesPopover(available)).toBe(true);
    expect(shouldShowReleaseNotesPopover(downloaded)).toBe(true);
  });

  it('recovers from deleted or ephemeral TMPDIR paths in CliAgentDriverManager without recreating stale dirs', () => {
    const prevTmpDir = process.env.TMPDIR;
    const prevTmp = process.env.TMP;
    const prevTemp = process.env.TEMP;
    const staleHarnessTmp =
      '/tmp/antigravity-tmp/session-test/run-WPGJIV';
    const deletedDir = path.join(
      os.tmpdir(),
      `lexharness-deleted-tmp-never-create-${Date.now()}`
    );

    const restoreEnv = () => {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
    };

    try {
      process.env.TMPDIR = staleHarnessTmp;
      process.env.TMP = staleHarnessTmp;
      process.env.TEMP = staleHarnessTmp;
      const safeBase = CliAgentDriverManager.getSafeTmpBaseDir();
      expect(safeBase).not.toContain('antigravity-tmp');
      expect(fs.existsSync(safeBase)).toBe(true);
      expect(fs.statSync(safeBase).isDirectory()).toBe(true);

      const createdTmp = CliAgentDriverManager.createSafeTempDir(
        'lexharness-codex-'
      );
      expect(fs.existsSync(createdTmp)).toBe(true);
      fs.rmSync(createdTmp, { recursive: true, force: true });

      const env = CliAgentDriverManager.getExtendedPathEnv();
      expect(env.TMPDIR).toBe(safeBase);

      // Non-matching deleted directory must fall back instead of being recreated
      process.env.TMPDIR = deletedDir;
      process.env.TMP = deletedDir;
      process.env.TEMP = deletedDir;
      const fallbackBase = CliAgentDriverManager.getSafeTmpBaseDir();
      expect(fallbackBase).not.toBe(deletedDir);
      expect(fs.existsSync(deletedDir)).toBe(false);
    } finally {
      restoreEnv();
    }
  });

  it('preserves complete non-complaint motions verbatim and reports failed revision passes honestly', async () => {
    const motionDraft = [
      '### MOTION TO SUPPRESS EVIDENCE (VT. CONST. CH. I, ART. 11)',
      '',
      'NOW COMES Defendant Marcus Thorne and moves to suppress evidence seized after the exit order [STATE-BWC-0009].',
      '',
      '### ARGUMENT',
      'Under State v. Sprague, 2003 VT 20, the trooper lacked objective articulable suspicion.',
      '',
      '### CONCLUSION',
      'WHEREFORE, Defendant respectfully requests suppression of all seized evidence.',
      '',
      'Attached: Exhibit A',
      'Respectfully submitted,',
      'Counsel for Defendant',
    ].join('\n');

    const llmClient = new MultiLLMClient(db);
    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const docs = db.listDocuments('matter-vt-state-v-thorne');
    const motionPrompt = 'Draft a Vermont criminal Motion to Suppress evidence under Article 11.';
    expect(MultiLLMClient.isDraftCutOff(motionDraft, motionPrompt)).toBe(false);

    // 1. Direct completeCutOffLegalDraft call preserves complete motion verbatim (including trailing lines) and never fabricates Cured claims
    const preserved = llmClient.completeCutOffLegalDraft({
      partialDraft: motionDraft,
      userPrompt: motionPrompt,
      matter,
      docs,
      isRevisionPass: true,
      objectionsToCure: [
        {
          category: 'RECORD_MISMATCH',
          location: 'Argument',
          critique: 'Cite deposition page:line.',
          requiredFix: 'Add Keller Dep. 18:4-21.',
        },
      ],
    });
    expect(preserved.draftText).toContain('Attached: Exhibit A');
    expect(preserved.draftText).not.toContain('COMPLAINT FOR DAMAGES');
    expect(preserved.draftText).not.toContain('COUNT I');
    expect(preserved.draftText).not.toContain('PRAYER FOR RELIEF & JURY DEMAND');
    expect(preserved.draftText).not.toContain('**Cured');
    expect(preserved.draftText).toContain('Pending Review');
    expect(preserved.proposedRedlineRationale).not.toMatch(/\bcured\b/i);

    // 2. End-to-end LegalAgentLoop revision failure preserves initial motion and emits honest Revision Pass Notice
    db.saveProviderCredential({ providerId: 'claude-cli', apiKey: 'sk-ant-test-pr33' });
    db.saveProviderCredential({ providerId: 'agy-acp', apiKey: 'test-agy-pr33' });
    db.saveProviderCredential({ providerId: 'codex-cli', apiKey: 'sk-openai-test-pr33' });

    const origFetch = globalThis.fetch;
    let anthropicCallCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const bodyStr = String(init?.body || '');
      if (url.includes('anthropic')) {
        anthropicCallCount++;
        if (bodyStr.includes('MANDATORY ADVERSARIAL REVIEW OBJECTIONS TO CURE')) {
          return new Response('Upstream 500 error', { status: 500 });
        }
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: motionDraft }],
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
                    text: JSON.stringify({
                      verdict: 'REVISE',
                      severity: 'MEDIUM',
                      objections: [
                        {
                          category: 'RECORD_MISMATCH',
                          location: 'Argument',
                          critique: 'Missing deposition citation.',
                          requiredFix: 'Add Keller Dep. 18:4-21.',
                        },
                      ],
                      dissentingConsiderations: 'Verify record pinpoints.',
                    }),
                  },
                ],
              },
            },
          ],
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verdict: 'APPROVE',
                  severity: 'NONE',
                  objections: [],
                  dissentingConsiderations: 'Ok.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const loop = new LegalAgentLoop(db);
      const turn = await loop.runTurn({
        matterId: matter.id,
        userPrompt: motionPrompt,
        overridePrimaryProvider: 'claude-cli',
        overridePrimaryModel: 'claude-sonnet-5-5',
        overrideReviewMode: 'multi_llm_default',
      });

      expect(anthropicCallCount).toBeGreaterThanOrEqual(2);
      expect(turn.assistantMessage.content).toContain('MOTION TO SUPPRESS EVIDENCE');
      expect(turn.assistantMessage.content).toContain('Attached: Exhibit A');
      expect(turn.assistantMessage.content).toContain('Counsel for Defendant');
      expect(turn.assistantMessage.content).not.toContain('### Model Call Error');
      expect(turn.assistantMessage.content).not.toContain('COMPLAINT FOR DAMAGES');
      expect(turn.assistantMessage.content).toContain('Revision Pass Notice');
      expect(turn.assistantMessage.content).toContain('**Unresolved');
      expect(turn.assistantMessage.content).not.toContain('**Cured');
      expect(turn.assistantMessage.revisionRoundsCompleted).toBe(0);

      const versions = db.listDocumentVersions(matter.id);
      expect(
        versions.some(
          (v) =>
            v.title.startsWith('Post-Adversarial Review Draft') &&
            /\bcured\b/i.test(v.rationaleSummary)
        )
      ).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('extracts case, neutral, statutory, and rule citations while grouping parallel citations and capturing quotes (Issue #17)', () => {
    const sampleDraft = [
      'Under *State v. Sprague*, 2003 VT 20, ¶¶ 13–20, 175 Vt. 123, 824 A.2d 539, an officer may not order a driver out solely for out-of-state plates.',
      'By contrast, *Pennsylvania v. Mimms*, 434 U.S. 106 (1977), held that "the incremental intrusion resulting from the request to get out of the car once the vehicle was lawfully stopped" is de minimis.',
      'See also *Abry Partners V, L.P. v. F & W Acquisition LLC*, 891 A.2d 1032 (Del. Ch. 2006); *State v. Savva*, 159 Vt. 75 (1991).',
      'Statutory and rule grounding includes 13 V.S.A. § 7554, 42 U.S.C. § 1983, and V.R.Cr.P. 12(b)(3). Docket 26-CR-04118 [STATE-BWC-0009].',
    ].join('\n');

    const extracted = extractCitationsFromDraft(sampleDraft);
    const normalizedList = extracted.map((c) => c.normalizedCitation);

    expect(normalizedList).toContain('2003 VT 20');
    expect(normalizedList).toContain('434 U.S. 106');
    expect(normalizedList).toContain('891 A.2d 1032');
    expect(normalizedList).toContain('159 Vt. 75');
    expect(normalizedList).toContain('13 V.S.A. § 7554');
    expect(normalizedList).toContain('42 U.S.C. § 1983');
    expect(normalizedList).toContain('V.R.Cr.P. 12(b)(3)');

    // Parallel citations for Sprague are grouped instead of duplicated
    const sprague = extracted.find((c) => c.normalizedCitation === '2003 VT 20');
    expect(sprague).toBeDefined();
    expect(sprague?.parallelCitations).toContain('175 Vt. 123');
    expect(sprague?.parallelCitations).toContain('824 A.2d 539');
    expect(sprague?.draftCaseName).toContain('Sprague');
    expect(normalizedList).not.toContain('175 Vt. 123');
    expect(normalizedList).not.toContain('824 A.2d 539');

    // Quote captured inside Mimms proposition window
    const mimms = extracted.find((c) => c.normalizedCitation === '434 U.S. 106');
    expect(mimms?.draftQuotes.some((q) => q.includes('incremental intrusion'))).toBe(true);

    // Bates stamps and docket numbers are not extracted as citations
    expect(normalizedList.some((n) => n.includes('STATE-BWC') || n.includes('26-CR-04118'))).toBe(false);
  });

  it('removes false-positive verify_citation_lookup grounding for unchecked or missing citations (Issue #17)', async () => {
    const toolExecutor = new LegalToolExecutor(db);
    const offlineRes = await toolExecutor.executeTool(
      'matter-vt-state-v-thorne',
      'verify_citation_lookup',
      { citation: 'Fake v. Nobody, 999 U.S. 999 (2025)' },
      'test-model'
    );
    expect(offlineRes.rawOutput).not.toContain('Grounded in active matter authorities');
    expect(offlineRes.rawOutput).toContain('OFFLINE_UNCHECKED');

    // Mocked 404 from CourtListener reports NOT_FOUND
    db.saveCourtListenerToken('cl_test_token_404');
    const mock404Fetch = vi.fn(async () =>
      new Response(
        JSON.stringify([{ citation: '999 U.S. 999', status: 404, clusters: [] }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const verifier = new CitationVerifier(db, { fetchImpl: mock404Fetch });
    const execWithMock = new LegalToolExecutor(db, verifier);
    const notFoundRes = await execWithMock.executeTool(
      'matter-vt-state-v-thorne',
      'verify_citation_lookup',
      { citation: 'Fake v. Nobody, 999 U.S. 999 (2025)' },
      'test-model'
    );
    expect(notFoundRes.rawOutput).not.toContain('Grounded in active matter authorities');
    expect(notFoundRes.rawOutput).toContain('NOT_FOUND');
  });

  it('separates "Case Exists" from "Holding vs. Dissent" on structured and 010combined opinions, detects name mismatches, enforces PII-free outbound lookup, caches clusters, and blocks LLM hallucinations (Issue #17)', async () => {
    db.saveCourtListenerToken('cl_test_token_live');
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method || 'GET';
      const bodyStr = init?.body ? String(init.body) : undefined;
      fetchCalls.push({ url, method, body: bodyStr });

      if (url.includes('/api/rest/v4/citation-lookup/')) {
        return new Response(
          JSON.stringify([
            {
              citation: '434 U.S. 106',
              normalized_citations: ['434 U.S. 106'],
              status: 200,
              clusters: [
                {
                  id: 109752,
                  case_name: 'Pennsylvania v. Mimms',
                  court: 'scotus',
                  date_filed: '1977-12-05',
                  absolute_url: '/opinion/109752/pennsylvania-v-mimms/',
                  sub_opinions: [
                    {
                      id: 1,
                      type: '020lead',
                      author_str: 'Per Curiam',
                      per_curiam: true,
                      plain_text: 'The order to get out of the car, issued after the respondent was lawfully detained, was reasonable and permissible under the Fourth Amendment.',
                    },
                    {
                      id: 2,
                      type: '040dissent',
                      author_str: 'Stevens',
                      plain_text: 'I must dissent from the Court decision permitting routine exit orders without any individualized suspicion of danger to the officer.',
                    },
                  ],
                },
              ],
            },
            {
              citation: '2003 VT 20',
              normalized_citations: ['2003 VT 20'],
              status: 200,
              clusters: [
                {
                  id: 222333,
                  case_name: 'State v. Sprague',
                  court: 'vt',
                  date_filed: '2003-02-28',
                  absolute_url: '/opinion/222333/state-v-sprague/',
                },
              ],
            },
            {
              citation: '500 U.S. 100',
              normalized_citations: ['500 U.S. 100'],
              status: 200,
              clusters: [
                {
                  id: 500100,
                  case_name: 'Completely Different v. Smith',
                  court: 'scotus',
                  date_filed: '1991-05-01',
                  absolute_url: '/opinion/500100/different-v-smith/',
                  sub_opinions: [
                    {
                      id: 9,
                      type: '020lead',
                      plain_text: 'An unrelated ruling regarding maritime salvage rights.',
                    },
                  ],
                },
              ],
            },
            {
              citation: '999 U.S. 999',
              normalized_citations: ['999 U.S. 999'],
              status: 404,
              clusters: [],
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/rest/v4/opinions/?cluster=222333')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 222334,
                type: '010combined',
                plain_text: [
                  '¶ 13. The Vermont Constitution requires objective, articulable facts before an officer orders a driver to exit during a routine traffic stop.',
                  '',
                  '¶ 25. Dooley, J., dissenting.',
                  'I would adopt the bright-line federal rule allowing automatic exit orders during every lawful motor vehicle stop.',
                ].join('\n'),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/api/rest/v4/clusters/222333')) {
        return new Response(
          JSON.stringify({
            id: 222333,
            case_name: 'State v. Sprague',
            date_filed: '2003-02-28',
            syllabus: 'Chapter I, Article 11 prohibits routine exit orders without reasonable suspicion.',
            absolute_url: '/opinion/222333/state-v-sprague/',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const draftWithClientPii = [
      'Defendant Marcus Thorne asserts that *Pennsylvania v. Mimms*, 434 U.S. 106 (1977), held that "permitting routine exit orders without any individualized suspicion of danger" is forbidden.',
      'Moreover, *State v. Sprague*, 2003 VT 20, ¶ 25, held that "I would adopt the bright-line federal rule allowing automatic exit orders during every lawful motor vehicle stop."',
      'Counsel also cites *Alpha v. Beta*, 500 U.S. 100 (1991), and *Fabricated v. Phantom*, 999 U.S. 999 (2024).',
    ].join('\n');

    const verifier = new CitationVerifier(db, { fetchImpl: mockFetch });
    const firstResult = await verifier.verifyDraftCitations(
      'matter-vt-state-v-thorne',
      draftWithClientPii
    );

    // Zero-PII check: outgoing citation-lookup body contains ONLY citations, never client names/facts
    const lookupCall = fetchCalls.find((c) => c.url.includes('/citation-lookup/'));
    expect(lookupCall).toBeDefined();
    expect(lookupCall?.body).not.toContain('Marcus');
    expect(lookupCall?.body).not.toContain('Thorne');
    expect(lookupCall?.body).not.toContain('Fabricated');
    expect(lookupCall?.body).toContain('434');
    expect(lookupCall?.body).toContain('2003');

    // 1. Structured 020lead + 040dissent: Case exists, but quote is DISSENT ONLY
    const mimms = firstResult.entries.find((e) => e.normalizedCitation === '434 U.S. 106');
    expect(mimms?.existenceStatus).toBe('VERIFIED');
    expect(mimms?.courtListenerUrl).toBe('https://www.courtlistener.com/opinion/109752/pennsylvania-v-mimms/');
    expect(mimms?.holdingMatch).toBe('DISSENT_OR_CONCURRENCE_ONLY');
    expect(mimms?.matchedOpinionRole).toBe('DISSENT');
    expect(mimms?.matchedOpinionAuthor).toBe('Stevens');

    // 2. 010combined opinion split catches embedded "Dooley, J., dissenting." quote
    const splitTest = splitCombinedOpinion(
      '¶ 13. Majority holding.\n\n¶ 25. Dooley, J., dissenting.\nDissenting words here.'
    );
    expect(splitTest.length).toBe(2);
    expect(splitTest[0].role).toBe('MAJORITY_OR_LEAD');
    expect(splitTest[1].role).toBe('DISSENT');
    expect(splitTest[1].author).toBe('Dooley');

    const sprague = firstResult.entries.find((e) => e.normalizedCitation === '2003 VT 20');
    expect(sprague?.existenceStatus).toBe('VERIFIED');
    expect(sprague?.holdingMatch).toBe('DISSENT_OR_CONCURRENCE_ONLY');
    expect(sprague?.matchedOpinionRole).toBe('DISSENT');
    expect(sprague?.matchedOpinionAuthor).toBe('Dooley');

    // 3. Case-name mismatch detected
    const mismatch = firstResult.entries.find((e) => e.normalizedCitation === '500 U.S. 100');
    expect(mismatch?.existenceStatus).toBe('VERIFIED');
    expect(mismatch?.caseNameMismatch).toBe(true);

    // 4. 404 miss marked NOT_FOUND
    const missing = firstResult.entries.find((e) => e.normalizedCitation === '999 U.S. 999');
    expect(missing?.existenceStatus).toBe('NOT_FOUND');
    expect(missing?.holdingMatch).toBe('UNVERIFIED');

    // 5. Hard guardrail: even if LLM critic tries to claim SUPPORTS_HOLDING for NOT_FOUND or dissent, coordinator blocks it
    const fakeLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => ({
        text: JSON.stringify({
          verdict: 'APPROVE',
          severity: 'NONE',
          objections: [],
          dissentingConsiderations: '',
          citationAssessments: [
            {
              citationId: missing!.id,
              holdingMatch: 'SUPPORTS_HOLDING',
              matchedOpinionRole: 'MAJORITY_OR_LEAD',
              rationale: 'Hallucinated memory approval',
            },
            {
              citationId: mimms!.id,
              holdingMatch: 'SUPPORTS_HOLDING',
              matchedOpinionRole: 'MAJORITY_OR_LEAD',
              rationale: 'Missed the dissent',
            },
            {
              citationId: mismatch!.id,
              holdingMatch: 'SUPPORTS_HOLDING',
              matchedOpinionRole: 'MAJORITY_OR_LEAD',
              rationale: 'Missed the name mismatch',
            },
          ],
        }),
        usedLiveApi: true,
        providerUsed: 'claude-cli',
        modelUsed: 'claude-sonnet-5-5',
      })),
    } as unknown as MultiLLMClient;

    const coord = new AdversarialCoordinator(fakeLlm);
    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const gate = await coord.runAdversarialGate({
      messageId: 'msg-guardrail-test',
      round: 1,
      userPrompt: 'Check citations',
      candidateDraft: draftWithClientPii,
      toolCalls: [],
      matter,
      assembledPrompts: PromptAssembler.assembleForMatter(db.getSystemPromptSettings(), matter),
      config: { ...db.getAdversarialConfig(), mode: 'single_critic' },
      citationDossier: firstResult.dossier,
      citationAudit: firstResult.entries,
    });

    const guardedMissing = gate.updatedCitationAudit.find((e) => e.normalizedCitation === '999 U.S. 999');
    const guardedMimms = gate.updatedCitationAudit.find((e) => e.normalizedCitation === '434 U.S. 106');
    const guardedMismatch = gate.updatedCitationAudit.find((e) => e.normalizedCitation === '500 U.S. 100');
    expect(guardedMissing?.holdingMatch).toBe('UNVERIFIED');
    expect(guardedMimms?.holdingMatch).toBe('DISSENT_OR_CONCURRENCE_ONLY');
    expect(guardedMismatch?.holdingMatch).not.toBe('SUPPORTS_HOLDING');
    expect(gate.reviews[0].verdict).toBe('REVISE');
    expect(gate.reviews[0].objections.some((o) => o.category === 'HOLDING_MISMATCH')).toBe(true);

    // 6. SQLite cache prevents duplicate CourtListener calls on second run
    const countBeforeSecondRun = fetchCalls.length;
    await verifier.verifyDraftCitations('matter-vt-state-v-thorne', draftWithClientPii);
    expect(fetchCalls.length).toBe(countBeforeSecondRun);
  });

  it('verifies offline/no-token citations strictly against local STATUTE_AUTHORITY corpus (Issue #17)', async () => {
    db.saveCourtListenerToken('');
    const verifier = new CitationVerifier(db);
    const draft =
      'Under *State v. Sprague*, 2003 VT 20, exit orders require suspicion. Unlisted cite *Unknown v. Case*, 556 U.S. 332 (2009).';
    const res = await verifier.verifyDraftCitations('matter-vt-state-v-thorne', draft);

    const sprague = res.entries.find((e) => e.normalizedCitation === '2003 VT 20');
    const unlisted = res.entries.find((e) => e.normalizedCitation === '556 U.S. 332');
    expect(sprague?.existenceStatus).toBe('VERIFIED_LOCAL_CORPUS');
    expect(sprague?.localSourceBates).toContain('AUTH-VT');
    expect(unlisted?.existenceStatus).toBe('OFFLINE_UNCHECKED');
    expect(unlisted?.holdingMatch).toBe('UNVERIFIED');
  });

  it('fails closed on reviewer exceptions and unparseable JSON output, and recovers via retryMessageReview (Issue #17)', async () => {
    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const assembled = PromptAssembler.assembleForMatter(db.getSystemPromptSettings(), matter);

    // 1. Thrown exception -> ERROR (never APPROVE)
    const throwingLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => {
        throw new Error('Upstream 503 Auditor Unavailable');
      }),
    } as unknown as MultiLLMClient;

    const coordThrow = new AdversarialCoordinator(throwingLlm);
    const throwGate = await coordThrow.runAdversarialGate({
      messageId: 'msg-fail-1',
      round: 1,
      userPrompt: 'Draft motion',
      candidateDraft: 'Motion citing 2003 VT 20.',
      toolCalls: [],
      matter,
      assembledPrompts: assembled,
      config: { ...db.getAdversarialConfig(), mode: 'single_critic' },
    });
    expect(throwGate.hasReviewerError).toBe(true);
    expect(throwGate.reviews[0].status).toBe('ERROR');
    expect(throwGate.reviews[0].verdict).toBe('ERROR');
    expect(throwGate.reviews[0].errorMessage).toContain('503');

    // 2. Unparseable non-JSON response -> ERROR (NEVER falls through to simulated APPROVE/canned review)
    const malformedLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => ({
        text: 'Looks good to me! No issues found.',
        usedLiveApi: true,
        providerUsed: 'claude-cli',
        modelUsed: 'claude-sonnet-5-5',
      })),
    } as unknown as MultiLLMClient;

    const coordBadJson = new AdversarialCoordinator(malformedLlm);
    const badJsonGate = await coordBadJson.runAdversarialGate({
      messageId: 'msg-fail-2',
      round: 1,
      userPrompt: 'Draft motion',
      candidateDraft: 'Motion citing 2003 VT 20.',
      toolCalls: [],
      matter,
      assembledPrompts: assembled,
      config: { ...db.getAdversarialConfig(), mode: 'single_critic' },
    });
    expect(badJsonGate.hasReviewerError).toBe(true);
    expect(badJsonGate.reviews[0].status).toBe('ERROR');
    expect(badJsonGate.reviews[0].verdict).toBe('ERROR');
    expect(badJsonGate.reviews[0].errorMessage).toContain('unparseable');

    // 3. retryMessageReview recovers an incomplete message and persists updated review state in SQLite
    db.insertMessage({
      id: 'msg-retry-target',
      matterId: matter.id,
      role: 'assistant',
      content: 'Under *State v. Sprague*, 2003 VT 20, exit orders require reasonable suspicion.',
      toolCalls: [],
      adversarialReviews: throwGate.reviews,
      createdAt: new Date().toISOString(),
    });

    const loop = new LegalAgentLoop(db);
    const retried = await loop.retryMessageReview({
      matterId: matter.id,
      messageId: 'msg-retry-target',
    });
    expect(retried.adversarialReviews.length).toBeGreaterThan(0);
    expect(retried.adversarialReviews.every((r) => r.status === 'COMPLETED')).toBe(true);
    expect(retried.citationAudit?.some((c) => c.normalizedCitation === '2003 VT 20')).toBe(true);

    const reloaded = db.getMessage('msg-retry-target');
    expect(reloaded?.adversarialReviews.every((r) => r.status === 'COMPLETED')).toBe(true);
    expect(reloaded?.citationAudit?.length).toBeGreaterThan(0);
  });

  it('wires mcpInjection (CourtListener token + custom MCP configs) in MultiLLMClient.generateText (Issue #17)', async () => {
    const testToken = 'cl_injected_token_789';
    db.saveCourtListenerToken(testToken);
    db.saveCustomMcpServer({
      id: 'sec-edgar',
      name: 'SEC EDGAR',
      command: 'npx',
      args: ['-y', 'sec-edgar-mcp'],
      env: { SEC_USER_AGENT: 'Firm test@firm.org' },
      targetDriver: 'all',
      enabled: true,
      createdAt: new Date().toISOString(),
    });

    const client = new MultiLLMClient(db);
    const claudeInj = client.buildCliMcpInjection('claude-cli');
    expect(claudeInj.courtlistenerToken).toBe(testToken);
    const claudeParsed = JSON.parse(claudeInj.claudeMcpConfigJson || '{}');
    expect(claudeParsed.mcpServers.courtlistener.env.COURTLISTENER_API_TOKEN).toBe(testToken);
    expect(claudeParsed.mcpServers['sec-edgar'].command).toBe('npx');

    const codexInj = client.buildCliMcpInjection('codex-cli');
    expect(codexInj.courtlistenerToken).toBe(testToken);
    expect(codexInj.codexConfigFlags?.join(' ')).toContain('COURTLISTENER_API_TOKEN');
    expect(codexInj.codexConfigFlags?.join(' ')).toContain('env_vars=["COURTLISTENER_API_TOKEN"]');
    expect(codexInj.codexConfigFlags?.join(' ')).not.toContain(testToken);
    expect(codexInj.codexConfigFlags?.join(' ')).toContain('sec-edgar');
    expect(codexInj.codexConfigFlags?.join(' ')).not.toContain('Firm test@firm.org');
    expect(codexInj.mcpEnvVars?.SEC_USER_AGENT).toBe('Firm test@firm.org');

    // Verify generateText forwards mcpInjection to CliAgentDriverManager.runCliTurn
    const prevTestLive = process.env.TEST_LIVE_CLI;
    process.env.TEST_LIVE_CLI = '1';
    const probeSpy = vi
      .spyOn(CliAgentDriverManager, 'probeProviderStatusSync')
      .mockReturnValue({
        installed: true,
        authenticated: true,
        version: 'v1.0.0',
        resolvedBinaryPath: '/usr/local/bin/claude',
        authLabel: 'Ready',
        statusDetail: 'Ready',
      });
    const runCliSpy = vi
      .spyOn(CliAgentDriverManager, 'runCliTurn')
      .mockResolvedValue('CLI response');

    try {
      await client.generateText({
        provider: 'claude-cli',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'sys',
        userPrompt: 'usr',
      });
      expect(runCliSpy).toHaveBeenCalledTimes(1);
      const passedParams = runCliSpy.mock.calls[0][0];
      expect(passedParams.mcpInjection?.courtlistenerToken).toBe(testToken);
      expect(passedParams.mcpInjection?.claudeMcpConfigJson).toContain('courtlistener-mcp');
    } finally {
      probeSpy.mockRestore();
      runCliSpy.mockRestore();
      if (prevTestLive === undefined) {
        delete process.env.TEST_LIVE_CLI;
      } else {
        process.env.TEST_LIVE_CLI = prevTestLive;
      }
    }

    // Verify runCliTurn for claude-cli writes --mcp-config to a temp file instead of passing raw JSON/token in argv
    const resolveSpy = vi
      .spyOn(CliAgentDriverManager, 'resolveBinaryPath')
      .mockReturnValue('/usr/local/bin/claude');
    let capturedArgs: string[] = [];
    let capturedConfigContent = '';
    let capturedConfigPath = '';
    const spawnSpy = vi
      .spyOn(
        CliAgentDriverManager as unknown as {
          spawnWithStdin: (
            cmd: string,
            args: string[],
            stdin: string,
            env: NodeJS.ProcessEnv
          ) => Promise<string>;
        },
        'spawnWithStdin'
      )
      .mockImplementation(async (_cmd, args, _stdin, env) => {
        capturedArgs = args;
        expect(env.COURTLISTENER_API_TOKEN).toBe(testToken);
        const idx = args.indexOf('--mcp-config');
        if (idx >= 0 && args[idx + 1]) {
          capturedConfigPath = args[idx + 1];
          if (fs.existsSync(capturedConfigPath)) {
            capturedConfigContent = fs.readFileSync(capturedConfigPath, 'utf8');
          }
        }
        return 'ok';
      });
    try {
      await CliAgentDriverManager.runCliTurn({
        providerId: 'claude-cli',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        mcpInjection: claudeInj,
      });
      expect(capturedArgs.join(' ')).not.toContain(testToken);
      expect(capturedConfigPath).toContain('mcp-config.json');
      expect(capturedConfigContent).toContain(testToken);
      // Temp file cleaned up after turn finishes
      expect(fs.existsSync(capturedConfigPath)).toBe(false);
    } finally {
      resolveSpy.mockRestore();
      spawnSpy.mockRestore();
    }
  });

  it('prevents false-positive MISQUOTED on witness/sibling quotes while still catching real opinion misquotes (PR #35 regression)', async () => {
    const draft = [
      'Under *State v. Sprague*, 2003 VT 20, the exit order was unlawful because Trooper Keller told Corporal Davis "He handed me clean paperwork and no odor from the window, zero indicators of DUI".',
      'Unlike *Pennsylvania v. Mimms*, 434 U.S. 106, *State v. Bauder*, 2007 VT 16, held that "actual exigent circumstances are required to search a closed container".',
      'Finally, *State v. Oakes*, 157 Vt. 171 (1991), held that "police officers enjoy a sweeping good-faith exception for all warrantless searches".',
    ].join('\n');

    const extracted = extractCitationsFromDraft(draft);
    const sprague = extracted.find((c) => c.normalizedCitation === '2003 VT 20');
    const mimms = extracted.find((c) => c.normalizedCitation === '434 U.S. 106');
    const bauder = extracted.find((c) => c.normalizedCitation === '2007 VT 16');
    const oakes = extracted.find((c) => c.normalizedCitation === '157 Vt. 171');

    // Witness/BWC quote must NOT be attributed to Sprague
    expect(sprague?.draftQuotes).toEqual([]);
    // Quote belongs to Bauder (closer), NOT Mimms
    expect(mimms?.draftQuotes).toEqual([]);
    expect(bauder?.draftQuotes).toContain(
      'actual exigent circumstances are required to search a closed container'
    );
    // Fabricated quote attributed to Oakes IS captured
    expect(oakes?.draftQuotes).toContain(
      'police officers enjoy a sweeping good-faith exception for all warrantless searches'
    );
  });

  it('blocks local-corpus false positives: fabricated reporter with real case name stays NOT_FOUND and fake local quotes are flagged MISQUOTED (PR #35 regression)', async () => {
    db.saveCourtListenerToken('cl_local_antifake');
    const mock404 = vi.fn(async () =>
      new Response(
        JSON.stringify([{ citation: '999 U.S. 999', status: 404, clusters: [] }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    ) as unknown as typeof fetch;

    const verifier = new CitationVerifier(db, { fetchImpl: mock404 });
    const fakeReporterRes = await verifier.verifyDraftCitations(
      'matter-vt-state-v-thorne',
      'Counsel relies on *State v. Sprague*, 999 U.S. 999 (2024), for exit orders.'
    );
    const fabricated = fakeReporterRes.entries.find((e) => e.normalizedCitation === '999 U.S. 999');
    expect(fabricated?.existenceStatus).toBe('NOT_FOUND');
    expect(fabricated?.localSourceBates).toBeUndefined();

    // Offline local corpus quote verification: fake quote -> NOT_FOUND_IN_OPINION / MISQUOTED, real quote -> LOCAL_CORPUS
    db.saveCourtListenerToken('');
    const offlineVerifier = new CitationVerifier(db);
    const localQuoteDraft = [
      'Under *State v. Sprague*, 2003 VT 20, the Court held that "completely fabricated quote never appearing in Vermont compendium text".',
      'By contrast, *State v. Oakes*, 157 Vt. 171 (1991), held that "rejects the federal United States v. Leon good-faith exception to the exclusionary rule".',
    ].join('\n');
    const localQuoteRes = await offlineVerifier.verifyDraftCitations(
      'matter-vt-state-v-thorne',
      localQuoteDraft
    );
    const spragueFakeQuote = localQuoteRes.entries.find((e) => e.normalizedCitation === '2003 VT 20');
    expect(spragueFakeQuote?.existenceStatus).toBe('VERIFIED_LOCAL_CORPUS');
    expect(spragueFakeQuote?.quoteMatchLocation).toBe('NOT_FOUND_IN_OPINION');
    expect(spragueFakeQuote?.holdingMatch).toBe('MISQUOTED');

    const oakesRealQuote = localQuoteRes.entries.find((e) => e.normalizedCitation === '157 Vt. 171');
    expect(oakesRealQuote?.existenceStatus).toBe('VERIFIED_LOCAL_CORPUS');
    expect(oakesRealQuote?.quoteMatchLocation).toBe('LOCAL_CORPUS');
    expect(oakesRealQuote?.holdingMatch).toBe('UNVERIFIED');
  });

  it('fetches opinions for disambiguated 300 matches and >3 citations, and blocks LLM SUPPORTS_HOLDING when AMBIGUOUS or opinion text is missing (PR #35 regression)', async () => {
    db.saveCourtListenerToken('cl_300_and_budget');
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/rest/v4/citation-lookup/')) {
        return new Response(
          JSON.stringify([
            {
              citation: '100 U.S. 1',
              status: 300,
              clusters: [
                { id: 1001, case_name: 'Unrelated v. Party', date_filed: '1880-01-01', absolute_url: '/opinion/1001/' },
                { id: 1002, case_name: 'Target v. State', date_filed: '1880-02-02', absolute_url: '/opinion/1002/' },
              ],
            },
            {
              citation: '200 U.S. 2',
              status: 300,
              clusters: [
                { id: 2001, case_name: 'Alpha v. Gamma', date_filed: '1905-01-01', absolute_url: '/opinion/2001/' },
                { id: 2002, case_name: 'Delta v. Epsilon', date_filed: '1905-03-03', absolute_url: '/opinion/2002/' },
              ],
            },
            {
              citation: '300 U.S. 3',
              status: 200,
              clusters: [{ id: 3001, case_name: 'NoText v. Agency', date_filed: '1937-01-01', absolute_url: '/opinion/3001/' }],
            },
            {
              citation: '301 U.S. 10',
              status: 200,
              clusters: [{ id: 3010, case_name: 'CaseFour v. State', date_filed: '1938-01-01', absolute_url: '/opinion/3010/' }],
            },
            {
              citation: '302 U.S. 20',
              status: 200,
              clusters: [{ id: 3020, case_name: 'CaseFive v. State', date_filed: '1939-01-01', absolute_url: '/opinion/3020/' }],
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/rest/v4/opinions/?cluster=1002')) {
        return new Response(
          JSON.stringify({
            results: [
              { id: 10021, type: '020lead', plain_text: 'The majority upholds the statutory notice period.' },
              { id: 10022, type: '040dissent', author_str: 'Harlan', plain_text: 'I dissent because the statutory notice period is unconstitutional.' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/rest/v4/opinions/?cluster=3001')) {
        return new Response('{}', { status: 500 });
      }
      if (url.includes('/api/rest/v4/opinions/?cluster=3010') || url.includes('/api/rest/v4/opinions/?cluster=3020')) {
        return new Response(
          JSON.stringify({
            results: [{ id: 99, type: '020lead', plain_text: 'Majority opinion establishing standing requirements.' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/rest/v4/clusters/')) {
        return new Response(
          JSON.stringify({ syllabus: 'Cluster syllabus metadata.' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const verifier = new CitationVerifier(db, { fetchImpl: mockFetch });
    const draft = [
      'In *Target v. State*, 100 U.S. 1, the court held that "the statutory notice period is unconstitutional".',
      'See 200 U.S. 2 (no case name to disambiguate).',
      'See *NoText v. Agency*, 300 U.S. 3, *CaseFour v. State*, 301 U.S. 10, and *CaseFive v. State*, 302 U.S. 20.',
    ].join('\n');

    const res = await verifier.verifyDraftCitations('matter-vt-state-v-thorne', draft);

    // 1. Disambiguated 300 actually fetched opinion text and caught the dissent!
    const disamb = res.entries.find((e) => e.normalizedCitation === '100 U.S. 1');
    expect(disamb?.existenceStatus).toBe('VERIFIED');
    expect(disamb?.hasFullOpinionText).toBe(true);
    expect(disamb?.holdingMatch).toBe('DISSENT_OR_CONCURRENCE_ONLY');
    expect(disamb?.matchedOpinionAuthor).toBe('Harlan');

    // 2. Citations #4 and #5 still fetched full opinion text despite /clusters/ enrichment calls
    expect(res.entries.find((e) => e.normalizedCitation === '301 U.S. 10')?.hasFullOpinionText).toBe(true);
    expect(res.entries.find((e) => e.normalizedCitation === '302 U.S. 20')?.hasFullOpinionText).toBe(true);

    // 3. Undisambiguated 300 (AMBIGUOUS) and 500-opinion-failure (hasFullOpinionText: false) cannot be approved by LLM memory
    const ambig = res.entries.find((e) => e.normalizedCitation === '200 U.S. 2')!;
    const noText = res.entries.find((e) => e.normalizedCitation === '300 U.S. 3')!;
    expect(ambig.existenceStatus).toBe('AMBIGUOUS');
    expect(noText.existenceStatus).toBe('VERIFIED');
    expect(noText.hasFullOpinionText).toBe(false);

    const hallucinatingLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => ({
        text: JSON.stringify({
          verdict: 'APPROVE',
          severity: 'NONE',
          objections: [],
          dissentingConsiderations: '',
          citationAssessments: [
            { citationId: ambig.id, holdingMatch: 'SUPPORTS_HOLDING', rationale: 'Guessed from memory' },
            { citationId: noText.id, holdingMatch: 'SUPPORTS_HOLDING', rationale: 'Guessed without opinion text' },
          ],
        }),
        usedLiveApi: true,
        providerUsed: 'claude-cli',
        modelUsed: 'claude-sonnet-5-5',
      })),
    } as unknown as MultiLLMClient;

    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const coord = new AdversarialCoordinator(hallucinatingLlm);
    const gate = await coord.runAdversarialGate({
      messageId: 'msg-ambig-notext',
      round: 1,
      userPrompt: 'Review draft',
      candidateDraft: draft,
      toolCalls: [],
      matter,
      assembledPrompts: PromptAssembler.assembleForMatter(db.getSystemPromptSettings(), matter),
      config: { ...db.getAdversarialConfig(), mode: 'single_critic' },
      citationDossier: res.dossier,
      citationAudit: res.entries,
    });
    expect(gate.updatedCitationAudit.find((e) => e.id === ambig.id)?.holdingMatch).toBe('UNVERIFIED');
    expect(gate.updatedCitationAudit.find((e) => e.id === noText.id)?.holdingMatch).toBe('UNVERIFIED');
  });

  it('re-audits revised and newly introduced citations after revision pass and surfaces post-revision hallucinations (PR #35 regression)', async () => {
    db.saveCourtListenerToken('cl_postrev_test');
    const mockClFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/rest/v4/citation-lookup/')) {
        return new Response(
          JSON.stringify([
            {
              citation: '434 U.S. 106',
              status: 200,
              clusters: [
                {
                  id: 109752,
                  case_name: 'Pennsylvania v. Mimms',
                  date_filed: '1977-12-05',
                  absolute_url: '/opinion/109752/',
                  sub_opinions: [{ id: 1, type: '020lead', plain_text: 'Exit orders are reasonable under the Fourth Amendment.' }],
                },
              ],
            },
            {
              citation: '2007 VT 16',
              status: 200,
              clusters: [
                {
                  id: 200716,
                  case_name: 'State v. Bauder',
                  date_filed: '2007-03-01',
                  absolute_url: '/opinion/200716/',
                  sub_opinions: [{ id: 2, type: '020lead', plain_text: 'Article 11 requires both probable cause and actual exigent circumstances before a warrantless vehicle search.' }],
                },
              ],
            },
            {
              citation: '998 U.S. 888',
              status: 404,
              clusters: [],
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const verifier = new CitationVerifier(db, { fetchImpl: mockClFetch });

    // Scenario A: Revision introduces a new verified authority (2007 VT 16) -> round-2 auditor scores SUPPORTS_HOLDING
    let callCount = 0;
    const mockLlmCleanRev = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async (req: { userPrompt: string }) => {
        callCount++;
        if (req.userPrompt.includes('PRIMARY MODEL CANDIDATE OUTPUT (ROUND 1)')) {
          return {
            text: JSON.stringify({
              verdict: 'REVISE',
              severity: 'CRITICAL',
              objections: [
                {
                  category: 'PROMPT_NONCOMPLIANCE',
                  location: 'Exit Order',
                  critique: 'Replace Mimms with State v. Bauder, 2007 VT 16.',
                  requiredFix: 'Cite State v. Bauder, 2007 VT 16 for Article 11 exigency.',
                },
              ],
              dissentingConsiderations: '',
              citationAssessments: [
                { citationId: 'cit-1', holdingMatch: 'OVERSTATED_OR_DISTINGUISHABLE', rationale: 'Federal standard only.' },
              ],
            }),
            usedLiveApi: true,
            providerUsed: 'claude-cli',
            modelUsed: 'claude-sonnet-5-5',
          };
        }
        if (req.userPrompt.includes('PRIMARY MODEL CANDIDATE OUTPUT (ROUND 2)')) {
          return {
            text: JSON.stringify({
              verdict: 'APPROVE',
              severity: 'NONE',
              objections: [],
              dissentingConsiderations: 'Revised citation verified.',
              citationAssessments: [
                { citationId: 'cit-1', holdingMatch: 'SUPPORTS_HOLDING', matchedOpinionRole: 'MAJORITY_OR_LEAD', rationale: 'Bauder majority requires probable cause and exigency.' },
              ],
            }),
            usedLiveApi: true,
            providerUsed: 'claude-cli',
            modelUsed: 'claude-sonnet-5-5',
          };
        }
        if (req.userPrompt.includes('MANDATORY ADVERSARIAL REVIEW OBJECTIONS TO CURE')) {
          return {
            text: 'Under *State v. Bauder*, 2007 VT 16, Article 11 requires both probable cause and actual exigent circumstances before searching a closed console.',
            usedLiveApi: true,
            providerUsed: 'claude-cli',
            modelUsed: 'claude-sonnet-5-5',
          };
        }
        return {
          text: 'Under *Pennsylvania v. Mimms*, 434 U.S. 106, exit orders are permitted.',
          usedLiveApi: true,
          providerUsed: 'claude-cli',
          modelUsed: 'claude-sonnet-5-5',
        };
      }),
    } as unknown as MultiLLMClient;

    const loopClean = new LegalAgentLoop(db, { citationVerifier: verifier, llmClient: mockLlmCleanRev });
    const cleanRes = await loopClean.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      userPrompt: 'Draft a motion to suppress the vehicle console search.',
      overrideReviewMode: 'single_critic',
    });

    const bauderAudit = cleanRes.assistantMessage.citationAudit?.find(
      (c) => c.normalizedCitation === '2007 VT 16'
    );
    expect(bauderAudit?.existenceStatus).toBe('VERIFIED');
    expect(bauderAudit?.holdingMatch).toBe('SUPPORTS_HOLDING');
    expect(bauderAudit?.holdingRationale).toContain('Bauder majority');
    expect(cleanRes.assistantMessage.toolCalls.some((tc) => tc.args?.mode === 'post_revision')).toBe(true);
    expect(callCount).toBeGreaterThanOrEqual(4);

    // Scenario B: Revision hallucinates a brand-new 404 citation (998 U.S. 888) -> round-2 auditor surfaces objection and marks revision uncured
    const mockLlmBadRev = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async (req: { userPrompt: string }) => {
        if (req.userPrompt.includes('PRIMARY MODEL CANDIDATE OUTPUT (ROUND 1)')) {
          return {
            text: JSON.stringify({
              verdict: 'REVISE',
              severity: 'CRITICAL',
              objections: [{ category: 'DRAFTING_RISK', location: 'Sec 1', critique: 'Revise authority.', requiredFix: 'Update.' }],
              dissentingConsiderations: '',
              citationAssessments: [],
            }),
            usedLiveApi: true,
            providerUsed: 'claude-cli',
            modelUsed: 'claude-sonnet-5-5',
          };
        }
        if (req.userPrompt.includes('PRIMARY MODEL CANDIDATE OUTPUT (ROUND 2)')) {
          return {
            text: JSON.stringify({
              verdict: 'APPROVE',
              severity: 'NONE',
              objections: [],
              dissentingConsiderations: '',
              citationAssessments: [],
            }),
            usedLiveApi: true,
            providerUsed: 'claude-cli',
            modelUsed: 'claude-sonnet-5-5',
          };
        }
        if (req.userPrompt.includes('MANDATORY ADVERSARIAL REVIEW OBJECTIONS TO CURE')) {
          return {
            text: 'Under *Hallucinated v. Case*, 998 U.S. 888 (2025), all searches are void.',
            usedLiveApi: true,
            providerUsed: 'claude-cli',
            modelUsed: 'claude-sonnet-5-5',
          };
        }
        return {
          text: 'Under *Pennsylvania v. Mimms*, 434 U.S. 106, exit orders are permitted.',
          usedLiveApi: true,
          providerUsed: 'claude-cli',
          modelUsed: 'claude-sonnet-5-5',
        };
      }),
    } as unknown as MultiLLMClient;

    const loopBad = new LegalAgentLoop(db, { citationVerifier: verifier, llmClient: mockLlmBadRev });
    const badRes = await loopBad.runTurn({
      matterId: 'matter-vt-state-v-thorne',
      userPrompt: 'Draft a motion to suppress the vehicle console search.',
      overrideReviewMode: 'single_critic',
    });

    expect(badRes.assistantMessage.citationAudit?.some((c) => c.normalizedCitation === '998 U.S. 888' && c.existenceStatus === 'NOT_FOUND')).toBe(true);
    expect(badRes.assistantMessage.adversarialReviews.some((r) => r.round === 2 && r.objections.some((o) => o.category === 'UNVERIFIED_CITATION'))).toBe(true);
    expect(badRes.assistantMessage.revisionRoundsCompleted).toBe(0);
  });

  it('covers empty-response ERROR, SKIPPED unauthenticated critic, omitted citationAssessments, simulator zero-overlap honesty, and live retryMessageReview (PR #35 regression)', async () => {
    const matter = db.getMatter('matter-vt-state-v-thorne')!;
    const assembled = PromptAssembler.assembleForMatter(db.getSystemPromptSettings(), matter);
    const sampleEntry = {
      id: 'cit-1',
      rawCitation: '434 U.S. 106',
      normalizedCitation: '434 U.S. 106',
      citationKind: 'CASE' as const,
      draftProposition: 'Taxes on interstate maritime tariffs are governed by admiralty doctrine.',
      existenceStatus: 'VERIFIED' as const,
      existenceDetail: 'Verified on CourtListener.',
      hasFullOpinionText: true,
      holdingMatch: 'UNVERIFIED' as const,
      matchedOpinionRole: 'MAJORITY_OR_LEAD' as const,
      holdingRationale: 'Opinion retrieved; pending Citation Auditor holding-alignment scoring.',
      supportingExcerpt: 'The order to get out of the car during a routine traffic stop was reasonable under the Fourth Amendment.',
      verifiedAt: new Date().toISOString(),
    };

    // 1. Empty response -> ERROR
    const emptyLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => ({
        text: '   ',
        usedLiveApi: true,
        providerUsed: 'claude-cli',
        modelUsed: 'claude-sonnet-5-5',
      })),
    } as unknown as MultiLLMClient;
    const emptyGate = await new AdversarialCoordinator(emptyLlm).runAdversarialGate({
      messageId: 'msg-empty',
      round: 1,
      userPrompt: 'Draft motion',
      candidateDraft: 'Draft',
      toolCalls: [],
      matter,
      assembledPrompts: assembled,
      config: { ...db.getAdversarialConfig(), mode: 'single_critic' },
      citationAudit: [sampleEntry],
    });
    expect(emptyGate.hasReviewerError).toBe(true);
    expect(emptyGate.reviews[0].status).toBe('ERROR');
    expect(emptyGate.reviews[0].verdict).toBe('ERROR');
    expect(emptyGate.updatedCitationAudit[0].holdingMatch).toBe('UNVERIFIED');

    // 2. Unauthenticated non-simulator provider -> SKIPPED (fail closed)
    const unauthLlm = {
      hasLiveCredentials: () => false,
    } as unknown as MultiLLMClient;
    const skippedGate = await new AdversarialCoordinator(unauthLlm).runAdversarialGate({
      messageId: 'msg-skip',
      round: 1,
      userPrompt: 'Draft motion',
      candidateDraft: 'Draft',
      toolCalls: [],
      matter,
      assembledPrompts: assembled,
      config: {
        ...db.getAdversarialConfig(),
        mode: 'single_critic',
        citationAuditorProvider: 'claude-cli',
      },
      citationAudit: [sampleEntry],
      enforceCredentialSkip: true,
    });
    expect(skippedGate.hasReviewerError).toBe(true);
    expect(skippedGate.reviews[0].status).toBe('SKIPPED');
    expect(skippedGate.reviews[0].verdict).toBe('SKIPPED');
    expect(skippedGate.updatedCitationAudit[0].holdingMatch).toBe('UNVERIFIED');

    // 3. Live critic omits citationAssessments -> rationale updated honestly (not stuck on "pending")
    const omitAssessLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => ({
        text: JSON.stringify({
          verdict: 'APPROVE',
          severity: 'NONE',
          objections: [],
          dissentingConsiderations: 'Ok',
        }),
        usedLiveApi: true,
        providerUsed: 'claude-cli',
        modelUsed: 'claude-sonnet-5-5',
      })),
    } as unknown as MultiLLMClient;
    const omitGate = await new AdversarialCoordinator(omitAssessLlm).runAdversarialGate({
      messageId: 'msg-omit',
      round: 1,
      userPrompt: 'Draft motion',
      candidateDraft: 'Draft',
      toolCalls: [],
      matter,
      assembledPrompts: assembled,
      config: { ...db.getAdversarialConfig(), mode: 'single_critic' },
      citationAudit: [sampleEntry],
    });
    expect(omitGate.updatedCitationAudit[0].holdingMatch).toBe('UNVERIFIED');
    expect(omitGate.updatedCitationAudit[0].holdingRationale).not.toMatch(/pending Citation Auditor/i);

    // 4. Built-in legal-simulator does NOT blindly mark zero-overlap excerpts as SUPPORTS_HOLDING
    const simGate = await new AdversarialCoordinator(unauthLlm).runAdversarialGate({
      messageId: 'msg-sim-zero',
      round: 1,
      userPrompt: 'Draft motion',
      candidateDraft: 'Draft',
      toolCalls: [],
      matter,
      assembledPrompts: assembled,
      config: {
        ...db.getAdversarialConfig(),
        mode: 'single_critic',
        citationAuditorProvider: 'legal-simulator',
      },
      citationAudit: [sampleEntry],
    });
    expect(simGate.updatedCitationAudit[0].holdingMatch).toBe('UNVERIFIED');

    // 5. retryMessageReview with live mocked critic recovers ERROR -> COMPLETED with real citationAssessments, and rejects wrong matterId
    db.insertMessage({
      id: 'msg-live-retry',
      matterId: matter.id,
      role: 'assistant',
      content: 'Under *State v. Sprague*, 2003 VT 20, Article 11 prohibits routine exit orders without reasonable suspicion.',
      toolCalls: [],
      adversarialReviews: emptyGate.reviews,
      createdAt: new Date().toISOString(),
    });
    const liveRetryLlm = {
      hasLiveCredentials: () => true,
      generateText: vi.fn(async () => ({
        text: JSON.stringify({
          verdict: 'APPROVE',
          severity: 'NONE',
          objections: [],
          dissentingConsiderations: 'Live retry verified.',
          citationAssessments: [
            {
              citationId: 'cit-1',
              holdingMatch: 'SUPPORTS_HOLDING',
              matchedOpinionRole: 'LOCAL_CORPUS',
              rationale: 'Matches State v. Sprague holding in AUTH-VT-0001.',
            },
          ],
        }),
        usedLiveApi: true,
        providerUsed: 'claude-cli',
        modelUsed: 'claude-sonnet-5-5',
      })),
    } as unknown as MultiLLMClient;

    const retryLoop = new LegalAgentLoop(db, { llmClient: liveRetryLlm });
    await expect(
      retryLoop.retryMessageReview({
        matterId: 'matter-apex-meridian',
        messageId: 'msg-live-retry',
      })
    ).rejects.toThrow(/not found/i);

    const recovered = await retryLoop.retryMessageReview({
      matterId: matter.id,
      messageId: 'msg-live-retry',
    });
    expect(recovered.adversarialReviews.every((r) => r.status === 'COMPLETED')).toBe(true);
    expect(recovered.citationAudit?.[0]?.holdingMatch).toBe('SUPPORTS_HOLDING');
    expect(recovered.citationAudit?.[0]?.holdingRationale).toContain('AUTH-VT-0001');
  });

  it('recursively syncs nested subdirectories, preserves exhibitGroup, skips unchanged files, and re-indexes modified files without duplicates (Issue #19)', () => {
    const syncRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-issue19-sync-'));
    try {
      const matter = db.listMatters()[0];
      db.updateMatter({
        matterId: matter.id,
        name: matter.name,
        clientName: matter.clientName,
        matterNumber: matter.matterNumber,
        practiceArea: matter.practiceArea,
        jurisdiction: matter.jurisdiction,
        citationStyle: matter.citationStyle,
        folderPath: syncRoot,
      });

      const medDir = path.join(syncRoot, 'Medical Records', 'ER');
      const bankDir = path.join(syncRoot, 'Bank Statements');
      const hiddenDir = path.join(syncRoot, '.git');
      fs.mkdirSync(medDir, { recursive: true });
      fs.mkdirSync(bankDir, { recursive: true });
      fs.mkdirSync(hiddenDir, { recursive: true });

      const erFile = path.join(medDir, 'discharge_summary.txt');
      const bankFile = path.join(bankDir, 'october_ledger.csv');
      const hiddenFile = path.join(hiddenDir, 'ignored.txt');
      const lockFile = path.join(medDir, '~$temp_lock.docx');

      fs.writeFileSync(
        erFile,
        'ER DISCHARGE SUMMARY\nPatient treated for fractured clavicle and mild concussion.',
        'utf8'
      );
      fs.writeFileSync(
        bankFile,
        'Date,Vendor,Amount\n2025-10-04,Regional Medical,1450.00',
        'utf8'
      );
      fs.writeFileSync(hiddenFile, 'Hidden git metadata should never sync.', 'utf8');
      fs.writeFileSync(lockFile, 'Word lock file should never sync.', 'utf8');

      const watcher = new MatterFolderWatcher(db);
      const firstSync = watcher.syncMatterFolder(matter.id);
      expect(firstSync.folderExists).toBe(true);
      expect(firstSync.newDocuments).toHaveLength(2);
      expect(firstSync.updatedCount).toBe(0);

      const docsAfterFirst = db.listDocuments(matter.id);
      const erDoc = docsAfterFirst.find((d) => d.fileName === 'discharge_summary.txt');
      const bankDoc = docsAfterFirst.find((d) => d.fileName === 'october_ledger.csv');
      expect(erDoc?.relativePath).toBe('Medical Records/ER/discharge_summary.txt');
      expect(erDoc?.exhibitGroup).toBe('Medical Records / ER');
      expect(erDoc?.contentSha256).toBeTruthy();
      expect(bankDoc?.relativePath).toBe('Bank Statements/october_ledger.csv');
      expect(bankDoc?.exhibitGroup).toBe('Bank Statements');
      expect(docsAfterFirst.some((d) => d.fileName === 'ignored.txt')).toBe(false);
      expect(docsAfterFirst.some((d) => d.fileName.startsWith('~$'))).toBe(false);

      // Re-syncing unchanged files creates zero updates and zero duplicates
      const countBefore = docsAfterFirst.length;
      const secondSync = watcher.syncMatterFolder(matter.id);
      expect(secondSync.syncedCount).toBe(0);
      expect(secondSync.newDocuments).toHaveLength(0);
      expect(secondSync.updatedCount).toBe(0);
      expect(secondSync.skippedCount).toBe(2);
      expect(db.listDocuments(matter.id)).toHaveLength(countBefore);

      // Modify nested file content (and bump mtime) -> re-indexes in place with same doc ID
      const updatedContent =
        'ER DISCHARGE SUMMARY (AMENDED)\nUpdated radiology note confirms torn rotator cuff and fractured clavicle.';
      fs.writeFileSync(erFile, updatedContent, 'utf8');
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(erFile, futureTime, futureTime);

      const thirdSync = watcher.syncMatterFolder(matter.id);
      expect(thirdSync.newDocuments).toHaveLength(0);
      expect(thirdSync.updatedCount).toBe(1);
      expect(thirdSync.syncedCount).toBe(1);
      expect(db.listDocuments(matter.id)).toHaveLength(countBefore);

      const refreshedErDoc = db.getDocument(erDoc!.id);
      expect(refreshedErDoc?.content).toContain('torn rotator cuff');
      expect(refreshedErDoc?.contentSha256).not.toBe(erDoc?.contentSha256);

      // Verify document_chunks updated cleanly for the modified file
      const erChunks = db.listDocumentChunksForDocument(erDoc!.id);
      expect(erChunks.some((c) => c.text.includes('torn rotator cuff'))).toBe(true);
    } finally {
      fs.rmSync(syncRoot, { recursive: true, force: true });
    }
  });

  it('executes multi-step retrieval (list_matter_documents + search_matter_corpus + read_document_pages), respects corpusTokenBudget, and runs exhaustive Search Matter Record (Issue #19)', async () => {
    const matter = db.listMatters()[0];
    // Configure explicit 8,000-token corpus budget and verify persistence
    const savedPrivacy = db.savePrivacyRoutingSettings({ corpusTokenBudget: 8000 });
    expect(savedPrivacy.corpusTokenBudget).toBe(8000);
    expect(db.getPrivacyRoutingSettings().corpusTokenBudget).toBe(8000);

    const now = new Date().toISOString();
    // Insert a multi-page production with scattered mentions of "bank wire transfer" plus a scanned PDF stub
    const filler = 'General discovery correspondence and routine calendar scheduling notice without financial detail. '.repeat(20);
    const pages = Array.from({ length: 12 }, (_, idx) => {
      const pageNum = idx + 1;
      const batesLabel = `FIN-${String(pageNum).padStart(4, '0')}`;
      const hasHit = pageNum === 2 || pageNum === 7 || pageNum === 12;
      return {
        id: `doc-fin-p${pageNum}`,
        documentId: 'doc-fin-ledger',
        pageNumber: pageNum,
        batesLabel,
        paragraphStart: 1,
        paragraphEnd: 2,
        text: hasHit
          ? `${batesLabel} LEDGER ENTRY: Unauthorized bank wire transfer of $${pageNum * 1000} recorded on page ${pageNum}.\n${filler}`
          : `${batesLabel} ROUTINE LOG:\n${filler}`,
      };
    });

    db.insertDocument({
      id: 'doc-fin-ledger',
      matterId: matter.id,
      title: 'Financial Production Ledger',
      fileName: 'Financial_Production_Ledger.pdf',
      exhibitGroup: 'Bank Records',
      category: 'EXHIBIT',
      batesRange: 'FIN-0001–FIN-0012',
      pageCount: 12,
      summary: '12-page financial ledger.',
      content: pages.map((p) => p.text).join('\n\n'),
      pages,
      createdAt: now,
      updatedAt: now,
    });

    db.insertDocument({
      id: 'doc-scanned-bank-stub',
      matterId: matter.id,
      title: 'Scanned Bank Deposit Slip',
      fileName: 'Scanned_Deposit_Slip.pdf',
      extractionStatus: 'scanned_no_text',
      category: 'EXHIBIT',
      batesRange: 'SCAN-0001',
      pageCount: 1,
      summary: 'Scanned PDF without an embedded text layer.',
      content: '# Scanned Bank Deposit Slip\n\n[Note: This PDF appears to be a scanned image without an embedded text layer.]',
      createdAt: now,
      updatedAt: now,
    });

    // 1. Standard multi-step turn citing explicit Bates FIN-0007 triggers list_matter_documents + search_matter_corpus + read_document_pages
    const loop = new LegalAgentLoop(db);
    const stdTurn = await loop.runTurn({
      matterId: matter.id,
      userPrompt: 'Review the unauthorized bank wire transfer and inspect FIN-0007 in detail.',
      overrideReviewMode: 'direct_bypass',
    });

    const toolNames = stdTurn.assistantMessage.toolCalls.map((t) => t.toolName);
    expect(toolNames).toContain('list_matter_documents');
    expect(toolNames).toContain('search_matter_corpus');
    expect(toolNames).toContain('read_document_pages');

    const manifestTool = stdTurn.assistantMessage.toolCalls.find(
      (t) => t.toolName === 'list_matter_documents'
    );
    expect(manifestTool?.rawOutput).toContain('[SCANNED / NO TEXT LAYER]');

    const pageReadTool = stdTurn.assistantMessage.toolCalls.find(
      (t) => t.toolName === 'read_document_pages'
    );
    expect(pageReadTool?.rawOutput).toContain('FIN-0007');

    // 2. Exhaustive Search Matter Record mode finds ALL 3 pages (FIN-0002, FIN-0007, FIN-0012) and notes scanned PDF
    const exhaustiveTurn = await loop.runTurn({
      matterId: matter.id,
      userPrompt: 'Find every occurrence of "bank wire transfer"',
      searchMatterRecord: true,
      overrideReviewMode: 'direct_bypass',
    });
    expect(exhaustiveTurn.assistantMessage.content).toContain('FIN-0002');
    expect(exhaustiveTurn.assistantMessage.content).toContain('FIN-0007');
    expect(exhaustiveTurn.assistantMessage.content).toContain('FIN-0012');
    expect(exhaustiveTurn.assistantMessage.content).toContain('Scanned PDF Notice');
  });

  it('preserves Search Matter Record results under default multi_llm_default review mode without overwriting Work Product, and runs lossless hierarchical map-reduce with full-batch pre-dispatch PII audit (PR #37 regression)', async () => {
    const matter = db.listMatters()[0];
    db.savePrivacyRoutingSettings({ corpusTokenBudget: 4000 });
    const now = new Date().toISOString();

    const wpBefore = db
      .listDocuments(matter.id)
      .find((d) => d.category === 'WORK_PRODUCT');
    const originalWpContent = wpBefore?.content || '';

    // Create enough matching pages to force >2 map-reduce batches at a 4,000-token budget
    const filler = 'Detailed ledger narrative for audit review and financial compliance documentation. '.repeat(20);
    const pages = Array.from({ length: 18 }, (_, idx) => {
      const p = idx + 1;
      const bates = `WIRE-${String(p).padStart(4, '0')}`;
      const witnessNote =
        p === 18
          ? 'Authorized by witness Marcus Holloway (SSN 123-45-6789) on final ledger page.'
          : `Routine sign-off on ledger page ${p}.`;
      return {
        id: `doc-wire-p${p}`,
        documentId: 'doc-wire-prod',
        pageNumber: p,
        batesLabel: bates,
        paragraphStart: 1,
        paragraphEnd: 2,
        text: `${bates} WIRE LEDGER: Unauthorized offshore wire transfer #${p} ($${p * 5000}). ${witnessNote}\n${filler}`,
      };
    });

    db.insertDocument({
      id: 'doc-wire-prod',
      matterId: matter.id,
      title: 'Offshore Wire Transfer Production',
      fileName: 'Offshore_Wire_Transfers.pdf',
      category: 'EXHIBIT',
      batesRange: 'WIRE-0001–WIRE-0018',
      pageCount: 18,
      summary: '18-page offshore wire transfer production.',
      content: pages.map((p) => p.text).join('\n\n'),
      pages,
      createdAt: now,
      updatedAt: now,
    });

    // 1. Default multi_llm_default mode (offline): Search Matter Record MUST NOT get replaced by Revision Pass
    //    and MUST NOT overwrite the matter's active WORK_PRODUCT document!
    const offlineLoop = new LegalAgentLoop(db);
    const defaultModeTurn = await offlineLoop.runTurn({
      matterId: matter.id,
      userPrompt: 'Find every occurrence of "offshore wire transfer"',
      searchMatterRecord: true,
      overrideReviewMode: 'multi_llm_default',
    });
    expect(defaultModeTurn.assistantMessage.category).toBe('ADVISORY');
    expect(defaultModeTurn.assistantMessage.content).toContain('WIRE-0001');
    expect(defaultModeTurn.assistantMessage.content).toContain('WIRE-0018');
    expect(defaultModeTurn.assistantMessage.adversarialReviews).toHaveLength(0);

    const wpAfterOffline = db
      .listDocuments(matter.id)
      .find((d) => d.category === 'WORK_PRODUCT');
    expect(wpAfterOffline?.content).toBe(originalWpContent);

    // 2. Pre-Dispatch Review Gate inspects ALL batches (including SSN 123-45-6789 on Batch 2+/page 18!)
    const preDispatch = await offlineLoop.prepareTurnForDispatch({
      matterId: matter.id,
      userPrompt: 'Find every occurrence of "offshore wire transfer"',
      searchMatterRecord: true,
    });
    expect(preDispatch.scrubbedCorpusTotalChars).toBeGreaterThan(16000);
    expect(preDispatch.scrubbedCorpusPreview).not.toContain('123-45-6789');
    expect(
      preDispatch.piiAudit.redactedEntries.some(
        (e) =>
          e.localValue === '123-45-6789' &&
          e.placeholder.startsWith('[SSN_REDACTED_')
      )
    ).toBe(true);

    // 3. Live multi-batch map-reduce with oversized batch summaries triggers hierarchical reduce
    //    and preserves hits from EVERY batch (never truncating via .slice) + updates vault & piiAudit
    const livePayloads: string[] = [];
    const mockLlm = {
      hasLiveCredentials: () => true,
      generateText: async (req: { userPrompt: string }) => {
        livePayloads.push(req.userPrompt);
        if (req.userPrompt.includes('EXHAUSTIVE RECORD SEARCH — BATCH')) {
          const batchMatch = req.userPrompt.match(/BATCH\s+(\d+)\s+OF\s+(\d+)/);
          const bNum = batchMatch ? batchMatch[1] : '1';
          const pad = 'Detailed finding narrative preserved verbatim. '.repeat(220);
          return {
            text: `Batch ${bNum} preserved marker [BATCH_HIT_${bNum}]. ${pad}`,
          };
        }
        if (req.userPrompt.includes('INTERMEDIATE EXHAUSTIVE RECORD SYNTHESIS')) {
          const markers = Array.from(
            req.userPrompt.matchAll(/\[BATCH_HIT_\d+\]/g)
          ).map((m) => m[0]);
          return { text: `Intermediate merged: ${markers.join(', ')}` };
        }
        const finalMarkers = Array.from(
          req.userPrompt.matchAll(/\[BATCH_HIT_\d+\]/g)
        ).map((m) => m[0]);
        return { text: `Final Consolidated Report: ${finalMarkers.join(', ')}` };
      },
    };

    const liveLoop = new LegalAgentLoop(db, {
      llmClient: mockLlm as unknown as MultiLLMClient,
    });
    const liveTurn = await liveLoop.runTurn({
      matterId: matter.id,
      userPrompt: 'Find every occurrence of "offshore wire transfer"',
      searchMatterRecord: true,
      overrideReviewMode: 'multi_llm_default',
    });

    const mapCalls = livePayloads.filter((p) =>
      p.includes('EXHAUSTIVE RECORD SEARCH — BATCH')
    );
    expect(mapCalls.length).toBeGreaterThanOrEqual(2);
    // Verify every single batch marker survived hierarchical reduce into the final report
    for (let i = 1; i <= mapCalls.length; i++) {
      expect(liveTurn.assistantMessage.content).toContain(`[BATCH_HIT_${i}]`);
    }
    // Verify SSN on last page was scrubbed in outbound map payloads and recorded in piiAudit
    expect(livePayloads.every((p) => !p.includes('123-45-6789'))).toBe(true);
    expect(
      liveTurn.assistantMessage.piiAudit?.redactedEntries.some(
        (e) =>
          e.localValue === '123-45-6789' &&
          e.placeholder.startsWith('[SSN_REDACTED_')
      )
    ).toBe(true);
    // Verify Work Product remained untouched
    const wpAfterLive = db
      .listDocuments(matter.id)
      .find((d) => d.category === 'WORK_PRODUCT');
    expect(wpAfterLive?.content).toBe(originalWpContent);
  });

  it('preserves OCR-extracted PDF text across folder re-syncs, detects same-mtime size edits, tracks renames/deletions, and batches DB flush once per sync (PR #37 regression)', () => {
    const syncRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-pr37-sync-'));
    try {
      const matter = db.listMatters()[0];
      db.updateMatter({
        matterId: matter.id,
        name: matter.name,
        clientName: matter.clientName,
        matterNumber: matter.matterNumber,
        practiceArea: matter.practiceArea,
        jurisdiction: matter.jurisdiction,
        citationStyle: matter.citationStyle,
        folderPath: syncRoot,
      });

      const subDir = path.join(syncRoot, 'Production A');
      fs.mkdirSync(subDir, { recursive: true });
      const scanPath = path.join(subDir, 'police_scan.pdf');
      const notePath = path.join(subDir, 'witness_note.txt');
      const extraPath = path.join(subDir, 'extra_memo.txt');

      const scannedPdf = Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
          '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
          '3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 4 0 R >> >> >> endobj',
          '4 0 obj << /Type /XObject /Subtype /Image /Width 50 /Height 50 /Length 4 >> stream\n\x00\x01\x02\x03\nendstream endobj',
          '%%EOF',
        ].join('\n'),
        'latin1'
      );
      fs.writeFileSync(scanPath, scannedPdf);
      fs.writeFileSync(notePath, 'Original witness note text.', 'utf8');
      fs.writeFileSync(extraPath, 'Temporary memo to be deleted later.', 'utf8');

      // 1. Multi-file sync flushes SQLite ONCE (not once per file)
      const flushSpy = vi.spyOn(db, 'flush');
      const watcher = new MatterFolderWatcher(db);
      const sync1 = watcher.syncMatterFolder(matter.id);
      expect(sync1.newDocuments).toHaveLength(3);
      expect(flushSpy).toHaveBeenCalledTimes(1);
      flushSpy.mockRestore();

      // 2. Simulate local OCR extraction on police_scan.pdf, then touch/re-sync without sha -> OCR text preserved!
      const scanDoc = db
        .listDocuments(matter.id)
        .find((d) => d.fileName === 'police_scan.pdf')!;
      db.updateDocument(scanDoc.id, {
        content: 'Recovered OCR text: left ankle injury documented on page 1.',
        extractionStatus: 'extracted',
        contentSha256: '', // Simulate legacy doc lacking stored hash
      });
      const sync2 = watcher.syncMatterFolder(matter.id);
      expect(sync2.updatedCount).toBe(0);
      const scanAfterResync = db.getDocument(scanDoc.id);
      expect(scanAfterResync?.extractionStatus).toBe('extracted');
      expect(scanAfterResync?.content).toContain('Recovered OCR text');

      // 3. Same-mtime modification with changed byte size MUST still be detected and re-indexed
      const origStat = fs.statSync(notePath);
      fs.writeFileSync(
        notePath,
        'Original witness note text. AMENDED WITH CRITICAL CONTRADICTION!',
        'utf8'
      );
      fs.utimesSync(notePath, origStat.atime, origStat.mtime);
      const sync3 = watcher.syncMatterFolder(matter.id);
      expect(sync3.updatedCount).toBe(1);
      const noteDoc = db
        .listDocuments(matter.id)
        .find((d) => d.fileName === 'witness_note.txt')!;
      expect(noteDoc.content).toContain('CRITICAL CONTRADICTION');

      // 4. Moving/renaming a synced file updates in place (same doc ID) and deleting removes stale record
      const movedDir = path.join(syncRoot, 'Depositions');
      fs.mkdirSync(movedDir, { recursive: true });
      const movedNotePath = path.join(movedDir, 'witness_note_final.txt');
      fs.renameSync(notePath, movedNotePath);
      fs.unlinkSync(extraPath);

      const sync4 = watcher.syncMatterFolder(matter.id);
      expect(sync4.newDocuments).toHaveLength(0);
      expect(sync4.updatedCount).toBe(1);
      expect(sync4.removedCount).toBe(1);

      const movedDoc = db.getDocument(noteDoc.id);
      expect(movedDoc?.fileName).toBe('witness_note_final.txt');
      expect(movedDoc?.relativePath).toBe('Depositions/witness_note_final.txt');
      expect(movedDoc?.exhibitGroup).toBe('Depositions');
      expect(
        db.listDocuments(matter.id).some((d) => d.fileName === 'extra_memo.txt')
      ).toBe(false);
    } finally {
      fs.rmSync(syncRoot, { recursive: true, force: true });
    }
  });
});

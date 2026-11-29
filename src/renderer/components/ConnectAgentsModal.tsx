import React, { useEffect, useRef, useState } from 'react';
import {
  AgentConnectionInstance,
  AgentOnboardingState,
  AgentSetupTerminalEvent,
  Matter,
} from '../../shared/types';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  KeyRound,
  Laptop,
  Loader2,
  Plus,
  RefreshCw,
  Scale,
  Server,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';

interface ConnectAgentsModalProps {
  isOpen: boolean;
  isTutorialActive?: boolean;
  onClose: () => void;
  onboarding: AgentOnboardingState;
  matters: Matter[];
  activeMatterId: string;
  onCompleteOnboarding: () => Promise<void>;
  onRefreshConnections: () => Promise<void>;
  onAddCodexAccount: (accountName: string) => Promise<void>;
  onRemoveCodexAccount: (instanceId: string) => Promise<void>;
  onStartSetupCommand: (payload: {
    instanceId: string;
    mode: 'install' | 'login' | 'custom';
    customCommand?: string;
  }) => Promise<{ sessionId: string }>;
  onStopSetupCommand: (sessionId: string) => Promise<void>;
  onSendSetupInput?: (
    sessionId: string,
    input: string
  ) => Promise<{ sent: boolean }>;
  onSaveClaudeApiKey?: (apiKey: string) => Promise<void>;
  onOpenExternalUrl: (url: string) => Promise<void>;
  onSubscribeSetupTerminal: (
    callback: (event: AgentSetupTerminalEvent) => void
  ) => () => void;
  onSelectMatter: (matterId: string) => Promise<void>;
  onOpenNewMatterModal: () => void;
}

const STEPS = ['Connect', 'Agents', 'Projects'] as const;

const RedactedSensitiveEmail: React.FC<{ email: string }> = ({ email }) => {
  const [revealed, setRevealed] = useState(false);

  const maskEmail = (raw: string) => {
    const [localPart, domain] = raw.split('@');
    if (!domain) return '••••••';
    const visiblePrefix = localPart.slice(0, 2);
    return `${visiblePrefix}••••••@${domain}`;
  };

  return (
    <button
      type="button"
      onClick={() => setRevealed((prev) => !prev)}
      title={revealed ? 'Click to hide email' : 'Click to reveal account email'}
      className="text-left font-mono text-[11px] text-neutral-400 hover:text-neutral-200 transition underline decoration-dotted underline-offset-2"
    >
      {revealed ? email : maskEmail(email)}
    </button>
  );
};

const ProviderAvatarIcon: React.FC<{
  driver: 'codex' | 'claudeAgent' | 'antigravity';
}> = ({ driver }) => {
  if (driver === 'codex') {
    return (
      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-neutral-700/80 bg-neutral-950 text-neutral-100 shadow-inner">
        {/* OpenAI Codex style knot icon */}
        <svg
          viewBox="0 0 24 24"
          className="size-5 text-neutral-100"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 2a4.5 4.5 0 0 0-3.89 2.25L4.5 10.5a4.5 4.5 0 0 0 0 4.5l3.61 6.25a4.5 4.5 0 0 0 7.78 0l3.61-6.25a4.5 4.5 0 0 0 0-4.5L15.89 4.25A4.5 4.5 0 0 0 12 2Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </div>
    );
  }

  if (driver === 'claudeAgent') {
    return (
      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-[#d97757]/35 bg-[#d97757]/15 text-[#e68a6b] shadow-inner">
        {/* Claude starburst icon */}
        <svg
          viewBox="0 0 24 24"
          className="size-5"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93 4.93 19.07" />
        </svg>
      </div>
    );
  }

  return (
    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-sky-500/35 bg-sky-500/15 text-sky-300 shadow-inner">
      {/* Antigravity ACP diamond/orbit icon */}
      <svg
        viewBox="0 0 24 24"
        className="size-5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <polygon points="12 2 19 12 12 22 5 12 12 2" />
        <circle cx="12" cy="12" r="2.5" />
      </svg>
    </div>
  );
};

export const ConnectAgentsModal: React.FC<ConnectAgentsModalProps> = ({
  isOpen,
  isTutorialActive = false,
  onClose,
  onboarding,
  matters,
  activeMatterId,
  onCompleteOnboarding,
  onRefreshConnections,
  onAddCodexAccount,
  onRemoveCodexAccount,
  onStartSetupCommand,
  onStopSetupCommand,
  onSendSetupInput,
  onSaveClaudeApiKey,
  onOpenExternalUrl,
  onSubscribeSetupTerminal,
  onSelectMatter,
  onOpenNewMatterModal,
}) => {
  // Replicate T3 Code's onboarding stepper: opens directly on Step 1 ('Agents', index 1)
  // when resuming local setup so it matches `image.png` immediately.
  const [stepIndex, setStepIndex] = useState<number>(1);
  const [setupMode, setSetupMode] = useState<'local' | 'remote'>('local');
  const [isRefreshing, setIsRefreshing] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setStepIndex(1);
    }
  }, [isOpen]);

  // Add ChatGPT Account modal state (replicates T3's `Ae` dialog in CodexSetupSection)
  const [showAddAccountModal, setShowAddAccountModal] = useState(false);
  const [newAccountLabel, setNewAccountLabel] = useState('');
  const [isAddingAccount, setIsAddingAccount] = useState(false);

  // Inline Setup Terminal Drawer state (replicates T3's `Vt` terminal drawer in welcome.js)
  const [activeTerminalSession, setActiveTerminalSession] = useState<{
    sessionId: string;
    instanceId: string;
    title: string;
  } | null>(null);
  const [terminalLogs, setTerminalLogs] = useState<Record<string, string>>({});
  const [terminalPhases, setTerminalPhases] = useState<
    Record<string, AgentSetupTerminalEvent['phase']>
  >({});
  const [terminalAwaitingCode, setTerminalAwaitingCode] = useState<
    Record<string, boolean>
  >({});
  const [terminalAuthUrls, setTerminalAuthUrls] = useState<Record<string, string>>({});
  const [authCodeInput, setAuthCodeInput] = useState('');
  const [isSubmittingCode, setIsSubmittingCode] = useState(false);
  const [claudeApiKeyInput, setClaudeApiKeyInput] = useState('');
  const [isSavingClaudeKey, setIsSavingClaudeKey] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const refreshRef = useRef(onRefreshConnections);
  refreshRef.current = onRefreshConnections;

  useEffect(() => {
    if (!isOpen) return;
    const unsubscribe = onSubscribeSetupTerminal((evt) => {
      setTerminalLogs((prev) => ({
        ...prev,
        [evt.instanceId]: evt.output || prev[evt.instanceId] || '',
      }));
      setTerminalPhases((prev) => ({
        ...prev,
        [evt.instanceId]: evt.phase,
      }));
      setTerminalAwaitingCode((prev) => ({
        ...prev,
        [evt.instanceId]:
          Boolean(evt.awaitingCodeInput) || evt.phase === 'awaiting_input',
      }));
      if (evt.detectedAuthUrl) {
        setTerminalAuthUrls((prev) => ({
          ...prev,
          [evt.instanceId]: evt.detectedAuthUrl!,
        }));
      }
      const isDone = evt.phase === 'completed' || evt.phase === 'failed';
      if (isDone) {
        void refreshRef.current();
      }
    });
    return () => unsubscribe();
  }, [isOpen, onSubscribeSetupTerminal]);

  if (!isOpen) return null;

  const handleRunSetupAction = async (
    instance: AgentConnectionInstance,
    mode: 'install' | 'login' | 'custom',
    customCommand?: string
  ) => {
    const title =
      mode === 'install'
        ? `Install ${instance.displayName}`
        : instance.driver === 'codex'
          ? `Sign in to ${instance.displayName}`
          : customCommand?.includes('--console')
            ? `Authenticate ${instance.displayName} (Console / API Billing)`
            : `Authenticate ${instance.displayName}`;

    setAuthCodeInput('');
    setCopiedUrl(false);
    setTerminalLogs((prev) => ({
      ...prev,
      [instance.instanceId]: '',
    }));
    setTerminalPhases((prev) => ({
      ...prev,
      [instance.instanceId]: 'running',
    }));
    setTerminalAwaitingCode((prev) => ({
      ...prev,
      [instance.instanceId]: false,
    }));
    setTerminalAuthUrls((prev) => {
      const next = { ...prev };
      delete next[instance.instanceId];
      return next;
    });

    const { sessionId } = await onStartSetupCommand({
      instanceId: instance.instanceId,
      mode,
      customCommand,
    });

    setActiveTerminalSession({
      sessionId,
      instanceId: instance.instanceId,
      title,
    });
  };

  const handleSubmitAuthCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = authCodeInput.trim();
    if (!trimmed || !activeTerminalSession || isSubmittingCode) return;

    // If user pasted an Anthropic API key (sk-ant-...) directly into the code box for Claude, save it as API key
    if (
      activeTerminalSession.instanceId === 'claude-cli' &&
      trimmed.startsWith('sk-ant-') &&
      onSaveClaudeApiKey
    ) {
      setIsSubmittingCode(true);
      try {
        await onSaveClaudeApiKey(trimmed);
        await onStopSetupCommand(activeTerminalSession.sessionId);
        setActiveTerminalSession(null);
        setAuthCodeInput('');
        await onRefreshConnections();
      } finally {
        setIsSubmittingCode(false);
      }
      return;
    }

    if (!onSendSetupInput) return;
    setIsSubmittingCode(true);
    try {
      await onSendSetupInput(activeTerminalSession.sessionId, trimmed);
      setAuthCodeInput('');
    } finally {
      setIsSubmittingCode(false);
    }
  };

  const handleSaveInlineClaudeKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = claudeApiKeyInput.trim();
    if (!trimmed || !onSaveClaudeApiKey || isSavingClaudeKey) return;
    setIsSavingClaudeKey(true);
    try {
      await onSaveClaudeApiKey(trimmed);
      if (activeTerminalSession) {
        await onStopSetupCommand(activeTerminalSession.sessionId);
        setActiveTerminalSession(null);
      }
      setClaudeApiKeyInput('');
      await onRefreshConnections();
    } finally {
      setIsSavingClaudeKey(false);
    }
  };

  const handleCreateCodexAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newAccountLabel.trim();
    if (!trimmed || isAddingAccount) return;
    setIsAddingAccount(true);
    try {
      await onAddCodexAccount(trimmed);
      setNewAccountLabel('');
      setShowAddAccountModal(false);
    } finally {
      setIsAddingAccount(false);
    }
  };

  const stopActiveSessionIfAny = async () => {
    if (activeTerminalSession) {
      try {
        await onStopSetupCommand(activeTerminalSession.sessionId);
      } catch {
        // Ignore cleanup errors
      }
      setActiveTerminalSession(null);
    }
  };

  const handleCloseModal = async () => {
    await stopActiveSessionIfAny();
    if (!onboarding.completedAt) {
      await onCompleteOnboarding();
    }
    onClose();
  };

  const activeTerminalOutput = activeTerminalSession
    ? terminalLogs[activeTerminalSession.instanceId] || ''
    : '';
  const activePhase = activeTerminalSession
    ? terminalPhases[activeTerminalSession.instanceId] || 'running'
    : 'completed';
  const isTerminalActiveRunning =
    Boolean(activeTerminalSession) &&
    (activePhase === 'preparing' || activePhase === 'running');
  const isTerminalAwaitingInput =
    activeTerminalSession !== null &&
    (activePhase === 'awaiting_input' ||
      Boolean(terminalAwaitingCode[activeTerminalSession.instanceId]));
  const activeDetectedUrl = activeTerminalSession
    ? terminalAuthUrls[activeTerminalSession.instanceId]
    : undefined;
  const activeInstance = activeTerminalSession
    ? onboarding.agentInstances.find(
        (i) => i.instanceId === activeTerminalSession.instanceId
      )
    : undefined;

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-center bg-black/80 backdrop-blur-md p-4 select-none ${
        isTutorialActive ? 'items-start pt-6' : 'items-center'
      }`}
    >
      {/* Main T3-Style Onboarding & Agent Connection Card */}
      <div className="relative w-full max-w-[680px] rounded-2xl border border-neutral-800 bg-[#111113] text-neutral-100 shadow-2xl overflow-hidden">
        {/* Top Bar: App Title + 1 Connect · 2 Agents · 3 Projects Stepper + Close X */}
        <div className="flex items-center justify-between px-7 pt-6 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="flex size-7 items-center justify-center rounded-lg bg-amber-500/15 border border-amber-500/35 text-amber-400">
              <Scale className="size-3.5" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-neutral-100">
              LexHarness
            </span>
          </div>

          {/* 3-Step Indicator matching T3 Code (`1 Connect · 2 Agents · 3 Projects`) */}
          <div className="flex items-center gap-2 text-xs">
            {STEPS.map((label, idx) => {
              const isCompleted = idx < stepIndex;
              const isCurrent = idx === stepIndex;
              return (
                <React.Fragment key={label}>
                  {idx > 0 && <span className="text-neutral-700">&middot;</span>}
                  <button
                    type="button"
                    onClick={() => setStepIndex(idx)}
                    className={`inline-flex items-center gap-1.5 transition ${
                      isCurrent
                        ? 'font-medium text-neutral-100'
                        : isCompleted
                          ? 'text-neutral-400 hover:text-neutral-200'
                          : 'text-neutral-500 hover:text-neutral-300'
                    }`}
                  >
                    <span
                      className={`inline-flex size-4 items-center justify-center rounded-full text-[10px] font-semibold ${
                        isCompleted
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : isCurrent
                            ? 'bg-neutral-100 text-neutral-950'
                            : 'bg-neutral-800 text-neutral-500'
                      }`}
                    >
                      {isCompleted ? <Check className="size-2.5" /> : idx + 1}
                    </span>
                    <span>{label}</span>
                  </button>
                </React.Fragment>
              );
            })}
          </div>

          <button
            type="button"
            onClick={handleCloseModal}
            className="inline-flex size-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-800/80 hover:text-neutral-100 transition"
            aria-label="Close"
          >
            <X className="size-4" />
          </button>
        </div>

        {/* Body Content */}
        <div className="px-7 pb-7 pt-2">
          {/* STEP 0: Connect (Local vs Remote Machine) */}
          {stepIndex === 0 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-xl font-semibold tracking-tight text-neutral-100">
                  How are you setting up LexHarness?
                </h2>
                <p className="mt-1 text-sm text-neutral-400">
                  Run legal assistants on this Mac or connect to a remote host.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setSetupMode('local')}
                  className={`flex flex-col items-start gap-3 rounded-xl border p-4 text-left transition ${
                    setupMode === 'local'
                      ? 'border-neutral-200 bg-neutral-900/90'
                      : 'border-neutral-800 bg-neutral-900/40 hover:border-neutral-700'
                  }`}
                >
                  <div className="flex size-10 items-center justify-center rounded-lg border border-neutral-700 bg-neutral-800/80 text-neutral-100">
                    <Laptop className="size-5" />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-neutral-100">
                      On this computer
                    </div>
                    <p className="mt-1 text-xs text-neutral-400 leading-relaxed">
                      Everything runs locally on{' '}
                      <span className="text-neutral-200 font-medium">
                        {onboarding.machineLabel}
                      </span>
                      . Best for privileged client discovery and single-machine
                      setups.
                    </p>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setSetupMode('remote')}
                  className={`flex flex-col items-start gap-3 rounded-xl border p-4 text-left transition ${
                    setupMode === 'remote'
                      ? 'border-neutral-200 bg-neutral-900/90'
                      : 'border-neutral-800 bg-neutral-900/40 hover:border-neutral-700'
                  }`}
                >
                  <div className="flex size-10 items-center justify-center rounded-lg border border-neutral-700 bg-neutral-800/80 text-neutral-100">
                    <Server className="size-5" />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-neutral-100">
                      Remote server / Firm Enclave
                    </div>
                    <p className="mt-1 text-xs text-neutral-400 leading-relaxed">
                      Connect to a self-hosted firm server or remote workstation
                      over SSH/Tailscale.
                    </p>
                  </div>
                </button>
              </div>

              <div className="flex items-center justify-end pt-2">
                <button
                  type="button"
                  onClick={() => setStepIndex(1)}
                  className="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2 text-xs font-semibold text-neutral-950 hover:bg-neutral-200 transition"
                >
                  <span>Continue</span>
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* STEP 1: Connect your agents (Matches `image.png` from T3 Code) */}
          {stepIndex === 1 && (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-xl font-semibold tracking-tight text-neutral-100">
                    Connect your agents
                  </h2>
                  <p className="mt-1 text-sm text-neutral-400">
                    Connect a coding agent—LexHarness repurposes it for legal research, drafting, and peer review via your active Practitioner Profile.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={isRefreshing}
                  onClick={async () => {
                    setIsRefreshing(true);
                    try {
                      await onRefreshConnections();
                    } finally {
                      setIsRefreshing(false);
                    }
                  }}
                  title="Check connection and sign-in status"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-800 bg-neutral-900/80 px-2.5 py-1.5 text-xs text-neutral-300 hover:border-neutral-700 hover:text-white transition"
                >
                  <RefreshCw
                    className={`size-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
                  />
                  <span>Refresh</span>
                </button>
              </div>

              {/* Machine Name Subheader (`Brett's MacBook Pro`) */}
              <div className="space-y-3">
                <div className="text-sm font-semibold text-neutral-200">
                  {onboarding.machineLabel}
                </div>

                {/* Agent Connection Cards */}
                <div
                  id="tour-connect-agents-list"
                  className="space-y-2.5 max-h-[300px] overflow-y-auto pr-0.5"
                >
                  {onboarding.agentInstances.map((instance) => {
                    const isReady = instance.status === 'ready';
                    const isCustomCodex = Boolean(instance.isAdditionalAccount);

                    return (
                      <div
                        key={instance.instanceId}
                        className="rounded-xl border border-neutral-800/90 bg-[#17171a] px-4 py-3.5 transition hover:border-neutral-700/80"
                      >
                        <div className="flex items-center justify-between gap-4">
                          <div className="flex min-w-0 items-center gap-3.5">
                            <ProviderAvatarIcon driver={instance.driver} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-semibold text-neutral-100 truncate">
                                  {instance.displayName}
                                </span>
                                {instance.version && (
                                  <span className="rounded bg-neutral-800/90 px-1.5 py-0.5 font-mono text-[10px] text-neutral-400">
                                    {instance.version}
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-xs text-neutral-400 truncate">
                                {instance.headline}
                              </p>
                              {instance.email && (
                                <div className="mt-0.5">
                                  <RedactedSensitiveEmail
                                    email={instance.email}
                                  />
                                </div>
                              )}
                            </div>
                          </div>

                          {/* Right Status / Action Controls */}
                          <div className="flex shrink-0 items-center gap-2">
                            {isReady ? (
                              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                                <Check className="size-3.5 stroke-[2.5]" />
                                <span>Ready</span>
                              </span>
                            ) : !instance.installed ? (
                              <button
                                type="button"
                                onClick={() =>
                                  handleRunSetupAction(instance, 'install')
                                }
                                className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-100 hover:bg-neutral-700 transition"
                              >
                                <Terminal className="size-3.5" />
                                <span>Install</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  handleRunSetupAction(instance, 'login')
                                }
                                className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-neutral-950 hover:bg-neutral-200 transition"
                              >
                                <span>
                                  {instance.driver === 'codex'
                                    ? 'Continue with ChatGPT'
                                    : 'Sign in'}
                                </span>
                              </button>
                            )}

                            {/* Re-auth / Terminal status button even when ready */}
                            {instance.installed && isReady && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleRunSetupAction(instance, 'login')
                                }
                                title="Re-authenticate or switch account session"
                                className="rounded-lg border border-neutral-800 bg-neutral-900/80 px-2 py-1 text-[11px] text-neutral-400 hover:border-neutral-700 hover:text-neutral-200 transition"
                              >
                                Re-auth
                              </button>
                            )}

                            {isCustomCodex && (
                              <button
                                type="button"
                                onClick={() =>
                                  onRemoveCodexAccount(instance.instanceId)
                                }
                                title="Remove this ChatGPT account instance"
                                className="inline-flex size-7 items-center justify-center rounded-lg text-neutral-500 hover:bg-rose-500/15 hover:text-rose-300 transition"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Inline Setup Terminal Drawer (Replicates T3 Code's `Vt` in `welcome.js`) */}
                {activeTerminalSession && (
                  <div className="mt-3 rounded-xl border border-neutral-800 bg-neutral-950 p-3.5 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-medium text-neutral-200">
                        <Terminal className="size-3.5 text-amber-400" />
                        <span>{activeTerminalSession.title}</span>
                        {isTerminalActiveRunning && (
                          <Loader2 className="size-3.5 animate-spin text-amber-400" />
                        )}
                        {isTerminalAwaitingInput && (
                          <span className="rounded-md bg-amber-500/15 border border-amber-500/35 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            Awaiting sign-in code
                          </span>
                        )}
                        {activePhase === 'completed' && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 border border-emerald-500/35 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                            <Check className="size-2.5" />
                            <span>Completed</span>
                          </span>
                        )}
                        {activePhase === 'failed' && (
                          <span className="rounded-md bg-rose-500/15 border border-rose-500/35 px-1.5 py-0.5 text-[10px] font-medium text-rose-300">
                            Failed
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        {activeDetectedUrl && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenExternalUrl(activeDetectedUrl)
                              }
                              className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 border border-amber-500/40 px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-amber-500/30 transition"
                            >
                              <ExternalLink className="size-3" />
                              <span>Open sign-in page</span>
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(
                                    activeDetectedUrl
                                  );
                                  setCopiedUrl(true);
                                  setTimeout(() => setCopiedUrl(false), 2000);
                                } catch {
                                  // Ignore clipboard errors
                                }
                              }}
                              title="Copy full OAuth sign-in URL to clipboard"
                              className="inline-flex items-center gap-1 rounded-lg border border-neutral-800 bg-neutral-900 px-2 py-1 text-[11px] text-neutral-300 hover:bg-neutral-800 hover:text-white transition"
                            >
                              <Copy className="size-3" />
                              <span>{copiedUrl ? 'Copied!' : 'Copy URL'}</span>
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={async () => {
                            await onStopSetupCommand(
                              activeTerminalSession.sessionId
                            );
                            setActiveTerminalSession(null);
                            await onRefreshConnections();
                          }}
                          className="rounded-lg border border-neutral-800 px-2 py-1 text-[11px] text-neutral-400 hover:bg-neutral-800 hover:text-neutral-200 transition"
                        >
                          Done
                        </button>
                      </div>
                    </div>

                    <pre className="max-h-40 overflow-y-auto rounded-lg bg-black/80 border border-neutral-900 p-2.5 font-mono text-[11px] text-neutral-300 whitespace-pre-wrap break-all select-text">
                      {activeTerminalOutput ||
                        'Launching agent setup command...'}
                    </pre>

                    {/* Interactive OAuth Authorization Code Input (for `Paste code here if prompted >`) */}
                    {(isTerminalAwaitingInput || isTerminalActiveRunning) && (
                      <form
                        onSubmit={handleSubmitAuthCode}
                        className="flex items-center gap-2 pt-0.5"
                      >
                        <input
                          type="text"
                          value={authCodeInput}
                          onChange={(e) => setAuthCodeInput(e.target.value)}
                          placeholder="Paste authorization code from browser callback here..."
                          className="flex-1 rounded-lg border border-neutral-800 bg-[#141418] px-2.5 py-1.5 font-mono text-xs text-neutral-100 placeholder-neutral-500 focus:border-amber-500/60 focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={!authCodeInput.trim() || isSubmittingCode}
                          className="rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-neutral-950 hover:bg-neutral-200 disabled:opacity-40 transition shrink-0"
                        >
                          Submit Code
                        </button>
                      </form>
                    )}

                    {/* Claude-specific alternative login options when user has Console billing or API key instead of Claude Pro/Max/Ultra */}
                    {activeInstance?.driver === 'claudeAgent' && (
                      <div className="rounded-lg border border-neutral-800/90 bg-neutral-900/60 p-2.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] text-neutral-400">
                            Claude.ai OAuth requires a Pro, Max, or Ultra subscription. Using Anthropic Console or an API key instead?
                          </span>
                          {activeInstance.consoleLoginCommand && (
                            <button
                              type="button"
                              onClick={() =>
                                handleRunSetupAction(
                                  activeInstance,
                                  'custom',
                                  activeInstance.consoleLoginCommand
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-[11px] font-medium text-neutral-200 hover:bg-neutral-700 transition shrink-0"
                            >
                              <Terminal className="size-3" />
                              <span>Console Billing Sign-in (--console)</span>
                            </button>
                          )}
                        </div>

                        {onSaveClaudeApiKey && (
                          <form
                            onSubmit={handleSaveInlineClaudeKey}
                            className="flex items-center gap-2"
                          >
                            <KeyRound className="size-3.5 text-neutral-500 shrink-0" />
                            <input
                              type="password"
                              value={claudeApiKeyInput}
                              onChange={(e) =>
                                setClaudeApiKeyInput(e.target.value)
                              }
                              placeholder="Or paste ANTHROPIC_API_KEY (sk-ant-...)"
                              className="flex-1 rounded-lg border border-neutral-800 bg-[#141418] px-2.5 py-1 font-mono text-xs text-neutral-100 placeholder-neutral-500 focus:border-neutral-600 focus:outline-none"
                            />
                            <button
                              type="submit"
                              disabled={
                                !claudeApiKeyInput.trim() || isSavingClaudeKey
                              }
                              className="rounded-lg border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-[11px] font-medium text-neutral-100 hover:bg-neutral-700 disabled:opacity-40 transition shrink-0"
                            >
                              Save API Key
                            </button>
                          </form>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Secondary Action: `Connect another ChatGPT account` (Exact match to `image.png`) */}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowAddAccountModal(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-800 bg-[#17171a] px-3.5 py-2 text-xs font-medium text-neutral-200 hover:border-neutral-700 hover:bg-neutral-800/80 transition"
                  >
                    <span>Connect another ChatGPT account</span>
                  </button>
                </div>
              </div>

              {/* Footer: `Continue ->` */}
              <div className="flex items-center justify-end pt-3">
                <button
                  type="button"
                  onClick={async () => {
                    await stopActiveSessionIfAny();
                    await onCompleteOnboarding();
                    onClose();
                  }}
                  className="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2 text-xs font-semibold text-neutral-950 hover:bg-neutral-200 transition"
                >
                  <span>Continue</span>
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: Projects / Legal Matters */}
          {stepIndex === 2 && (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-xl font-semibold tracking-tight text-neutral-100">
                    Add your first legal matter
                  </h2>
                  <p className="mt-1 text-sm text-neutral-400">
                    Pick a local matter folder for your legal agents to work in.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenNewMatterModal();
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-100 hover:bg-neutral-700 transition"
                >
                  <Plus className="size-3.5" />
                  <span>New Matter</span>
                </button>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto">
                {matters.map((m) => {
                  const isSelected = m.id === activeMatterId;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={async () => {
                        await onSelectMatter(m.id);
                      }}
                      className={`w-full flex items-center justify-between rounded-xl border px-4 py-3 text-left transition ${
                        isSelected
                          ? 'border-amber-500/50 bg-amber-500/10'
                          : 'border-neutral-800 bg-[#17171a] hover:border-neutral-700'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <FolderOpen className="size-4 text-amber-400 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-neutral-100 truncate">
                            {m.name}
                          </div>
                          <div className="text-xs text-neutral-400 font-mono truncate">
                            {m.matterNumber} &bull; {m.folderPath}
                          </div>
                        </div>
                      </div>
                      {isSelected && (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 shrink-0">
                          <Check className="size-3.5" />
                          <span>Active</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setStepIndex(1)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-neutral-800 px-3.5 py-2 text-xs font-medium text-neutral-300 hover:bg-neutral-800 transition"
                >
                  <ArrowLeft className="size-3.5" />
                  <span>Back</span>
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    await onCompleteOnboarding();
                    onClose();
                  }}
                  className="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-2 text-xs font-semibold text-neutral-950 hover:bg-neutral-200 transition"
                >
                  <span>Start LexHarness</span>
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Nested Modal: `Add ChatGPT account` (Replicates T3 Code's `Ae` in `CodexSetupSection-D8WpB4Jb.js`) */}
      {showAddAccountModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-2xl border border-neutral-800 bg-[#141417] p-6 text-neutral-100 shadow-2xl space-y-4">
            <div>
              <h3 className="text-base font-semibold text-neutral-100">
                Add ChatGPT account
              </h3>
              <p className="mt-1 text-xs text-neutral-400">
                Save a name first, then sign in with ChatGPT to finish connecting
                an isolated OpenAI account profile.
              </p>
            </div>

            <form onSubmit={handleCreateCodexAccount} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-300 mb-1.5">
                  Name
                </label>
                <input
                  type="text"
                  autoFocus
                  value={newAccountLabel}
                  onChange={(e) => setNewAccountLabel(e.target.value)}
                  placeholder="Work, Personal, Firm Pro..."
                  className="w-full rounded-xl border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 placeholder-neutral-500 focus:border-neutral-400 focus:outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowAddAccountModal(false)}
                  className="rounded-xl border border-neutral-800 px-3.5 py-1.5 text-xs font-medium text-neutral-300 hover:bg-neutral-800 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!newAccountLabel.trim() || isAddingAccount}
                  className="rounded-xl bg-white px-4 py-1.5 text-xs font-semibold text-neutral-950 hover:bg-neutral-200 disabled:opacity-40 transition"
                >
                  {isAddingAccount ? 'Adding...' : 'Add account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

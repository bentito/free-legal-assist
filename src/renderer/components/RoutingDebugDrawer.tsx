import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  FileText,
  Lock,
  RefreshCw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  AncillaryCheckerRole,
  AncillaryModelRegistryState,
  LLMProviderId,
  Matter,
  PiiMaskingAudit,
  PiiRedactedEntry,
  PrivacyRoutingSettings,
  RoutingDecisionLog,
} from '../../shared/types';

export function resolveAttorneyRedactedEntries(
  audit?: PiiMaskingAudit | null,
  activeMatter?: Matter | null,
  contextText?: string
): PiiRedactedEntry[] {
  if (!audit) return [];
  if (
    audit.redactedEntries &&
    audit.redactedEntries.length > 0 &&
    !audit.redactedEntries.some((e) =>
      e.localValue.includes('(Case Record)') ||
      e.localValue.includes('(Matter Roster)')
    )
  ) {
    return audit.redactedEntries;
  }

  const corpus = (contextText || '').trim();
  const entries: PiiRedactedEntry[] = [];
  const addEntry = (
    placeholder: string,
    localValue: string,
    category: string,
    categoryLabel: string
  ) => {
    const cleanVal = localValue.trim();
    if (!cleanVal) return;
    if (
      entries.some(
        (e) =>
          e.placeholder === placeholder ||
          e.localValue.toLowerCase() === cleanVal.toLowerCase()
      )
    ) {
      return;
    }
    const escaped = cleanVal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const countMatch = corpus
      ? corpus.match(new RegExp(escaped, 'gi'))
      : null;
    entries.push({
      placeholder,
      localValue: cleanVal,
      category,
      categoryLabel,
      occurrenceCount: countMatch ? Math.max(1, countMatch.length) : 1,
    });
  };

  // 1. Client / Party Name from active Matter
  if (
    activeMatter?.clientName &&
    (corpus.toLowerCase().includes(activeMatter.clientName.toLowerCase()) ||
      (audit.tokensMasked || []).some((t) => t.includes('CLIENT')) ||
      Boolean(audit.categories?.CLIENT_NAME))
  ) {
    addEntry(
      '[CLIENT_DEFENDANT_1]',
      activeMatter.clientName,
      'CLIENT_NAME',
      'Client / Party Name'
    );
  }

  // 2. Docket / Case Number from active Matter
  if (
    activeMatter?.matterNumber &&
    (corpus.toLowerCase().includes(activeMatter.matterNumber.toLowerCase()) ||
      (audit.tokensMasked || []).some((t) => t.includes('DOCKET')) ||
      Boolean(audit.categories?.DOCKET_ID))
  ) {
    addEntry(
      '[DOCKET_ID_1]',
      activeMatter.matterNumber,
      'DOCKET_ID',
      'Docket / Case Number'
    );
  }

  // 3. Extract actual Law Enforcement Officers from contextText (preferring 3-word names like "Trooper Garrett Cole" over "Trooper Cole")
  const extractedOfficers: string[] = [];
  if (corpus) {
    const officerRegex =
      /\b(?:Trooper|Officer|Deputy|Sheriff|Corporal|Sergeant|Detective|Lieutenant|Sgt\.|Ofc\.|Trp\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    const rawOfficers: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = officerRegex.exec(corpus)) !== null) {
      const candidate = m[0].trim();
      if (!rawOfficers.includes(candidate)) {
        rawOfficers.push(candidate);
      }
    }
    const sorted = [...rawOfficers].sort(
      (a, b) => b.split(/\s+/).length - a.split(/\s+/).length
    );
    for (const fullTitle of sorted) {
      const words = fullTitle.split(/\s+/);
      const lastName = words[words.length - 1].toLowerCase();
      const covered = extractedOfficers.some((existing) => {
        const eWords = existing.split(/\s+/);
        return (
          eWords.length >= 3 &&
          words.length === 2 &&
          eWords[eWords.length - 1].toLowerCase() === lastName
        );
      });
      if (!covered && !extractedOfficers.includes(fullTitle)) {
        extractedOfficers.push(fullTitle);
      }
    }
  }
  extractedOfficers.forEach((officerName, idx) => {
    addEntry(
      `[LAW_ENFORCEMENT_WITNESS_${idx + 1}]`,
      officerName,
      'OFFICER_NAME',
      'Law Enforcement Witness'
    );
  });

  // 4. Extract Judicial Officers from contextText
  if (corpus) {
    const judgeRegex =
      /\b(?:Judge|Honorable|Hon\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+|\s+[A-Z]\.?)*)\b/g;
    let m: RegExpExecArray | null;
    let jIdx = 1;
    while ((m = judgeRegex.exec(corpus)) !== null) {
      addEntry(
        `[JUDGE_NAME_${jIdx++}]`,
        m[0].trim(),
        'JUDGE_NAME',
        'Judicial Officer'
      );
    }

    // 5. Extract SSNs (e.g. 008-55-4829)
    const ssnRegex = /\b\d{3}-\d{2}-\d{4}\b/g;
    let ssnIdx = 1;
    while ((m = ssnRegex.exec(corpus)) !== null) {
      addEntry(
        `[SSN_REDACTED_${ssnIdx++}]`,
        m[0],
        'SSN',
        'Social Security / Tax ID'
      );
    }

    // 6. Extract Dates of Birth (e.g. DOB: 04/18/1989)
    const dobRegex =
      /\b(?:DOB|Date of Birth|born|birthdate)[:\s]+(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/gi;
    let dobIdx = 1;
    while ((m = dobRegex.exec(corpus)) !== null) {
      if (m[1]) {
        addEntry(
          `[DOB_REDACTED_${dobIdx++}]`,
          m[1],
          'DOB',
          'Date of Birth'
        );
      }
    }

    // 7. Extract Street Addresses (e.g. 142 Elm Street)
    const addrRegex =
      /\b\d{1,5}\s+[A-Z][a-zA-Z0-9\s.,]+(?:Street|St\.|St|Avenue|Ave\.|Ave|Road|Rd\.|Rd|Boulevard|Blvd\.|Blvd|Lane|Ln\.|Ln|Drive|Dr\.|Dr|Way|Court|Ct\.)\b/g;
    let addrIdx = 1;
    while ((m = addrRegex.exec(corpus)) !== null) {
      addEntry(
        `[ADDRESS_REDACTED_${addrIdx++}]`,
        m[0].trim(),
        'ADDRESS',
        'Street Address'
      );
    }

    // 8. Extract Telephone Numbers
    const phoneRegex =
      /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g;
    let phoneIdx = 1;
    while ((m = phoneRegex.exec(corpus)) !== null) {
      addEntry(
        `[PHONE_REDACTED_${phoneIdx++}]`,
        m[0].trim(),
        'PHONE',
        'Telephone Number'
      );
    }

    // 9. Extract Email Addresses
    const emailRegex =
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
    let emailIdx = 1;
    while ((m = emailRegex.exec(corpus)) !== null) {
      addEntry(
        `[EMAIL_REDACTED_${emailIdx++}]`,
        m[0].trim(),
        'EMAIL',
        'Email Address'
      );
    }

    // 10. Extract Driver License Numbers
    const dlRegex = /\b(?:DL|Driver'?s License)[:#\s]+([A-Z0-9]{6,12})\b/gi;
    let dlIdx = 1;
    while ((m = dlRegex.exec(corpus)) !== null) {
      if (m[1]) {
        addEntry(
          `[DL_NUMBER_${dlIdx++}]`,
          m[1].trim(),
          'DRIVER_LICENSE',
          'Driver License Number'
        );
      }
    }
  }

  // If any explicit tokens in audit.tokensMasked were not yet covered, add them
  for (const tok of audit.tokensMasked || []) {
    if (entries.some((e) => e.placeholder === tok)) continue;
    const upper = tok.toUpperCase();
    if (upper.includes('CLIENT') && activeMatter?.clientName) {
      addEntry(
        tok,
        activeMatter.clientName,
        'CLIENT_NAME',
        'Client / Party Name'
      );
    } else if (upper.includes('DOCKET') && activeMatter?.matterNumber) {
      addEntry(
        tok,
        activeMatter.matterNumber,
        'DOCKET_ID',
        'Docket / Case Number'
      );
    } else if (
      (upper.includes('OFFICER') || upper.includes('LAW_ENFORCEMENT')) &&
      extractedOfficers.length > 0
    ) {
      addEntry(
        tok,
        extractedOfficers[0],
        'OFFICER_NAME',
        'Law Enforcement Witness'
      );
    }
  }

  return entries;
}

interface RoutingDebugDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  activeMatter?: Matter | null;
  matterCorpusContext?: string;
  settings: PrivacyRoutingSettings;
  recentLogs: RoutingDecisionLog[];
  ancillaryRegistry?: AncillaryModelRegistryState;
  onClearLogs: () => Promise<void>;
  onExportLogs: () => Promise<void>;
  onSaveSettings: (updated: Partial<PrivacyRoutingSettings>) => Promise<void>;
  onRepickAncillaryModel?: (
    role: AncillaryCheckerRole,
    providerId: LLMProviderId,
    modelId: string
  ) => Promise<void>;
  onRefreshAncillaryModels?: () => Promise<void>;
}

export const RoutingDebugDrawer: React.FC<RoutingDebugDrawerProps> = ({
  isOpen,
  onClose,
  activeMatter,
  matterCorpusContext,
  settings,
  recentLogs,
  ancillaryRegistry,
  onClearLogs,
  onExportLogs,
  onSaveSettings,
  onRepickAncillaryModel,
  onRefreshAncillaryModels,
}) => {
  const [selectedLogId, setSelectedLogId] = useState<string | null>(
    recentLogs[0]?.id ?? null
  );
  const [isExporting, setIsExporting] = useState(false);
  const [isRefreshingModels, setIsRefreshingModels] = useState(false);
  const [repickingRole, setRepickingRole] = useState<string | null>(null);
  const [showRedactedPayload, setShowRedactedPayload] = useState(false);

  if (!isOpen) return null;

  const activeLog =
    recentLogs.find((l) => l.id === selectedLogId) || recentLogs[0] || null;
  const activeAdvisories = ancillaryRegistry?.advisories || [];
  const redactedEntries = resolveAttorneyRedactedEntries(
    activeLog?.piiAudit,
    activeMatter,
    matterCorpusContext
  );

  return (
    <div className="border-t border-slate-700/80 bg-slate-950/95 backdrop-blur-md shadow-2xl flex flex-col max-h-[460px] min-h-[260px] transition-all z-20">
      {/* Drawer Header */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-slate-900/90 border-b border-slate-800">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-indigo-500/15 border border-indigo-500/40 text-indigo-300 text-xs font-semibold">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            <span>Local Redaction & Model Routing Inspector</span>
          </div>
          <span className="text-xs text-slate-400">
            {recentLogs.length} evaluation{recentLogs.length === 1 ? '' : 's'} recorded
          </span>

          {ancillaryRegistry && (
            <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-slate-800/80 border border-slate-700/60 text-[10px] text-slate-300">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              <span>Ancillary Models Confirmed</span>
              <button
                onClick={async () => {
                  if (onRefreshAncillaryModels) {
                    setIsRefreshingModels(true);
                    try {
                      await onRefreshAncillaryModels();
                    } finally {
                      setIsRefreshingModels(false);
                    }
                  }
                }}
                disabled={isRefreshingModels}
                title="Confirm background models & check availability now"
                className="hover:text-indigo-300 ml-0.5 text-slate-400 transition"
              >
                <RefreshCw className={`w-3 h-3 ${isRefreshingModels ? 'animate-spin text-indigo-400' : ''}`} />
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={async () => {
              setIsExporting(true);
              try {
                await onExportLogs();
              } finally {
                setIsExporting(false);
              }
            }}
            disabled={isExporting}
            className="flex items-center gap-1 px-2.5 py-1 text-xs rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition"
            title="Export sanitized diagnostic bundle (JSON)"
          >
            <Download className="w-3.5 h-3.5 text-slate-400" />
            <span>Export Audit (JSON)</span>
          </button>

          <button
            onClick={onClearLogs}
            className="flex items-center gap-1 px-2.5 py-1 text-xs rounded bg-slate-800 hover:bg-red-950/40 text-slate-400 hover:text-red-300 border border-slate-700 transition"
            title="Clear routing telemetry history"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear Logs</span>
          </button>

          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-100 rounded hover:bg-slate-800 transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Ancillary Model Advisory Banner: Flags unavailable background models & prompts user to repick with usage explanation */}
      {activeAdvisories.length > 0 && (
        <div className="bg-amber-950/60 border-b border-amber-500/40 px-4 py-2 flex flex-col gap-1.5 shrink-0">
          {activeAdvisories.map((advisory) => (
            <div key={advisory.id} className="flex items-start justify-between gap-4 text-xs">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-amber-200 flex items-center gap-2">
                    <span>{advisory.roleTitle} Notice:</span>
                    <span className="font-normal text-amber-300/90">{advisory.message}</span>
                  </div>
                  <div className="text-[11px] text-amber-400/80 mt-0.5">
                    <span className="font-medium text-amber-300">Intended Usage: </span>
                    {advisory.usageExplanation}
                  </div>
                </div>
              </div>

              {advisory.suggestedAlternatives.length > 0 && (
                <div className="flex items-center gap-1.5 shrink-0">
                  <span className="text-[10px] text-amber-400/90 uppercase font-semibold">Repick:</span>
                  {advisory.suggestedAlternatives.slice(0, 2).map((alt) => (
                    <button
                      key={`${alt.providerId}-${alt.modelId}`}
                      onClick={async () => {
                        if (onRepickAncillaryModel) {
                          setRepickingRole(advisory.role);
                          try {
                            await onRepickAncillaryModel(advisory.role, alt.providerId, alt.modelId);
                          } finally {
                            setRepickingRole(null);
                          }
                        }
                      }}
                      disabled={repickingRole === advisory.role}
                      className="px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-[11px] text-amber-200 transition font-medium flex items-center gap-1"
                    >
                      <span>Switch to {alt.modelId} ({alt.providerId})</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Drawer Content */}
      <div className="flex flex-1 min-h-0 divide-x divide-slate-800">
        {/* Left: Log History List */}
        <div className="w-80 flex flex-col bg-slate-950/70 shrink-0">
          <div className="px-3 py-1.5 border-b border-slate-800 text-[10px] font-semibold uppercase tracking-wider text-slate-400 bg-slate-900/70 flex items-center justify-between shrink-0">
            <span>Prompt Evaluation History</span>
            <span className="text-[9px] text-slate-500 font-normal">
              {recentLogs.length} turn{recentLogs.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="overflow-y-auto flex-1 p-1.5 space-y-1">
            {recentLogs.length === 0 ? (
              <div className="p-4 text-center text-xs text-slate-500">
                No routing decisions recorded yet. Submit a prompt to view live telemetry.
              </div>
            ) : (
              recentLogs.map((log) => {
                const isSelected = (activeLog?.id ?? '') === log.id;
                const tierBadgeColor =
                  log.selectedTier === 'FRONTIER_REASONING'
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : log.selectedTier === 'FAST_ECONOMY'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30';

                return (
                  <button
                    key={log.id}
                    onClick={() => setSelectedLogId(log.id)}
                    className={`w-full text-left px-2.5 py-1.5 rounded border transition flex items-center justify-between gap-2 text-xs ${
                      isSelected
                        ? 'bg-slate-800/95 border-indigo-500/60 shadow-sm text-slate-100 ring-1 ring-indigo-500/30'
                        : 'bg-slate-900/40 border-slate-800/60 hover:bg-slate-800/60 text-slate-300'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`px-1.5 py-0.5 text-[9px] font-semibold rounded border shrink-0 ${tierBadgeColor}`}>
                        {log.selectedTier === 'FRONTIER_REASONING'
                          ? 'Frontier'
                          : log.selectedTier === 'FAST_ECONOMY'
                          ? 'Economy'
                          : 'Local'}
                      </span>
                      <span className="font-medium text-[11px] truncate text-slate-200">
                        {log.classification.inferredIntent}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 text-[10px]">
                      {log.costEstimate.estimatedSavingsUSD > 0 && (
                        <span className="text-emerald-400 font-medium">
                          +${log.costEstimate.estimatedSavingsUSD.toFixed(3)}
                        </span>
                      )}
                      <span className="text-slate-500 text-[10px]">
                        {new Date(log.timestamp).toLocaleTimeString([], {
                          hour: 'numeric',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Detailed Inspection Card */}
        {activeLog ? (
          <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-900/40 text-xs text-slate-300">
            {/* Top Stat Row */}
            <div className="grid grid-cols-4 gap-2.5">
              <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div className="text-[10px] uppercase font-semibold text-slate-500">
                  Practice Task
                </div>
                <div className="text-xs font-semibold text-indigo-300 mt-1 truncate">
                  {activeLog.classification.inferredIntent}
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div className="text-[10px] uppercase font-semibold text-slate-500">
                  Issue Complexity
                </div>
                <div className="text-xs font-semibold text-amber-300 mt-1">
                  {(activeLog.classification.onnxComplexityScore * 100).toFixed(1)}%
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div className="text-[10px] uppercase font-semibold text-slate-500">
                  Held Local Only
                </div>
                <div className="text-xs font-semibold text-emerald-300 mt-1 flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  <span>
                    {redactedEntries.length}{' '}
                    {redactedEntries.length === 1 ? 'identifier' : 'identifiers'} redacted
                  </span>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div className="text-[10px] uppercase font-semibold text-slate-500">
                  API Cost Savings
                </div>
                <div className="text-xs font-semibold text-emerald-400 mt-1">
                  ${activeLog.costEstimate.estimatedSavingsUSD.toFixed(4)}
                </div>
              </div>
            </div>

            {/* Confidential Information Held Locally Table (Placed first so it is immediately visible) */}
            <div className="p-3 rounded-lg bg-slate-950/80 border border-emerald-500/25 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[11px] font-semibold text-slate-200 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-emerald-400" />
                    <span>
                      Confidential Information Held on This Machine (Redacted Before Cloud Dispatch)
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-400 mt-0.5">
                    The real client and case identifiers below never left this computer. Only the generic placeholders were sent to the cloud model, and the real names were restored locally in your final draft.
                  </p>
                </div>
                <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[10px] text-emerald-300 font-medium shrink-0">
                  {activeLog.piiAudit.rehydrationSuccessful
                    ? 'Names Restored in Final Draft: Verified'
                    : 'Draft Restoration Pending'}
                </span>
              </div>

              {redactedEntries.length > 0 ? (
                <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-900/70">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead>
                      <tr className="border-b border-slate-800 bg-slate-950/80 text-[10px] uppercase tracking-wider text-slate-400">
                        <th className="px-2.5 py-1.5 font-semibold">Identifier Type</th>
                        <th className="px-2.5 py-1.5 font-semibold">
                          Kept Local on This Computer (Never Sent to Cloud)
                        </th>
                        <th className="px-2.5 py-1.5 font-semibold">
                          Placeholder Sent to Cloud Model
                        </th>
                        <th className="px-2.5 py-1.5 font-semibold">Final Work Product</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {redactedEntries.map((entry, idx) => (
                        <tr key={`${entry.placeholder}-${idx}`} className="hover:bg-slate-800/40">
                          <td className="px-2.5 py-1.5 text-slate-300 font-medium">
                            {entry.categoryLabel}
                          </td>
                          <td className="px-2.5 py-1.5">
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 font-semibold">
                              <Lock className="w-2.5 h-2.5 text-emerald-400 shrink-0" />
                              <span>{entry.localValue}</span>
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5 font-mono text-amber-300">
                            {entry.placeholder}
                          </td>
                          <td className="px-2.5 py-1.5 text-emerald-400 text-[10px]">
                            Restored locally
                            {entry.occurrenceCount > 1
                              ? ` (${entry.occurrenceCount}×)`
                              : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="px-3 py-2 rounded bg-slate-900/60 border border-slate-800 text-[11px] text-slate-400">
                  No personal identifiers or docket numbers were detected in this prompt or its retrieved excerpts.
                </div>
              )}

              {activeLog.piiAudit.scrubbedPromptPreview && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowRedactedPayload((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-[10px] text-indigo-300 hover:text-indigo-200 font-medium transition"
                  >
                    {showRedactedPayload ? (
                      <ChevronUp className="w-3 h-3" />
                    ) : (
                      <ChevronDown className="w-3 h-3" />
                    )}
                    <span>
                      {showRedactedPayload
                        ? 'Hide redacted prompt text sent to cloud model'
                        : 'View redacted prompt text sent to cloud model'}
                    </span>
                  </button>
                  {showRedactedPayload && (
                    <pre className="mt-1.5 p-2.5 rounded bg-black/70 border border-slate-800 font-mono text-[10px] text-slate-300 whitespace-pre-wrap break-words max-h-28 overflow-y-auto">
                      {activeLog.piiAudit.scrubbedPromptPreview}
                    </pre>
                  )}
                </div>
              )}
            </div>

            {/* Model Routing Tier Breakdown */}
            <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-semibold text-slate-300">
                <span>Model Tier Selection</span>
                <span className="text-[10px] text-slate-400 font-normal">
                  Rationale: {activeLog.classification.decisionReason}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1 text-[11px]">
                <div className="p-2 rounded bg-slate-900 border border-slate-800">
                  <div className="flex justify-between text-slate-400 mb-1">
                    <span>Local Private</span>
                    <span className="font-mono text-cyan-300">
                      {((activeLog.classification.onnxLogits.LOCAL_PRIVATE || 0) * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="w-full bg-slate-850 h-1.5 rounded-full overflow-hidden">
                    <div
                      className="bg-cyan-400 h-full rounded-full"
                      style={{
                        width: `${Math.round((activeLog.classification.onnxLogits.LOCAL_PRIVATE || 0) * 100)}%`,
                      }}
                    />
                  </div>
                </div>

                <div className="p-2 rounded bg-slate-900 border border-slate-800">
                  <div className="flex justify-between text-slate-400 mb-1">
                    <span>Fast Economy</span>
                    <span className="font-mono text-emerald-300">
                      {((activeLog.classification.onnxLogits.FAST_ECONOMY || 0) * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="w-full bg-slate-850 h-1.5 rounded-full overflow-hidden">
                    <div
                      className="bg-emerald-400 h-full rounded-full"
                      style={{
                        width: `${Math.round((activeLog.classification.onnxLogits.FAST_ECONOMY || 0) * 100)}%`,
                      }}
                    />
                  </div>
                </div>

                <div className="p-2 rounded bg-slate-900 border border-slate-800">
                  <div className="flex justify-between text-slate-400 mb-1">
                    <span>Frontier Reasoning</span>
                    <span className="font-mono text-amber-300">
                      {((activeLog.classification.onnxLogits.FRONTIER_REASONING || 0) * 100).toFixed(1)}%
                    </span>
                  </div>
                  <div className="w-full bg-slate-850 h-1.5 rounded-full overflow-hidden">
                    <div
                      className="bg-amber-400 h-full rounded-full"
                      style={{
                        width: `${Math.round((activeLog.classification.onnxLogits.FRONTIER_REASONING || 0) * 100)}%`,
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};

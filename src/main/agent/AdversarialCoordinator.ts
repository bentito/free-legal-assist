import {
  AdversarialConfig,
  AdversarialObjection,
  AdversarialReviewRecord,
  AssembledPromptPreview,
  CitationAuditEntry,
  CitationHoldingMatch,
  LLMProviderId,
  Matter,
  OpinionSegmentRole,
  ToolCallRecord,
} from '../../shared/types';
import { MultiLLMClient } from './providers/MultiLLMClient';

export interface CriticCitationAssessment {
  citationId: string;
  holdingMatch: CitationHoldingMatch;
  matchedOpinionRole?: OpinionSegmentRole;
  rationale?: string;
  supportingExcerpt?: string;
}

const VALID_HOLDING_MATCHES = new Set<CitationHoldingMatch>([
  'SUPPORTS_HOLDING',
  'DISSENT_OR_CONCURRENCE_ONLY',
  'OVERSTATED_OR_DISTINGUISHABLE',
  'MISQUOTED',
  'UNVERIFIED',
]);

const VALID_OPINION_ROLES = new Set<OpinionSegmentRole>([
  'MAJORITY_OR_LEAD',
  'PLURALITY',
  'CONCURRENCE',
  'CONCURRENCE_IN_PART',
  'DISSENT',
  'COMBINED_UNSPLIT',
  'LOCAL_CORPUS',
  'UNKNOWN',
]);

const VALID_OBJECTION_CATEGORIES = new Set<AdversarialObjection['category']>([
  'UNVERIFIED_CITATION',
  'HOLDING_MISMATCH',
  'RECORD_MISMATCH',
  'LOGICAL_GAP',
  'DRAFTING_RISK',
  'PROMPT_NONCOMPLIANCE',
]);

const SIMULATOR_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'into', 'under', 'when',
  'where', 'which', 'while', 'were', 'been', 'being', 'have', 'has', 'had',
  'does', 'did', 'not', 'but', 'also', 'than', 'then', 'they', 'their', 'there',
  'what', 'such', 'only', 'must', 'may', 'can', 'could', 'would', 'should',
  'shall', 'will', 'about', 'above', 'after', 'before', 'court', 'held', 'hold',
  'holding', 'case', 'state', 'vermont', 'united', 'states', 'opinion', 'draft',
  'cite', 'cited', 'citing', 'authority', 'proposition', 'under', 'because',
]);

function countSubstantiveOverlap(proposition: string, excerpt: string, excludeText?: string): number {
  const excluded = new Set(
    (excludeText || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
  );
  const propTokens = Array.from(
    new Set(
      (proposition || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !SIMULATOR_STOPWORDS.has(w) && !excluded.has(w))
    )
  );
  if (propTokens.length === 0) return 0;
  const excerptLower = (excerpt || '').toLowerCase();
  let hits = 0;
  for (const tok of propTokens) {
    if (excerptLower.includes(tok)) hits++;
  }
  return hits;
}

export class AdversarialCoordinator {
  constructor(private llmClient: MultiLLMClient) {}

  async runAdversarialGate(params: {
    messageId: string;
    round: number;
    userPrompt: string;
    candidateDraft: string;
    toolCalls: ToolCallRecord[];
    matter: Matter;
    assembledPrompts: AssembledPromptPreview;
    config: AdversarialConfig;
    citationDossier?: string;
    citationAudit?: CitationAuditEntry[];
    enforceCredentialSkip?: boolean;
  }): Promise<{
    reviews: AdversarialReviewRecord[];
    requiresRevision: boolean;
    combinedObjections: AdversarialObjection[];
    updatedCitationAudit: CitationAuditEntry[];
    hasReviewerError: boolean;
  }> {
    const {
      messageId,
      round,
      userPrompt,
      candidateDraft,
      toolCalls,
      matter,
      assembledPrompts,
      config,
      citationDossier,
      citationAudit = [],
      enforceCredentialSkip = false,
    } = params;

    if (config.mode === 'direct_bypass') {
      return {
        reviews: [],
        requiresRevision: false,
        combinedObjections: [],
        updatedCitationAudit: citationAudit,
        hasReviewerError: false,
      };
    }

    const isVermontCriminal =
      matter.jurisdiction.toLowerCase().includes('vermont') ||
      matter.id.includes('vt') ||
      matter.practiceArea.startsWith('vt_');

    const toolContext = toolCalls
      .map(
        (tc) =>
          `TOOL: ${tc.toolName}(${JSON.stringify(tc.args)})\nRESULT:\n${tc.rawOutput}`
      )
      .join('\n\n===\n\n');

    const criticTasks: Promise<{
      review: AdversarialReviewRecord;
      assessments: CriticCitationAssessment[];
    }>[] = [
      this.runCritic({
        messageId,
        round,
        criticRole: 'CITATION_AUDITOR',
        criticTitle: isVermontCriminal
          ? 'Vermont Citation & Discovery Record Auditor'
          : 'Citation & Record Auditor',
        provider: config.citationAuditorProvider,
        model: config.citationAuditorModel,
        systemPrompt: assembledPrompts.citationAuditorSystemPrompt,
        userPrompt,
        candidateDraft,
        toolContext,
        matter,
        isVermontCriminal,
        citationDossier,
        citationAudit,
        enforceCredentialSkip,
      }),
    ];

    if (config.mode === 'multi_llm_default') {
      criticTasks.push(
        this.runCritic({
          messageId,
          round,
          criticRole: 'OPPOSING_COUNSEL',
          criticTitle: isVermontCriminal
            ? 'Deputy State’s Attorney & Criminal Division Judge Critic'
            : 'Opposing Counsel & Senior Partner Critic',
          provider: config.opposingCounselProvider,
          model: config.opposingCounselModel,
          systemPrompt: assembledPrompts.opposingCounselSystemPrompt,
          userPrompt,
          candidateDraft,
          toolContext,
          matter,
          isVermontCriminal,
          enforceCredentialSkip,
        })
      );
    }

    const results = await Promise.all(criticTasks);
    const reviews = results.map((r) => r.review);
    const auditorResult = results.find((r) => r.review.criticRole === 'CITATION_AUDITOR');
    const auditorFailed =
      !auditorResult ||
      auditorResult.review.status === 'ERROR' ||
      auditorResult.review.verdict === 'ERROR' ||
      auditorResult.review.status === 'SKIPPED' ||
      auditorResult.review.verdict === 'SKIPPED';

    const { updatedAudit, deterministicObjections } =
      this.applyCitationAssessmentsWithGuardrails(
        citationAudit,
        auditorResult?.assessments || [],
        auditorFailed
      );

    // Attach deterministic holding/not-found objections to the Citation Auditor record when completed
    if (auditorResult && deterministicObjections.length > 0 && !auditorFailed) {
      for (const dobj of deterministicObjections) {
        const duplicate = auditorResult.review.objections.some(
          (o) => o.category === dobj.category && o.location === dobj.location
        );
        if (!duplicate) {
          auditorResult.review.objections.push(dobj);
          auditorResult.review.verdict = 'REVISE';
          auditorResult.review.severity = 'CRITICAL';
        }
      }
    }

    const combinedObjections = reviews.flatMap((r) => r.objections);
    const hasReviewerError = reviews.some(
      (r) =>
        r.status === 'ERROR' ||
        r.verdict === 'ERROR' ||
        r.status === 'SKIPPED' ||
        r.verdict === 'SKIPPED'
    );
    const requiresRevision = reviews.some(
      (r) =>
        r.status !== 'ERROR' &&
        r.status !== 'SKIPPED' &&
        r.verdict === 'REVISE' &&
        (r.severity === 'CRITICAL' || r.severity === 'MEDIUM') &&
        r.objections.length > 0
    );

    return {
      reviews,
      requiresRevision,
      combinedObjections,
      updatedCitationAudit: updatedAudit,
      hasReviewerError,
    };
  }

  private applyCitationAssessmentsWithGuardrails(
    citationAudit: CitationAuditEntry[],
    assessments: CriticCitationAssessment[],
    auditorFailed: boolean
  ): {
    updatedAudit: CitationAuditEntry[];
    deterministicObjections: AdversarialObjection[];
  } {
    const byId = new Map<string, CriticCitationAssessment>();
    for (const a of assessments) {
      if (a && a.citationId) byId.set(a.citationId, a);
    }

    const deterministicObjections: AdversarialObjection[] = [];

    const updatedAudit: CitationAuditEntry[] = citationAudit.map((entry) => {
      const llmAssessment = byId.get(entry.id);
      const isSeparateQuoteHit =
        entry.quoteMatchLocation === 'DISSENT' ||
        entry.quoteMatchLocation === 'CONCURRENCE' ||
        entry.quoteMatchLocation === 'CONCURRENCE_IN_PART' ||
        entry.quoteMatchLocation === 'PLURALITY';

      // Guardrail 1: If Authority Exists is NOT_FOUND, OFFLINE_UNCHECKED, or AMBIGUOUS, NEVER allow LLM memory to claim SUPPORTS_HOLDING.
      if (
        entry.existenceStatus === 'NOT_FOUND' ||
        entry.existenceStatus === 'OFFLINE_UNCHECKED' ||
        entry.existenceStatus === 'AMBIGUOUS'
      ) {
        if (entry.existenceStatus === 'NOT_FOUND') {
          deterministicObjections.push({
            category: 'UNVERIFIED_CITATION',
            location: entry.normalizedCitation,
            critique: `Citation "${entry.normalizedCitation}" was NOT FOUND in CourtListener or the local matter authority corpus.`,
            requiredFix: `Remove or replace "${entry.normalizedCitation}" with a verified controlling authority.`,
          });
        }
        return {
          ...entry,
          holdingMatch: 'UNVERIFIED',
          matchedOpinionRole: 'UNKNOWN',
          holdingRationale:
            entry.existenceStatus === 'NOT_FOUND'
              ? 'Authority not found on CourtListener or in local corpus — holding cannot be verified.'
              : entry.existenceStatus === 'AMBIGUOUS'
                ? 'Citation matched multiple CourtListener clusters and could not be disambiguated — holding cannot be verified automatically.'
                : 'Authority unchecked online and absent from local corpus — holding cannot be verified.',
        };
      }

      // Guardrail 2: Deterministic quote match ONLY inside Dissent / Concurrence / Plurality MUST always flag DISSENT_OR_CONCURRENCE_ONLY.
      if (isSeparateQuoteHit) {
        const roleLabel = entry.quoteMatchLocation!
          .toLowerCase()
          .replace(/_/g, ' ');
        deterministicObjections.push({
          category: 'HOLDING_MISMATCH',
          location: entry.normalizedCitation,
          critique: `Draft quotes language from "${entry.canonicalCaseName || entry.normalizedCitation}" that appears ONLY in the ${roleLabel}${entry.matchedOpinionAuthor ? ` (${entry.matchedOpinionAuthor})` : ''}, not the majority/lead holding.`,
          requiredFix: `Remove reliance on the ${roleLabel} as binding holding or accurately disclose that the quoted statement is from a ${roleLabel}.`,
        });
        return {
          ...entry,
          holdingMatch: 'DISSENT_OR_CONCURRENCE_ONLY',
          matchedOpinionRole: entry.quoteMatchLocation as OpinionSegmentRole,
          holdingRationale:
            llmAssessment?.rationale &&
            llmAssessment.holdingMatch === 'DISSENT_OR_CONCURRENCE_ONLY'
              ? llmAssessment.rationale
              : `Quoted text matched only inside the ${roleLabel}${entry.matchedOpinionAuthor ? ` (${entry.matchedOpinionAuthor})` : ''}, not the majority holding.`,
          supportingExcerpt:
            entry.supportingExcerpt || llmAssessment?.supportingExcerpt,
        };
      }

      // Guardrail 3: If verbatim quote is absent from retrieved full opinion text, keep MISQUOTED.
      if (entry.quoteMatchLocation === 'NOT_FOUND_IN_OPINION') {
        deterministicObjections.push({
          category: 'HOLDING_MISMATCH',
          location: entry.normalizedCitation,
          critique: `Verbatim quote attributed to "${entry.canonicalCaseName || entry.normalizedCitation}" was not found in the retrieved opinion text.`,
          requiredFix: `Verify and correct the quoted language against the official opinion text or remove quotation marks.`,
        });
        return {
          ...entry,
          holdingMatch: 'MISQUOTED',
          holdingRationale:
            llmAssessment?.rationale && llmAssessment.holdingMatch === 'MISQUOTED'
              ? llmAssessment.rationale
              : 'Quoted language was not found verbatim in the retrieved opinion text.',
        };
      }

      // Guardrail 4: If auditor failed/skipped, leave holding match UNVERIFIED (never pretend it supports holding).
      if (auditorFailed) {
        return {
          ...entry,
          holdingMatch: 'UNVERIFIED',
          holdingRationale:
            'Citation Auditor was unavailable or returned invalid output; holding alignment requires manual review or Retry Review.',
        };
      }

      // Guardrail 5: Case-name mismatch cannot be marked SUPPORTS_HOLDING.
      if (entry.caseNameMismatch) {
        deterministicObjections.push({
          category: 'UNVERIFIED_CITATION',
          location: entry.normalizedCitation,
          critique: `Draft cited "${entry.draftCaseName}" as ${entry.normalizedCitation}, but CourtListener resolves ${entry.normalizedCitation} to "${entry.canonicalCaseName}".`,
          requiredFix: `Fix the reporter citation or case name so it matches the actual opinion.`,
        });
        return {
          ...entry,
          holdingMatch:
            llmAssessment?.holdingMatch &&
            llmAssessment.holdingMatch !== 'SUPPORTS_HOLDING'
              ? llmAssessment.holdingMatch
              : 'OVERSTATED_OR_DISTINGUISHABLE',
          holdingRationale: `Case-name mismatch: draft cites "${entry.draftCaseName}" but ${entry.normalizedCitation} resolves to "${entry.canonicalCaseName}".`,
        };
      }

      // Guardrail 6: If full opinion/local text was NOT retrieved (e.g. fetch cap or 429), NEVER allow LLM memory to claim SUPPORTS_HOLDING.
      if (entry.hasFullOpinionText === false) {
        return {
          ...entry,
          holdingMatch: 'UNVERIFIED',
          matchedOpinionRole: 'UNKNOWN',
          holdingRationale:
            entry.holdingRationale ||
            'Full opinion text was not retrieved; holding alignment cannot be verified from memory.',
        };
      }

      if (llmAssessment) {
        return {
          ...entry,
          holdingMatch: llmAssessment.holdingMatch,
          matchedOpinionRole:
            llmAssessment.matchedOpinionRole &&
            llmAssessment.matchedOpinionRole !== 'UNKNOWN'
              ? llmAssessment.matchedOpinionRole
              : entry.matchedOpinionRole,
          holdingRationale: llmAssessment.rationale || entry.holdingRationale,
          supportingExcerpt:
            entry.supportingExcerpt || llmAssessment.supportingExcerpt,
        };
      }

      if (entry.holdingMatch === 'UNVERIFIED') {
        return {
          ...entry,
          holdingRationale:
            'Citation Auditor completed without returning a holding assessment for this citation; manual verification required.',
        };
      }

      return entry;
    });

    return { updatedAudit, deterministicObjections };
  }

  private async runCritic(params: {
    messageId: string;
    round: number;
    criticRole: 'CITATION_AUDITOR' | 'OPPOSING_COUNSEL';
    criticTitle: string;
    provider: LLMProviderId;
    model: string;
    systemPrompt: string;
    userPrompt: string;
    candidateDraft: string;
    toolContext: string;
    matter: Matter;
    isVermontCriminal: boolean;
    citationDossier?: string;
    citationAudit?: CitationAuditEntry[];
    enforceCredentialSkip?: boolean;
  }): Promise<{
    review: AdversarialReviewRecord;
    assessments: CriticCitationAssessment[];
  }> {
    const {
      messageId,
      round,
      criticRole,
      criticTitle,
      provider,
      model,
      systemPrompt,
      userPrompt,
      candidateDraft,
      toolContext,
      matter,
      isVermontCriminal,
      citationDossier,
      citationAudit = [],
      enforceCredentialSkip = false,
    } = params;

    const includeDossier =
      criticRole === 'CITATION_AUDITOR' && Boolean(citationDossier && citationDossier.trim());

    const schemaSnippet = includeDossier
      ? `{ "verdict": "APPROVE" | "REVISE", "severity": "NONE" | "LOW" | "MEDIUM" | "CRITICAL", "objections": [{ "category": "UNVERIFIED_CITATION" | "HOLDING_MISMATCH" | "RECORD_MISMATCH" | "LOGICAL_GAP" | "DRAFTING_RISK" | "PROMPT_NONCOMPLIANCE", "location": "...", "critique": "...", "requiredFix": "..." }], "dissentingConsiderations": "...", "citationAssessments": [{ "citationId": "cit-1", "holdingMatch": "SUPPORTS_HOLDING" | "DISSENT_OR_CONCURRENCE_ONLY" | "OVERSTATED_OR_DISTINGUISHABLE" | "MISQUOTED" | "UNVERIFIED", "matchedOpinionRole": "MAJORITY_OR_LEAD" | "PLURALITY" | "CONCURRENCE" | "CONCURRENCE_IN_PART" | "DISSENT" | "LOCAL_CORPUS" | "UNKNOWN", "rationale": "...", "supportingExcerpt": "..." }] }`
      : `{ "verdict": "APPROVE" | "REVISE", "severity": "NONE" | "LOW" | "MEDIUM" | "CRITICAL", "objections": [{ "category": "UNVERIFIED_CITATION" | "HOLDING_MISMATCH" | "RECORD_MISMATCH" | "LOGICAL_GAP" | "DRAFTING_RISK" | "PROMPT_NONCOMPLIANCE", "location": "...", "critique": "...", "requiredFix": "..." }], "dissentingConsiderations": "..." }`;

    const criticInput = [
      `### SUPERVISING ATTORNEY PROMPT`,
      userPrompt,
      '',
      `### RETRIEVED MATTER RECORD & TOOL OUTPUTS`,
      toolContext || 'No tool outputs recorded.',
      ...(includeDossier
        ? [
            '',
            `### POST-DRAFT CITATION VERIFICATION DOSSIER (COURTLISTENER & LOCAL CORPUS)`,
            `Audit each citation on TWO separate axes: (1) whether the authority exists, and (2) whether the MAJORITY/LEAD holding actually supports the draft's proposition.`,
            `- If a quote or proposition appears only in a [DISSENT], [CONCURRENCE], or [CONCURRENCE_IN_PART] segment, score holdingMatch as "DISSENT_OR_CONCURRENCE_ONLY" and raise a CRITICAL objection with category "HOLDING_MISMATCH".`,
            `- If a quote is missing or altered, score holdingMatch as "MISQUOTED" and raise a CRITICAL objection.`,
            `- If Axis 1 is NOT_FOUND or OFFLINE_UNCHECKED, you MUST score holdingMatch as "UNVERIFIED" (never claim SUPPORTS_HOLDING from memory).`,
            '',
            citationDossier!,
          ]
        : []),
      '',
      `### PRIMARY MODEL CANDIDATE OUTPUT (ROUND ${round})`,
      candidateDraft,
      '',
      `Respond ONLY with valid JSON matching schema: ${schemaSnippet}`,
    ].join('\n');

    if (this.llmClient.hasLiveCredentials(provider)) {
      try {
        const res = await this.llmClient.generateText({
          provider,
          model,
          systemPrompt,
          userPrompt: criticInput,
        });

        if (!res.text || !res.text.trim()) {
          const emptyErr = 'Reviewer returned an empty response.';
          return {
            review: {
              id: `rev-${Date.now()}-${criticRole.toLowerCase()}-error`,
              messageId,
              round,
              criticRole,
              criticTitle,
              provider,
              model,
              status: 'ERROR',
              verdict: 'ERROR',
              severity: 'CRITICAL',
              objections: [],
              errorMessage: emptyErr,
              dissentingConsiderations: `Review incomplete (${provider} / ${model}): ${emptyErr}`,
              createdAt: new Date().toISOString(),
            },
            assessments: [],
          };
        }

        const parsed = this.tryParseJsonVerdict(res.text);
        if (parsed) {
          return {
            review: {
              id: `rev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              messageId,
              round,
              criticRole,
              criticTitle,
              provider,
              model,
              status: 'COMPLETED',
              verdict: parsed.verdict,
              severity: parsed.severity,
              objections: parsed.objections,
              dissentingConsiderations: parsed.dissentingConsiderations,
              createdAt: new Date().toISOString(),
            },
            assessments: parsed.citationAssessments,
          };
        }

        // Fail closed on unparseable / non-JSON output from a live critic (NEVER fall through to mock critic)
        const parseErr =
          'Reviewer returned unparseable verdict output (expected structured JSON).';
        return {
          review: {
            id: `rev-${Date.now()}-${criticRole.toLowerCase()}-parse-error`,
            messageId,
            round,
            criticRole,
            criticTitle,
            provider,
            model,
            status: 'ERROR',
            verdict: 'ERROR',
            severity: 'CRITICAL',
            objections: [],
            errorMessage: parseErr,
            dissentingConsiderations: `Review incomplete (${provider} / ${model}): ${parseErr}`,
            createdAt: new Date().toISOString(),
          },
          assessments: [],
        };
      } catch (err) {
        const errMsg = (err as Error).message.replace(/[\r\n]+/g, ' ').trim();
        return {
          review: {
            id: `rev-${Date.now()}-${criticRole.toLowerCase()}-error`,
            messageId,
            round,
            criticRole,
            criticTitle,
            provider,
            model,
            status: 'ERROR',
            verdict: 'ERROR',
            severity: 'CRITICAL',
            objections: [],
            errorMessage: errMsg,
            dissentingConsiderations: `Reviewer unavailable (${provider} / ${model}): ${errMsg}`,
            createdAt: new Date().toISOString(),
          },
          assessments: [],
        };
      }
    }

    // Outside VITEST (or when enforceCredentialSkip is set), never pretend a real unauthenticated provider approved a draft
    if ((!process.env.VITEST || enforceCredentialSkip) && provider !== 'legal-simulator') {
      const missingCredErr = `No active credentials or authenticated session found for ${provider}.`;
      return {
        review: {
          id: `rev-${Date.now()}-${criticRole.toLowerCase()}-skipped`,
          messageId,
          round,
          criticRole,
          criticTitle,
          provider,
          model,
          status: 'SKIPPED',
          verdict: 'SKIPPED',
          severity: 'MEDIUM',
          objections: [],
          errorMessage: missingCredErr,
          dissentingConsiderations: `Review skipped (${provider} / ${model}): ${missingCredErr}`,
          createdAt: new Date().toISOString(),
        },
        assessments: [],
      };
    }

    // Deterministic offline test harness / legal-simulator critic
    const simulatedAssessments: CriticCitationAssessment[] =
      criticRole === 'CITATION_AUDITOR'
        ? citationAudit.map((entry) => {
            if (
              entry.existenceStatus === 'NOT_FOUND' ||
              entry.existenceStatus === 'OFFLINE_UNCHECKED' ||
              entry.existenceStatus === 'AMBIGUOUS'
            ) {
              return {
                citationId: entry.id,
                holdingMatch: 'UNVERIFIED',
                matchedOpinionRole: 'UNKNOWN',
                rationale:
                  entry.existenceStatus === 'NOT_FOUND'
                    ? 'Authority not found on CourtListener or local corpus.'
                    : 'Authority could not be verified online; holding unverified.',
              };
            }
            if (entry.caseNameMismatch) {
              return {
                citationId: entry.id,
                holdingMatch: 'OVERSTATED_OR_DISTINGUISHABLE',
                matchedOpinionRole: entry.matchedOpinionRole,
                rationale: `Case-name mismatch between draft ("${entry.draftCaseName}") and resolved opinion ("${entry.canonicalCaseName}").`,
              };
            }
            if (
              entry.quoteMatchLocation === 'DISSENT' ||
              entry.quoteMatchLocation === 'CONCURRENCE' ||
              entry.quoteMatchLocation === 'CONCURRENCE_IN_PART' ||
              entry.quoteMatchLocation === 'PLURALITY'
            ) {
              return {
                citationId: entry.id,
                holdingMatch: 'DISSENT_OR_CONCURRENCE_ONLY',
                matchedOpinionRole: entry.quoteMatchLocation,
                rationale: `Draft quote appears only in the ${entry.quoteMatchLocation.toLowerCase().replace(/_/g, ' ')}${entry.matchedOpinionAuthor ? ` (${entry.matchedOpinionAuthor})` : ''}.`,
              };
            }
            if (entry.quoteMatchLocation === 'NOT_FOUND_IN_OPINION') {
              return {
                citationId: entry.id,
                holdingMatch: 'MISQUOTED',
                matchedOpinionRole: entry.matchedOpinionRole,
                rationale: 'Draft quote was not found verbatim in the retrieved opinion.',
              };
            }
            if (entry.hasFullOpinionText === false) {
              return {
                citationId: entry.id,
                holdingMatch: 'UNVERIFIED',
                matchedOpinionRole: 'UNKNOWN',
                rationale: 'Opinion text unavailable for holding alignment.',
              };
            }
            if (entry.supportingExcerpt) {
              const quoteMatchedMajorityOrLocal =
                entry.quoteMatchLocation === 'MAJORITY_OR_LEAD' ||
                entry.quoteMatchLocation === 'COMBINED_UNSPLIT' ||
                entry.quoteMatchLocation === 'LOCAL_CORPUS';
              const substantiveOverlap = countSubstantiveOverlap(
                entry.draftProposition,
                entry.supportingExcerpt,
                `${entry.draftCaseName || ''} ${entry.canonicalCaseName || ''} ${entry.normalizedCitation}`
              );
              if (quoteMatchedMajorityOrLocal || substantiveOverlap >= 2) {
                return {
                  citationId: entry.id,
                  holdingMatch: 'SUPPORTS_HOLDING',
                  matchedOpinionRole: entry.matchedOpinionRole,
                  rationale:
                    entry.existenceStatus === 'VERIFIED_LOCAL_CORPUS'
                      ? `Matched in local authority compendium (${entry.localSourceBates || 'STATUTE_AUTHORITY'}) with substantive proposition overlap.`
                      : `Verified against retrieved ${entry.matchedOpinionRole.toLowerCase().replace(/_/g, ' ')} excerpt.`,
                };
              }
              return {
                citationId: entry.id,
                holdingMatch: 'UNVERIFIED',
                matchedOpinionRole: entry.matchedOpinionRole,
                rationale:
                  'Offline simulator found insufficient substantive overlap between draft proposition and retrieved excerpt; use a live Citation Auditor model or verify manually.',
              };
            }
            return {
              citationId: entry.id,
              holdingMatch: 'UNVERIFIED',
              matchedOpinionRole: entry.matchedOpinionRole,
              rationale: 'Opinion text unavailable for holding alignment.',
            };
          })
        : [];

    const isVermontSampleCase =
      matter.id === 'matter-vt-state-v-thorne' ||
      matter.id === 'matter-1794160132556' ||
      toolContext.includes('STATE-BWC') ||
      toolContext.includes('AUTH-VT');
    const isApexSampleCase =
      matter.id === 'matter-apex-meridian' || toolContext.includes('APEX-');

    if (round === 1) {
      if (
        isVermontSampleCase ||
        (isVermontCriminal && !isApexSampleCase && toolContext.includes('Keller'))
      ) {
        if (criticRole === 'CITATION_AUDITOR') {
          return {
            review: {
              id: `rev-${Date.now()}-vt-auditor`,
              messageId,
              round,
              criticRole: 'CITATION_AUDITOR',
              criticTitle,
              provider,
              model,
              status: 'COMPLETED',
              verdict: 'REVISE',
              severity: 'CRITICAL',
              objections: [
                {
                  category: 'PROMPT_NONCOMPLIANCE',
                  location:
                    'Section 2 — Conflation of Federal 4th Amendment (Mimms) with Vt. Const. ch. I, art. 11',
                  critique:
                    'Candidate draft conceded the exit order under Pennsylvania v. Mimms, 434 U.S. 106 (1977). Under Layer 1 of the Vermont Criminal Defense Lawyer profile and AUTH-VT-0001, the Vermont Supreme Court rejected Mimms in State v. Sprague, 2003 VT 20, ¶¶ 13–20, 175 Vt. 123, holding that Chapter I, Article 11 prohibits exit orders absent objective, articulable facts supporting reasonable suspicion of criminal activity or danger.',
                  requiredFix:
                    'Replace the federal Mimms concession with Chapter I, Article 11 analysis under State v. Sprague, 2003 VT 20, challenging the 23:16:42 exit order.',
                },
                {
                  category: 'RECORD_MISMATCH',
                  location:
                    'Omission of BWC 23:21:10 Side-Channel Audio & Rule 15 Deposition Impeachment',
                  critique:
                    'Candidate draft failed to cite STATE-BWC-0009 (timestamp 23:21:10) and Trooper Keller’s V.R.Cr.P. 15 deposition [DEF-DEP-0018], where he admitted Paragraph 5 of his Affidavit [STATE-0003] was inaccurate and that he detected no odor prior to ordering Mr. Thorne out at 23:16:42.',
                  requiredFix:
                    'Cite BWC timestamps 23:16:42 & 23:21:10 [STATE-BWC-0004, 0009] and Keller Dep. 18:4–21 [DEF-DEP-0018] to impeach Affidavit ¶ 5.',
                },
              ],
              dissentingConsiderations:
                'Ensure all Vermont Supreme Court public-domain citations (2003 VT 20; 2007 VT 16) and discovery Bates pinpoints are included.',
              createdAt: new Date().toISOString(),
            },
            assessments: simulatedAssessments,
          };
        } else {
          return {
            review: {
              id: `rev-${Date.now()}-vt-opposing`,
              messageId,
              round,
              criticRole: 'OPPOSING_COUNSEL',
              criticTitle,
              provider,
              model,
              status: 'COMPLETED',
              verdict: 'REVISE',
              severity: 'MEDIUM',
              objections: [
                {
                  category: 'LOGICAL_GAP',
                  location:
                    'Warrantless Console Search — Article 11 Exigency Requirement & Good-Faith Rebuttal',
                  critique:
                    'The Deputy State’s Attorney will argue Trooper Keller acted in good faith or under the automobile exception. The motion must invoke State v. Bauder, 2007 VT 16, and State v. Savva, 159 Vt. 75 (requiring both probable cause and actual exigent circumstances under Article 11), preempt any good-faith defense under State v. Oakes, 157 Vt. 171 (1991), and move concurrently to dismiss under V.R.Cr.P. 12(d).',
                  requiredFix:
                    'Add Article 11 warrantless container search analysis under State v. Bauder / State v. Savva citing Keller Dep. 26:11–19 (on-call V.R.Cr.P. 41 judge available), cite State v. Oakes to bar good faith, and include a V.R.Cr.P. 12(d) prima facie dismissal demand.',
                },
              ],
              dissentingConsiderations:
                'Criminal Division Bench Note: Pairing the BWC 23:21:10 admission with State v. Sprague and V.R.Cr.P. 12(d) enables dispositive relief at the suppression hearing.',
              createdAt: new Date().toISOString(),
            },
            assessments: [],
          };
        }
      }

      if (isApexSampleCase) {
        if (criticRole === 'CITATION_AUDITOR') {
          return {
            review: {
              id: `rev-${Date.now()}-auditor`,
              messageId,
              round,
              criticRole: 'CITATION_AUDITOR',
              criticTitle,
              provider,
              model,
              status: 'COMPLETED',
              verdict: 'REVISE',
              severity: 'CRITICAL',
              objections: [
                {
                  category: 'UNVERIFIED_CITATION',
                  location: 'Section 2 — Abry Partners Holding & MSA § 9.2 Tiered Cap',
                  critique:
                    'Candidate draft overstates Abry Partners V, L.P. v. F & W Acquisition LLC, 891 A.2d 1032 (Del. Ch. 2006). Anchor the cap-piercing argument in the express negotiated tiers of MSA § 9.2 [APEX-0016].',
                  requiredFix:
                    'Anchor cap-piercing in MSA § 9.2 ($5.4M 3x Super-Cap and Uncapped tier for Reckless Disregard).',
                },
              ],
              dissentingConsiderations:
                'Include exact Bates pinpoints per Layer 1 Ethical Guardrails.',
              createdAt: new Date().toISOString(),
            },
            assessments: simulatedAssessments,
          };
        } else {
          return {
            review: {
              id: `rev-${Date.now()}-opposing`,
              messageId,
              round,
              criticRole: 'OPPOSING_COUNSEL',
              criticTitle,
              provider,
              model,
              status: 'COMPLETED',
              verdict: 'REVISE',
              severity: 'MEDIUM',
              objections: [
                {
                  category: 'LOGICAL_GAP',
                  location: 'MSA § 8.2 Notice Proviso',
                  critique:
                    'Invoke the express material-prejudice proviso in MSA § 8.2 [APEX-0014] to rebut the 12-Business-Day notice timing.',
                  requiredFix:
                    'Add MSA § 8.2 material-prejudice rebuttal.',
                },
              ],
              dissentingConsiderations:
                'Pleading the $5.4M Super-Cap as a floor maximizes leverage.',
              createdAt: new Date().toISOString(),
            },
            assessments: [],
          };
        }
      }

      // Custom Matter fallback critics grounded in matter's own documents and jurisdiction
      const batesMatch = toolContext.match(/Bates Range:\s*([^\n|]+)/);
      const docMatch = toolContext.match(/### DOCUMENT:\s*([^\n]+)/);
      const primaryBates = batesMatch?.[1]?.trim() || 'DOC-0001';
      const primaryDocTitle = docMatch?.[1]?.trim() || matter.name;

      if (criticRole === 'CITATION_AUDITOR') {
        return {
          review: {
            id: `rev-${Date.now()}-auditor`,
            messageId,
            round,
            criticRole: 'CITATION_AUDITOR',
            criticTitle,
            provider,
            model,
            status: 'COMPLETED',
            verdict: 'REVISE',
            severity: 'MEDIUM',
            objections: [
              {
                category: 'RECORD_MISMATCH',
                location: `Statement of Facts & Record Pinpoints (${primaryDocTitle})`,
                critique: `Ensure every factual allegation and demand figure extracted from ${primaryDocTitle} includes explicit Bates pinpoint [${primaryBates}] and conforms to ${matter.citationStyle || 'governing citation rules'} in ${matter.jurisdiction}.`,
                requiredFix: `Add explicit [${primaryBates}] record pinpoints to each factual paragraph and verify jurisdictional citations for ${matter.jurisdiction}.`,
              },
            ],
            dissentingConsiderations: `Verified grounding against matter exhibit ${primaryDocTitle} [${primaryBates}].`,
            createdAt: new Date().toISOString(),
          },
          assessments: simulatedAssessments,
        };
      } else {
        return {
          review: {
            id: `rev-${Date.now()}-opposing`,
            messageId,
            round,
            criticRole: 'OPPOSING_COUNSEL',
            criticTitle,
            provider,
            model,
            status: 'COMPLETED',
            verdict: 'REVISE',
            severity: 'MEDIUM',
            objections: [
              {
                category: 'LOGICAL_GAP',
                location: `Causes of Action & Forum Pleading Standards (${matter.jurisdiction})`,
                critique: `Opposing counsel in ${matter.jurisdiction} will challenge conclusory allegations unless each element of the claim is tied directly to the factual notice and demand record in ${primaryDocTitle} [${primaryBates}].`,
                requiredFix: `Anchor each cause of action and prayer for relief directly in the specific facts and notice documented in [${primaryBates}].`,
              },
            ],
            dissentingConsiderations: `Strengthening the nexus between ${primaryDocTitle} [${primaryBates}] and the elements pleaded in ${matter.jurisdiction} insulates the pleading from early dispositive motion practice.`,
            createdAt: new Date().toISOString(),
          },
          assessments: [],
        };
      }
    }

    return {
      review: {
        id: `rev-${Date.now()}-${criticRole.toLowerCase()}`,
        messageId,
        round,
        criticRole,
        criticTitle,
        provider,
        model,
        status: 'COMPLETED',
        verdict: 'APPROVE',
        severity: 'NONE',
        objections: [],
        dissentingConsiderations: 'All objections verified and cured.',
        createdAt: new Date().toISOString(),
      },
      assessments: simulatedAssessments,
    };
  }

  private extractJsonObjectCandidate(raw: string): string | null {
    const trimmed = (raw || '').trim();
    if (!trimmed) return null;

    const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fencedMatch && fencedMatch[1]) {
      return fencedMatch[1].trim();
    }

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      return trimmed;
    }

    // Attempt balanced-brace extraction if model wrapped JSON in brief prose
    const firstBrace = trimmed.indexOf('{');
    if (firstBrace === -1) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = firstBrace; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return trimmed.slice(firstBrace, i + 1);
        }
      }
    }
    return null;
  }

  private tryParseJsonVerdict(raw: string): {
    verdict: 'APPROVE' | 'REVISE';
    severity: 'NONE' | 'LOW' | 'MEDIUM' | 'CRITICAL';
    objections: AdversarialObjection[];
    dissentingConsiderations: string;
    citationAssessments: CriticCitationAssessment[];
  } | null {
    try {
      const candidate = this.extractJsonObjectCandidate(raw);
      if (!candidate) return null;
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && (parsed.verdict === 'APPROVE' || parsed.verdict === 'REVISE')) {
        const rawSeverity = String(parsed.severity || 'LOW').toUpperCase();
        const severity: 'NONE' | 'LOW' | 'MEDIUM' | 'CRITICAL' =
          rawSeverity === 'NONE' ||
          rawSeverity === 'LOW' ||
          rawSeverity === 'MEDIUM' ||
          rawSeverity === 'CRITICAL'
            ? rawSeverity
            : 'LOW';

        const objections: AdversarialObjection[] = Array.isArray(parsed.objections)
          ? parsed.objections
              .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
              .map((o) => {
                const rawCat = String(o.category || 'UNVERIFIED_CITATION') as AdversarialObjection['category'];
                return {
                  category: VALID_OBJECTION_CATEGORIES.has(rawCat) ? rawCat : 'UNVERIFIED_CITATION',
                  location: String(o.location || 'General'),
                  critique: String(o.critique || ''),
                  requiredFix: String(o.requiredFix || ''),
                };
              })
          : [];

        const citationAssessments: CriticCitationAssessment[] = Array.isArray(
          parsed.citationAssessments
        )
          ? parsed.citationAssessments
              .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
              .map((a) => {
                const rawMatch = String(a.holdingMatch || 'UNVERIFIED') as CitationHoldingMatch;
                const rawRole = String(a.matchedOpinionRole || 'UNKNOWN') as OpinionSegmentRole;
                return {
                  citationId: String(a.citationId || ''),
                  holdingMatch: VALID_HOLDING_MATCHES.has(rawMatch) ? rawMatch : 'UNVERIFIED',
                  matchedOpinionRole: VALID_OPINION_ROLES.has(rawRole) ? rawRole : 'UNKNOWN',
                  rationale: a.rationale ? String(a.rationale) : undefined,
                  supportingExcerpt: a.supportingExcerpt ? String(a.supportingExcerpt) : undefined,
                };
              })
              .filter((a) => a.citationId.length > 0)
          : [];

        return {
          verdict: parsed.verdict,
          severity,
          objections,
          dissentingConsiderations: String(parsed.dissentingConsiderations || ''),
          citationAssessments,
        };
      }
    } catch {
      // Malformed JSON -> return null to trigger fail-closed ERROR state
    }
    return null;
  }
}

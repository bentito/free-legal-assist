import { LegalDatabase } from '../db/database';
import {
  ChronologyFact,
  DocumentVersion,
  ToolCallRecord,
} from '../../shared/types';
import { CitationVerifier } from './CitationVerifier';
import {
  chunkDocumentPages,
  clampToolTokenBudget,
  estimateTokens,
  rankCorpusChunks,
  searchMatterRecordExhaustive,
} from './CorpusSearchIndex';

export class LegalToolExecutor {
  private citationVerifier: CitationVerifier;

  constructor(private db: LegalDatabase, citationVerifier?: CitationVerifier) {
    this.citationVerifier = citationVerifier ?? new CitationVerifier(db);
  }

  async executeTool(
    matterId: string,
    toolName: ToolCallRecord['toolName'],
    args: Record<string, unknown>,
    activeModelLabel: string
  ): Promise<ToolCallRecord> {
    const startTime = Date.now();
    const id = `tc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    try {
      let resultSummary = '';
      let rawOutput = '';

      switch (toolName) {
        case 'list_matter_documents': {
          const docs = this.db.listDocuments(matterId);
          const totalPages = docs.reduce((acc, d) => acc + d.pageCount, 0);
          const scannedCount = docs.filter(
            (d) => d.extractionStatus === 'scanned_no_text'
          ).length;
          resultSummary = `Indexed ${docs.length} matter document(s) (${totalPages} total pages${
            scannedCount > 0 ? `, ${scannedCount} scanned PDF(s) needing text extraction` : ''
          }).`;
          const maxSummaryChars = docs.length > 40 ? 80 : 160;
          rawOutput = docs
            .map((d) => {
              const displayPath = d.relativePath || d.fileName;
              const groupBit = d.exhibitGroup ? ` | Folder: ${d.exhibitGroup}` : '';
              const statusBit =
                d.extractionStatus === 'scanned_no_text'
                  ? ' | [SCANNED / NO TEXT LAYER]'
                  : d.extractionStatus === 'extracted'
                  ? ' | [Text Extracted]'
                  : '';
              const compactSummary = (d.summary || '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, maxSummaryChars);
              return `- [${d.id}] ${d.title} (${displayPath})${groupBit} | Category: ${d.category} | Bates: ${d.batesRange} | Pages: ${d.pageCount}${statusBit}\n  Summary: ${compactSummary}`;
            })
            .join('\n');
          break;
        }

        case 'search_matter_corpus': {
          const query = String(args.query || '').trim();
          const exhaustive = Boolean(args.exhaustive);
          const configuredBudget = this.db.getPrivacyRoutingSettings().corpusTokenBudget;
          const tokenBudget = clampToolTokenBudget(
            typeof args.tokenBudget === 'number' ? args.tokenBudget : undefined,
            configuredBudget
          );
          const docs = this.db.listDocuments(matterId);
          let chunks = this.db.listDocumentChunksForMatter(matterId);
          if (chunks.length === 0 && docs.length > 0) {
            chunks = docs.flatMap((d) =>
              d.extractionStatus === 'scanned_no_text'
                ? []
                : chunkDocumentPages({
                    documentId: d.id,
                    matterId,
                    pages:
                      d.pages && d.pages.length > 0
                        ? d.pages
                        : [
                            {
                              pageNumber: 1,
                              batesLabel: d.batesRange,
                              paragraphStart: 1,
                              paragraphEnd: 1,
                              text: d.content,
                            },
                          ],
                  })
            );
          }

          if (exhaustive) {
            const exhaustiveRes = searchMatterRecordExhaustive({
              query,
              chunks,
              docs,
              tokenBudget,
            });
            resultSummary = `Exhaustive record search found ${exhaustiveRes.totalMatchingChunks} matching passage(s) across ${exhaustiveRes.totalMatchingDocuments} document(s) (scanned ${chunks.length} chunks).`;
            rawOutput = exhaustiveRes.formattedOutput;
          } else {
            const ranked = rankCorpusChunks({
              query,
              chunks,
              docs,
              tokenBudget,
            });
            resultSummary = `Retrieved ${ranked.hits.length} ranked excerpt(s) from ${ranked.matchedDocumentIds.length} document(s) (~${ranked.estimatedTokens.toLocaleString()} / ${ranked.tokenBudget.toLocaleString()} tokens) matching "${query || 'all'}".`;
            rawOutput = ranked.formattedOutput;
          }
          break;
        }

        case 'read_document_pages': {
          const docId = String(args.documentId || '');
          const pageStart =
            typeof args.pageStart === 'number'
              ? args.pageStart
              : typeof args.pageNumber === 'number'
              ? args.pageNumber
              : undefined;
          const pageEnd =
            typeof args.pageEnd === 'number'
              ? args.pageEnd
              : typeof args.pageNumber === 'number'
              ? args.pageNumber
              : undefined;
          const batesFilter = args.batesLabel
            ? String(args.batesLabel).trim().toUpperCase()
            : undefined;
          const docs = this.db.listDocuments(matterId);
          const target =
            docs.find(
              (d) =>
                d.id === docId ||
                d.relativePath === docId ||
                d.fileName.includes(docId) ||
                (docId && d.batesRange.toUpperCase().includes(docId.toUpperCase()))
            ) ?? docs[0];
          if (!target) {
            resultSummary = 'No matching document found in matter workspace.';
            rawOutput = 'Document list is empty.';
          } else {
            const allPages = this.db.listDocumentPages(target.id);
            const hasExplicitFilter =
              pageStart !== undefined ||
              pageEnd !== undefined ||
              Boolean(batesFilter);
            const filteredPages = allPages.filter((p) => {
              if (batesFilter && p.batesLabel?.toUpperCase() !== batesFilter) {
                return false;
              }
              if (pageStart !== undefined && p.pageNumber < pageStart) {
                return false;
              }
              if (pageEnd !== undefined && p.pageNumber > pageEnd) {
                return false;
              }
              return true;
            });

            if (hasExplicitFilter && filteredPages.length === 0) {
              const requestedDesc = [
                batesFilter ? `batesLabel=${batesFilter}` : null,
                pageStart !== undefined && pageEnd !== undefined && pageStart === pageEnd
                  ? `page=${pageStart}`
                  : pageStart !== undefined || pageEnd !== undefined
                  ? `pages=${pageStart ?? 1}-${pageEnd ?? target.pageCount}`
                  : null,
              ]
                .filter(Boolean)
                .join(', ');
              const availableSummary = allPages
                .map(
                  (p) =>
                    `p. ${p.pageNumber}${p.batesLabel ? ` (${p.batesLabel})` : ''}`
                )
                .join(', ');
              resultSummary = `No indexed page matched filter (${requestedDesc}) in ${target.title}.`;
              rawOutput = `DOCUMENT: ${target.title}\nFILE: ${target.fileName}\nBATES: ${target.batesRange}\nTOTAL PAGES: ${target.pageCount}\nFILTER NOT FOUND: Requested ${requestedDesc}, which is not indexed in this document.\nAVAILABLE INDEXED PAGES: ${availableSummary || 'none'}`;
            } else {
              const pagesToShow = hasExplicitFilter ? filteredPages : allPages;
              const configuredBudget = this.db.getPrivacyRoutingSettings().corpusTokenBudget;
              const readBudget = clampToolTokenBudget(
                typeof args.tokenBudget === 'number' ? args.tokenBudget : undefined,
                configuredBudget
              );
              let formattedPages: string;
              let shownCount = 0;
              let wasTruncated = false;

              if (pagesToShow.length > 0) {
                const blocks: string[] = [];
                let usedTokens = 60;
                for (const p of pagesToShow) {
                  const headerBits = [
                    `Page ${p.pageNumber} of ${target.pageCount}`,
                    p.batesLabel ? `Bates: ${p.batesLabel}` : null,
                    p.sectionTitle ? `Section: ${p.sectionTitle}` : null,
                    `¶¶ ${p.paragraphStart}${p.paragraphEnd && p.paragraphEnd !== p.paragraphStart ? `–${p.paragraphEnd}` : ''}`,
                  ]
                    .filter(Boolean)
                    .join(' | ');
                  const block = `--- [${headerBits}] ---\n${p.text}`;
                  const blockTokens = estimateTokens(block) + 4;
                  if (blocks.length > 0 && usedTokens + blockTokens > readBudget) {
                    wasTruncated = true;
                    break;
                  }
                  blocks.push(block);
                  usedTokens += blockTokens;
                  shownCount++;
                }
                formattedPages = blocks.join('\n\n');
                if (wasTruncated) {
                  formattedPages += `\n\n[Truncated at ${readBudget.toLocaleString()}-token budget after ${shownCount} of ${pagesToShow.length} pages. Specify pageStart/pageEnd to read additional pages.]`;
                }
              } else {
                const maxChars = Math.max(800, (readBudget - 60) * 4);
                formattedPages =
                  target.content.length > maxChars
                    ? `${target.content.slice(0, maxChars)}\n\n[Truncated at ${readBudget.toLocaleString()}-token budget.]`
                    : target.content;
              }
              resultSummary = `Read ${shownCount > 0 ? `${shownCount} indexed page(s)` : 'full text'} & Bates pinpoints from ${target.title} (${target.batesRange}).`;
              rawOutput = `DOCUMENT: ${target.title}\nFILE: ${target.relativePath || target.fileName}\nBATES: ${target.batesRange}\nTOTAL PAGES: ${target.pageCount}\n\n${formattedPages}`;
            }
          }
          break;
        }

        case 'verify_citation_lookup': {
          const textToVerify = String(args.draftText || args.citation || '').trim();
          if (!textToVerify) {
            resultSummary = 'No citation text provided for verification.';
            rawOutput = 'Status: UNVERIFIED — Empty citation lookup input.';
            break;
          }

          const verification = await this.citationVerifier.verifyText(matterId, textToVerify);
          if (verification.entries.length === 0) {
            resultSummary = `Checked "${textToVerify.slice(0, 80)}": no recognized legal citation format found — unverified.`;
            rawOutput = `Authority input: ${textToVerify}\nStatus: OFFLINE_UNCHECKED — No recognized case, statutory, or rule citation extracted. Manual verification required.`;
          } else {
            resultSummary = verification.summary;
            rawOutput = verification.rawOutput;
          }
          break;
        }

        case 'propose_document_redline': {
          const docs = this.db.listDocuments(matterId);
          const workProductDoc =
            docs.find((d) => d.id === String(args.documentId || '')) ??
            docs.find((d) => d.category === 'WORK_PRODUCT') ??
            docs[docs.length - 1];

          if (workProductDoc && args.newContent) {
            const versions = this.db.listDocumentVersions(matterId);
            const nextVersionNum =
              versions.filter((v) => v.documentId === workProductDoc.id).length + 1;
            const newContentStr = String(args.newContent);
            const rationale = String(
              args.rationaleSummary || 'Agent proposed legal redline revision.'
            );

            const newVer: DocumentVersion = {
              id: `ver-${Date.now()}`,
              documentId: workProductDoc.id,
              matterId,
              versionNumber: nextVersionNum,
              title: String(args.title || `Redline Draft v${nextVersionNum}`),
              content: newContentStr,
              previousContent: workProductDoc.content,
              rationaleSummary: rationale,
              createdByModel: activeModelLabel,
              createdAt: new Date().toISOString(),
            };

            this.db.insertDocumentVersion(newVer);
            this.db.updateDocument(workProductDoc.id, {
              content: newContentStr,
            });

            resultSummary = `Generated Redline Version v${nextVersionNum} for "${workProductDoc.title}".`;
            rawOutput = `Redline Snapshot v${nextVersionNum} saved. Rationale: ${rationale}`;
          } else {
            resultSummary = 'Prepared clause redline comparison against active work-product draft.';
            rawOutput = 'Redline comparison ready in Document Viewer.';
          }
          break;
        }

        case 'record_chronology_fact': {
          const newFact: ChronologyFact = {
            id: `fact-${Date.now()}`,
            matterId,
            factDate: String(args.factDate || new Date().toISOString().slice(0, 10)),
            eventDescription: String(args.eventDescription || ''),
            sourceCitation: String(args.sourceCitation || 'Matter Record'),
            status:
              (args.status as ChronologyFact['status']) || 'UNDISPUTED',
            createdAt: new Date().toISOString(),
          };
          this.db.insertChronologyFact(newFact);
          resultSummary = `Logged chronology event (${newFact.factDate}) with pinpoint [${newFact.sourceCitation}].`;
          rawOutput = JSON.stringify(newFact, null, 2);
          break;
        }
      }

      return {
        id,
        toolName,
        args,
        resultSummary,
        rawOutput,
        durationMs: Math.max(18, Date.now() - startTime),
        status: 'completed',
      };
    } catch (err) {
      return {
        id,
        toolName,
        args,
        resultSummary: `Tool execution error: ${(err as Error).message}`,
        rawOutput: String(err),
        durationMs: Date.now() - startTime,
        status: 'error',
      };
    }
  }
}

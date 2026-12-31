import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import initSqlJs from 'sql.js';
import { describe, expect, it } from 'vitest';
import {
  buildZipArchive,
  parseDocumentBuffer,
  parseDocxBuffer,
  parsePdfBuffer,
} from '../tools/DocxParser';
import { LegalDatabase } from '../db/database';
import { LegalToolExecutor } from '../tools/LegalToolExecutor';
import { PromptAssembler } from '../agent/PromptAssembler';
import {
  deriveDocumentPagesFromContent,
  evaluateQuoteFidelity,
  parseSourcePinpoint,
  resolveSourcePinpoint,
} from '../../shared/sourceVerification';

function makeFlateStreamObject(objNum: number, textLines: string[]): Buffer {
  const ops = ['BT', '/F1 12 Tf', '72 720 Td'];
  textLines.forEach((line, idx) => {
    const escaped = line
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    if (idx > 0) ops.push('0 -18 Td');
    ops.push(`(${escaped}) Tj`);
  });
  ops.push('ET');
  const compressed = zlib.deflateSync(Buffer.from(ops.join('\n'), 'latin1'));
  const head = Buffer.from(
    `${objNum} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\r\n`,
    'latin1'
  );
  const tail = Buffer.from('\r\nendstream\nendobj\n', 'latin1');
  return Buffer.concat([head, compressed, tail]);
}

function buildMultiPagePdfWithOutOfOrderObjects(): Buffer {
  // Catalog = 1, Pages = 2, Page 1 = 10 (Contents 11), Page 2 = 20 (Contents [21 22]), Page 3 = 30 (Contents 31)
  // Intentionally place Page 3 object BEFORE Page 1 object in the file to verify /Pages /Kids traversal order!
  const parts: Buffer[] = [
    Buffer.from('%PDF-1.4\n', 'latin1'),
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from(
      '2 0 obj\n<< /Type /Pages /Kids [10 0 R 20 0 R 30 0 R] /Count 3 >>\nendobj\n',
      'latin1'
    ),
    // Page 3 placed first in raw file
    Buffer.from(
      '30 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 31 0 R >>\nendobj\n',
      'latin1'
    ),
    makeFlateStreamObject(31, [
      'CONCLUSION AND SIGNATURE BLOCK [EX-0003]',
      '3. No search warrant was obtained prior to unlocking the console.',
    ]),
    // Page 1
    Buffer.from(
      '10 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 11 0 R >>\nendobj\n',
      'latin1'
    ),
    makeFlateStreamObject(11, [
      'VERMONT STATE POLICE INCIDENT REPORT [EX-0001]',
      '1. Initial traffic stop occurred at Mile Marker 92.4 on I-89 Southbound.',
    ]),
    // Page 2 with multiple content streams (/Contents [21 0 R 22 0 R])
    Buffer.from(
      '20 0 obj\n<< /Type /Page /Parent 2 0 R /Contents [21 0 R 22 0 R] >>\nendobj\n',
      'latin1'
    ),
    makeFlateStreamObject(21, [
      'ROADSIDE INTERACTION AND EXIT ORDER [EX-0002]',
      '2. Driver presented valid registration and declined further travel questions.',
    ]),
    makeFlateStreamObject(22, [
      'Supplemental note: Zero indicators of impairment observed at window.',
    ]),
    Buffer.from('%%EOF\n', 'latin1'),
  ];
  return Buffer.concat(parts);
}

describe('Issue #18: Structured page/paragraph ingestion, SQLite document_pages migration, pinpoint resolution & quote fidelity', () => {
  it('maps multi-page PDF /Type /Page objects in /Kids order and supports multi-stream /Contents arrays', () => {
    const pdfBuffer = buildMultiPagePdfWithOutOfOrderObjects();
    const parsed = parsePdfBuffer(pdfBuffer, 'VSP_Incident_Report.pdf');

    expect(parsed.pageCount).toBe(3);
    expect(parsed.pages).toHaveLength(3);

    expect(parsed.pages[0].pageNumber).toBe(1);
    expect(parsed.pages[0].batesLabel).toBe('EX-0001');
    expect(parsed.pages[0].text).toContain('Mile Marker 92.4');
    expect(parsed.pages[0].text).not.toContain('unlocking the console');

    expect(parsed.pages[1].pageNumber).toBe(2);
    expect(parsed.pages[1].batesLabel).toBe('EX-0002');
    expect(parsed.pages[1].text).toContain('Driver presented valid registration');
    expect(parsed.pages[1].text).toContain('Zero indicators of impairment');

    expect(parsed.pages[2].pageNumber).toBe(3);
    expect(parsed.pages[2].batesLabel).toBe('EX-0003');
    expect(parsed.pages[2].text).toContain('No search warrant was obtained');

    // Paragraph ranges should progress monotonically across pages
    expect(parsed.pages[0].paragraphStart).toBe(1);
    expect(parsed.pages[1].paragraphStart).toBeGreaterThan(parsed.pages[0].paragraphStart);
    expect(parsed.pages[2].paragraphStart).toBeGreaterThan(parsed.pages[1].paragraphStart);
  });

  it('preserves explicit page breaks, section titles, and Bates labels in multi-page DOCX exhibits', () => {
    const multiPageDocXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>SECTION I: TRAFFIC STOP [DEF-EX-0001]</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Trooper Keller initiated the stop at 23:15 hours.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
      <w:r><w:t>[DEF-EX-0002] At 23:16:42 Trooper Keller issued an exit order without reasonable suspicion.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pageBreakBefore/><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>SECTION II: CONSOLE SEARCH [DEF-EX-0003]</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>No warrant was sought despite an on-call judge being available.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

    const docxBuffer = buildZipArchive({
      'word/document.xml': multiPageDocXml,
    });

    const parsed = parseDocxBuffer(docxBuffer, 'Suppression_Exhibit_Bundle.docx');
    expect(parsed.pageCount).toBe(3);
    expect(parsed.pages).toHaveLength(3);
    expect(parsed.pages[0]).toMatchObject({
      pageNumber: 1,
      batesLabel: 'DEF-EX-0001',
      sectionTitle: 'SECTION I: TRAFFIC STOP [DEF-EX-0001]',
    });
    expect(parsed.pages[1]).toMatchObject({
      pageNumber: 2,
      batesLabel: 'DEF-EX-0002',
    });
    expect(parsed.pages[1].text).toContain('23:16:42');
    expect(parsed.pages[2]).toMatchObject({
      pageNumber: 3,
      batesLabel: 'DEF-EX-0003',
      sectionTitle: 'SECTION II: CONSOLE SEARCH [DEF-EX-0003]',
    });
  });

  it('derives accurate per-page anchors for TXT with form feeds and RTF with \\page breaks', () => {
    const txtParsed = parseDocumentBuffer(
      Buffer.from(
        '[BATES: EX-0010]\nPage one narrative.\f[BATES: EX-0011]\nPage two testimony.',
        'utf8'
      ),
      'Transcript_Excerpt.txt'
    );
    expect(txtParsed.pageCount).toBe(2);
    expect(txtParsed.pages[0].batesLabel).toBe('EX-0010');
    expect(txtParsed.pages[1].pageNumber).toBe(2);
    expect(txtParsed.pages[1].batesLabel).toBe('EX-0011');

    const rtfParsed = parseDocumentBuffer(
      Buffer.from(
        '{\\rtf1\\ansi First page findings [EX-0020].\\page Second page conclusions [EX-0021].}',
        'latin1'
      ),
      'Rtf_Exhibit.rtf'
    );
    expect(rtfParsed.pageCount).toBe(2);
    expect(rtfParsed.pages[0].batesLabel).toBe('EX-0020');
    expect(rtfParsed.pages[1].batesLabel).toBe('EX-0021');
  });

  it('stores document_pages in SQLite, backfills legacy DBs on migration, and supports page-filtered tool reads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-issue18-db-'));
    try {
      const db = new LegalDatabase(tmpDir);
      await db.initialize();

      // 1. Verify seeded Vermont sample documents automatically got accurate page anchors
      const seededDocs = db.listDocuments('matter-vt-state-v-thorne');
      const bwcDoc = seededDocs.find((d) => d.id === 'doc-vt-bwc')!;
      expect(bwcDoc.pages).toBeDefined();
      expect(bwcDoc.pages!.map((p) => p.pageNumber)).toEqual([4, 9]);
      expect(bwcDoc.pages!.map((p) => p.batesLabel)).toEqual([
        'STATE-BWC-0004',
        'STATE-BWC-0009',
      ]);

      const depoDoc = seededDocs.find((d) => d.id === 'doc-vt-rule15-depo')!;
      expect(depoDoc.pages!.map((p) => p.pageNumber)).toEqual([18, 26]);
      expect(depoDoc.pages!.map((p) => p.batesLabel)).toEqual([
        'DEF-DEP-0018',
        'DEF-DEP-0026',
      ]);

      // 2. Insert parsed multi-page PDF and verify SQLite persistence + LegalToolExecutor page filtering
      const pdfParsed = parsePdfBuffer(
        buildMultiPagePdfWithOutOfOrderObjects(),
        'Uploaded_Report.pdf'
      );
      const now = new Date().toISOString();
      db.insertDocument({
        id: 'doc-pdf-multi-1',
        matterId: 'matter-vt-state-v-thorne',
        title: pdfParsed.suggestedTitle,
        fileName: pdfParsed.fileName,
        category: 'EXHIBIT',
        batesRange: 'EX-0001 to EX-0003',
        pageCount: pdfParsed.pageCount,
        summary: pdfParsed.summary,
        content: pdfParsed.content,
        pages: pdfParsed.pages.map((p) => ({
          id: `doc-pdf-multi-1-p${p.pageNumber}`,
          documentId: 'doc-pdf-multi-1',
          ...p,
        })),
        createdAt: now,
        updatedAt: now,
      });

      const storedPages = db.listDocumentPages('doc-pdf-multi-1');
      expect(storedPages).toHaveLength(3);
      expect(storedPages[1].pageNumber).toBe(2);
      expect(storedPages[1].batesLabel).toBe('EX-0002');

      const executor = new LegalToolExecutor(db);
      const pageRead = await executor.executeTool(
        'matter-vt-state-v-thorne',
        'read_document_pages',
        { documentId: 'doc-pdf-multi-1', pageNumber: 2 },
        'gemini-4-argon'
      );
      expect(pageRead.status).toBe('completed');
      expect(pageRead.rawOutput).toContain('Page 2 of 3');
      expect(pageRead.rawOutput).toContain('Bates: EX-0002');
      expect(pageRead.rawOutput).toContain('Zero indicators of impairment');
      expect(pageRead.rawOutput).not.toContain('Mile Marker 92.4');

      // 3. Simulate backward-compatible migration from a pre-v0.12 SQLite DB without document_pages table
      const dbPath = path.join(tmpDir, 'lexharness.sqlite');
      const SQL = await initSqlJs();
      const legacySqlDb = new SQL.Database(fs.readFileSync(dbPath));
      legacySqlDb.run('DROP TABLE document_pages;');
      fs.writeFileSync(dbPath, Buffer.from(legacySqlDb.export()));
      legacySqlDb.close();

      // Re-open with LegalDatabase — must recreate document_pages and backfill all existing documents
      const migratedDb = new LegalDatabase(tmpDir);
      await migratedDb.initialize();
      const migratedBwcPages = migratedDb.listDocumentPages('doc-vt-bwc');
      expect(migratedBwcPages.map((p) => p.pageNumber)).toEqual([4, 9]);
      expect(migratedBwcPages.map((p) => p.batesLabel)).toEqual([
        'STATE-BWC-0004',
        'STATE-BWC-0009',
      ]);

      // 4. Verify deleteMatter cascades to document_pages
      migratedDb.deleteMatter('matter-vt-state-v-thorne');
      expect(migratedDb.listDocumentPages('doc-vt-bwc')).toHaveLength(0);
      expect(migratedDb.listDocumentPages('doc-pdf-multi-1')).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves clickable pinpoint citations and evaluates Exact vs. Near-Exact vs. Paraphrase vs. Not Found quote fidelity', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-issue18-res-'));
    try {
      const db = new LegalDatabase(tmpDir);
      await db.initialize();
      const docs = db.listDocuments('matter-vt-state-v-thorne');

      // Parse standardized pinpoint formats
      const parsedEx = parseSourcePinpoint('[EX-0003, p. 14, ¶ 3]');
      expect(parsedEx.batesLabels).toEqual(['EX-0003']);
      expect(parsedEx.pageNumber).toBe(14);
      expect(parsedEx.paragraphNumber).toBe(3);

      const parsedBwc = parseSourcePinpoint('[STATE-BWC-0009, 23:21:10]');
      expect(parsedBwc.batesLabels).toEqual(['STATE-BWC-0009']);
      expect(parsedBwc.timestamp).toBe('23:21:10');

      // Resolve Bates + timestamp + surrounding verbatim quote
      const sentence =
        'The Body-Worn Camera captures Trooper Keller stating: "He handed me clean paperwork and no odor from the window, zero indicators of DUI, just clammed up when I asked why a Mass plate was in Winooski" [STATE-BWC-0009, 23:21:10].';
      const resolvedBwc = resolveSourcePinpoint(
        '[STATE-BWC-0009, 23:21:10]',
        docs,
        sentence
      );
      expect(resolvedBwc).not.toBeNull();
      expect(resolvedBwc!.documentId).toBe('doc-vt-bwc');
      expect(resolvedBwc!.pageNumber).toBe(9);
      expect(resolvedBwc!.batesLabel).toBe('STATE-BWC-0009');
      expect(resolvedBwc!.quoteFidelity?.matchType).toBe('EXACT');
      expect(resolvedBwc!.highlightText).toContain('clean paperwork and no odor');

      // Resolve Deposition page:line + Bates
      const resolvedDepo = resolveSourcePinpoint(
        'Keller Dep. 26:2–19, DEF-DEP-0026',
        docs
      );
      expect(resolvedDepo).not.toBeNull();
      expect(resolvedDepo!.documentId).toBe('doc-vt-rule15-depo');
      expect(resolvedDepo!.pageNumber).toBe(26);
      expect(resolvedDepo!.batesLabel).toBe('DEF-DEP-0026');

      // Quote fidelity: EXACT, NEAR_EXACT (ellipsis), PARAPHRASE, and NOT_FOUND
      const exactRes = evaluateQuoteFidelity(
        '“He handed me clean paperwork and no odor from the window, zero indicators of DUI”',
        docs
      );
      expect(exactRes.matchType).toBe('EXACT');
      expect(exactRes.documentId).toBe('doc-vt-bwc');
      expect(exactRes.pageNumber).toBe(9);

      const ellipsisRes = evaluateQuoteFidelity(
        'He handed me clean paperwork ... zero indicators of DUI',
        docs
      );
      expect(ellipsisRes.matchType).toBe('NEAR_EXACT');
      expect(ellipsisRes.documentId).toBe('doc-vt-bwc');
      expect(ellipsisRes.pageNumber).toBe(9);

      const paraphraseRes = evaluateQuoteFidelity(
        'He gave clean paperwork with no odor at the window and zero signs of DUI before clamming up',
        docs
      );
      expect(paraphraseRes.matchType).toBe('PARAPHRASE');
      expect(paraphraseRes.documentId).toBe('doc-vt-bwc');
      expect(paraphraseRes.pageNumber).toBe(9);

      const fabricatedRes = evaluateQuoteFidelity(
        'Defendant confessed in writing to importing forty pounds of contraband across state lines',
        docs
      );
      expect(fabricatedRes.matchType).toBe('NOT_FOUND');

      // Verify PromptAssembler instructs standardized pinpoint citations
      const matter = db.getMatter('matter-vt-state-v-thorne')!;
      const assembled = PromptAssembler.assembleForMatter(
        db.getSystemPromptSettings(),
        matter
      );
      expect(assembled.primarySystemPrompt).toContain('[EX-0003, p. 14]');
      expect(assembled.primarySystemPrompt).toContain('[STATE-BWC-0009, 23:21:10]');
      expect(assembled.citationAuditorSystemPrompt).toContain('[EX-0003, p. 14]');

      // Verify deriveDocumentPagesFromContent splits long unstructured documents cleanly
      const longDoc = Array.from(
        { length: 20 },
        (_, i) =>
          `Paragraph ${i + 1}. ` +
          'This evidentiary record paragraph documents chain of custody and forensic inspection steps. '.repeat(
            4
          )
      ).join('\n\n');
      const derivedLong = deriveDocumentPagesFromContent(longDoc, {
        batesRange: 'PROD-0001 to PROD-0010',
      });
      expect(derivedLong.length).toBeGreaterThan(2);
      expect(derivedLong[0].batesLabel).toBe('PROD-0001');
      expect(derivedLong[1].batesLabel).toBe('PROD-0002');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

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
  BARE_BATES_WITH_PINPOINT_SOURCE,
  BRACKETED_RECORD_PINPOINT_SOURCE,
  computeAutoBatesRange,
  deriveDocumentPagesFromContent,
  evaluateQuoteFidelity,
  findNormalizedSpanInText,
  parseSourcePinpoint,
  resolveSourcePinpoint,
  splitChronologyCitations,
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

  it('parses PDF 1.5+ /ObjStm compressed objects, nested stream dicts, incremental updates, and Form XObjects (PR #36 review fixes)', () => {
    // Build a PDF 1.5 where Catalog (1), Pages (2), Page 1 (10), and Page 2 (20) live inside a compressed /ObjStm (50),
    // Page 1 content stream (11) has a nested /DecodeParms << /Predictor 12 >> dictionary AND invokes Form XObject /Fm1 (12),
    // and an incremental update appends a newer Catalog (1) + Pages (2) reordering pages cleanly.
    const obj1 = '<< /Type /Catalog /Pages 2 0 R >>';
    const obj2 = '<< /Type /Pages /Kids [10 0 R 20 0 R] /Count 2 >>';
    const obj10 =
      '<< /Type /Page /Parent 2 0 R /Contents 11 0 R /Resources << /XObject << /Fm1 12 0 R >> >> >>';
    const obj20 = '<< /Type /Page /Parent 2 0 R /Contents 21 0 R >>';

    const objs = [
      { num: 1, body: obj1 },
      { num: 2, body: obj2 },
      { num: 10, body: obj10 },
      { num: 20, body: obj20 },
    ];
    let bodyConcat = '';
    const offsets: number[] = [];
    for (const o of objs) {
      offsets.push(bodyConcat.length);
      bodyConcat += `${o.body}\n`;
    }
    const headerStr = objs.map((o, i) => `${o.num} ${offsets[i]}`).join(' ') + '\n';
    const objStmRaw = Buffer.from(headerStr + bodyConcat, 'latin1');
    const objStmCompressed = zlib.deflateSync(objStmRaw);
    const objStmBuf = Buffer.concat([
      Buffer.from(
        `50 0 obj\n<< /Type /ObjStm /N ${objs.length} /First ${headerStr.length} /Length ${objStmCompressed.length} /Filter /FlateDecode >>\nstream\r\n`,
        'latin1'
      ),
      objStmCompressed,
      Buffer.from('\r\nendstream\nendobj\n', 'latin1'),
    ]);

    // Page 1 content stream with nested /DecodeParms << ... >> dict + /Fm1 Do
    const p1Ops = 'BT /F1 12 Tf 72 720 Td (PAGE ONE BODY FROM OBJSTM) Tj ET\n/Fm1 Do';
    const p1Compressed = zlib.deflateSync(Buffer.from(p1Ops, 'latin1'));
    const obj11Buf = Buffer.concat([
      Buffer.from(
        `11 0 obj\n<< /Length ${p1Compressed.length} /Filter [/FlateDecode] /DecodeParms << /Columns 1 /BitsPerComponent 8 >> >>\nstream\r\n`,
        'latin1'
      ),
      p1Compressed,
      Buffer.from('\r\nendstream\nendobj\n', 'latin1'),
    ]);

    // Form XObject (12) carrying stamped Bates footer
    const fm1Ops = 'BT /F1 10 Tf 72 36 Td ([PROD-0101] Stamped Bates Overlay) Tj ET';
    const fm1Compressed = zlib.deflateSync(Buffer.from(fm1Ops, 'latin1'));
    const obj12Buf = Buffer.concat([
      Buffer.from(
        `12 0 obj\n<< /Type /XObject /Subtype /Form /Length ${fm1Compressed.length} /Filter /FlateDecode >>\nstream\r\n`,
        'latin1'
      ),
      fm1Compressed,
      Buffer.from('\r\nendstream\nendobj\n', 'latin1'),
    ]);

    const obj21Buf = makeFlateStreamObject(21, [
      '[PROD-0102] Second page testimony under oath.',
    ]);

    // Incremental update: append a revised Pages node (99) + newer Catalog (1) referencing it, reversing order to [20, 10]
    const incUpdate = Buffer.from(
      '99 0 obj\n<< /Type /Pages /Kids [20 0 R 10 0 R] /Count 2 >>\nendobj\n' +
        '1 0 obj\n<< /Type /Catalog /Pages 99 0 R >>\nendobj\n%%EOF\n',
      'latin1'
    );

    const pdf15Buf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      objStmBuf,
      obj11Buf,
      obj12Buf,
      obj21Buf,
      incUpdate,
    ]);

    const parsed = parsePdfBuffer(pdf15Buf, 'Modern_Court_Filing.pdf');
    expect(parsed.pageCount).toBe(2);
    expect(parsed.pages).toHaveLength(2);
    // Incremental update put object 20 first and object 10 second
    expect(parsed.pages[0].batesLabel).toBe('PROD-0102');
    expect(parsed.pages[0].text).toContain('Second page testimony');
    expect(parsed.pages[1].batesLabel).toBe('PROD-0101');
    expect(parsed.pages[1].text).toContain('PAGE ONE BODY FROM OBJSTM');
    expect(parsed.pages[1].text).toContain('Stamped Bates Overlay');
  });

  it('splits DOCX mid-paragraph lastRenderedPageBreak accurately, ignores continuous section breaks, and aligns XLSX sheet names (PR #36 review fixes)', () => {
    const docxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:sectPr><w:type w:val="continuous"/></w:sectPr></w:pPr>
      <w:r><w:t>Caption block stays on page one [PLT-0001].</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>End of page one sentence.</w:t></w:r>
      <w:r><w:lastRenderedPageBreak/><w:t>Start of page two sentence [PLT-0002].</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
    </w:p>
  </w:body>
</w:document>`;
    const footnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Footnote belongs on last content page.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`;

    const parsedDocx = parseDocxBuffer(
      buildZipArchive({
        'word/document.xml': docxXml,
        'word/footnotes.xml': footnotesXml,
      }),
      'MidPara_Wrap.docx'
    );
    // Continuous section break must not split page 1; trailing empty break must not create phantom page 3
    expect(parsedDocx.pageCount).toBe(2);
    expect(parsedDocx.pages).toHaveLength(2);
    expect(parsedDocx.pages[0].text).toContain('Caption block stays on page one');
    expect(parsedDocx.pages[0].text).toContain('End of page one sentence.');
    expect(parsedDocx.pages[0].text).not.toContain('Start of page two sentence');
    expect(parsedDocx.pages[1].text).toContain('Start of page two sentence');
    expect(parsedDocx.pages[1].text).toContain('Footnote belongs on last content page.');
    expect(parsedDocx.pages[1].batesLabel).toBe('PLT-0002');

    // XLSX with empty Sheet 1 and populated Sheet 2 must label page 1 as "Sheet: Damages" (not "Sheet: CoverEmpty")
    const xlsxBuf = buildZipArchive({
      'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="CoverEmpty" sheetId="1" r:id="rId1"/>
    <sheet name="Damages" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
</Relationships>`,
      'xl/worksheets/sheet1.xml':
        '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData/></worksheet>',
      'xl/worksheets/sheet2.xml':
        '<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Lost Wages</t></is></c><c r="B2"><v>42000</v></c></row></sheetData></worksheet>',
    });
    const parsedXlsx = parseDocumentBuffer(xlsxBuf, 'Damages_Schedule.xlsx');
    expect(parsedXlsx.pages).toHaveLength(1);
    expect(parsedXlsx.pages[0].sectionTitle).toBe('Sheet: Damages');
  });

  it('keeps document_pages synced on redlines, preserves PDF pages on batesRange edits, and reports missing pages honestly in read_document_pages (PR #36 review fixes)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-pr36-sync-'));
    try {
      const db = new LegalDatabase(tmpDir);
      await db.initialize();
      const executor = new LegalToolExecutor(db);

      // 1. propose_document_redline must refresh document_pages (not keep stale pre-redline pages)
      const redlineRes = await executor.executeTool(
        'matter-vt-state-v-thorne',
        'propose_document_redline',
        {
          documentId: 'doc-vt-draft-motion',
          newContent:
            '# UPDATED MOTION\n\nThis fresh redlined passage cites [STATE-BWC-0009, 23:21:10] exclusively.',
          rationaleSummary: 'Updated work product text.',
        },
        'gemini-4-neon'
      );
      expect(redlineRes.status).toBe('completed');
      const updatedPages = db.listDocumentPages('doc-vt-draft-motion');
      expect(updatedPages.map((p) => p.text).join('\n')).toContain(
        'This fresh redlined passage cites [STATE-BWC-0009, 23:21:10] exclusively.'
      );
      expect(updatedPages.map((p) => p.text).join('\n')).not.toContain('REVISED v2');

      // 2. updateDocument with batesRange only must preserve exact binary PDF page boundaries
      const pdfParsed = parsePdfBuffer(
        buildMultiPagePdfWithOutOfOrderObjects(),
        'Uploaded_Report.pdf'
      );
      const now = new Date().toISOString();
      db.insertDocument({
        id: 'doc-pdf-bates-edit',
        matterId: 'matter-vt-state-v-thorne',
        title: pdfParsed.suggestedTitle,
        fileName: pdfParsed.fileName,
        category: 'EXHIBIT',
        batesRange: 'EX-0010',
        pageCount: pdfParsed.pageCount,
        summary: pdfParsed.summary,
        content: pdfParsed.content,
        pages: pdfParsed.pages.map((p) => ({
          id: `doc-pdf-bates-edit-p${p.pageNumber}`,
          documentId: 'doc-pdf-bates-edit',
          ...p,
          batesLabel: undefined,
        })),
        createdAt: now,
        updatedAt: now,
      });

      db.updateDocument('doc-pdf-bates-edit', {
        batesRange: 'VSP-0001 to VSP-0003',
      });
      const preservedPages = db.listDocumentPages('doc-pdf-bates-edit');
      expect(preservedPages).toHaveLength(3);
      expect(preservedPages[0].text).toContain('Mile Marker 92.4');
      expect(preservedPages[0].batesLabel).toBe('VSP-0001');
      expect(preservedPages[1].batesLabel).toBe('VSP-0002');
      expect(preservedPages[2].batesLabel).toBe('VSP-0003');

      // 3. read_document_pages must NOT silently dump all pages when requested page/Bates doesn't exist
      const missingPageRead = await executor.executeTool(
        'matter-vt-state-v-thorne',
        'read_document_pages',
        { documentId: 'doc-pdf-bates-edit', pageNumber: 99 },
        'gemini-4-neon'
      );
      expect(missingPageRead.rawOutput).toContain('FILTER NOT FOUND');
      expect(missingPageRead.rawOutput).not.toContain('Mile Marker 92.4');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches arbitrary real-world Bates prefixes, updates page on quote match, resolves single-Bates paragraph jumps, and splits vs. chronology citations (PR #36 review fixes)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lexharness-pr36-pin-'));
    try {
      const db = new LegalDatabase(tmpDir);
      await db.initialize();

      // Insert a 3-page exhibit with a single exhibit-level Bates label (EX-0099) and numbered paragraphs on lines 2+
      const now = new Date().toISOString();
      db.insertDocument({
        id: 'doc-custom-prod',
        matterId: 'matter-vt-state-v-thorne',
        title: 'Forensic Lab Report',
        fileName: 'Forensic_Lab_Report.pdf',
        category: 'EXHIBIT',
        batesRange: 'PROD-0001 to PROD-0003',
        pageCount: 3,
        summary: 'Multi-page lab report.',
        content: 'Page 1\n\nPage 2\n\nPage 3',
        pages: [
          {
            id: 'doc-custom-prod-p1',
            documentId: 'doc-custom-prod',
            pageNumber: 1,
            batesLabel: 'PROD-0001',
            paragraphStart: 1,
            paragraphEnd: 2,
            text: 'FORENSIC LAB HEADER\n1. Sample intake occurred on October 15, 2026.',
          },
          {
            id: 'doc-custom-prod-p2',
            documentId: 'doc-custom-prod',
            pageNumber: 2,
            batesLabel: 'PROD-0002',
            paragraphStart: 3,
            paragraphEnd: 4,
            text: 'CHAIN OF CUSTODY\n3. Seal number 88412 was broken prior to laboratory receipt.',
          },
          {
            id: 'doc-custom-prod-p3',
            documentId: 'doc-custom-prod',
            pageNumber: 3,
            batesLabel: 'PROD-0003',
            paragraphStart: 5,
            paragraphEnd: 5,
            text: 'CONCLUSIONS\n5. The calibration log had expired fourteen days earlier.',
          },
        ],
        createdAt: now,
        updatedAt: now,
      });

      db.insertDocument({
        id: 'doc-single-bates-multi',
        matterId: 'matter-vt-state-v-thorne',
        title: 'Supplemental Dispatch Log',
        fileName: 'Dispatch_Log.pdf',
        category: 'EXHIBIT',
        batesRange: 'PLT-0050',
        pageCount: 2,
        summary: 'Single exhibit ID across 2 pages.',
        content: 'Page 1\n\nPage 2',
        pages: [
          {
            id: 'doc-single-bates-multi-p1',
            documentId: 'doc-single-bates-multi',
            pageNumber: 1,
            batesLabel: 'PLT-0050',
            paragraphStart: 1,
            paragraphEnd: 2,
            text: 'DISPATCH HEADER\n1. Initial call logged at 23:14.',
          },
          {
            id: 'doc-single-bates-multi-p2',
            documentId: 'doc-single-bates-multi',
            pageNumber: 2,
            batesLabel: 'PLT-0050',
            paragraphStart: 3,
            paragraphEnd: 4,
            text: 'DISPATCH CONTINUATION\n3. Secondary cruiser arrived at mile marker 92.',
          },
        ],
        createdAt: now,
        updatedAt: now,
      });

      const docs = db.listDocuments('matter-vt-state-v-thorne');

      // 1. Shared pinpoint regexes must match arbitrary real-world Bates prefixes (not just sample prefixes)
      const combinedPinpointRegex = new RegExp(
        `(${BRACKETED_RECORD_PINPOINT_SOURCE}|(?<![A-Z0-9-])${BARE_BATES_WITH_PINPOINT_SOURCE}\\b)`,
        'g'
      );
      const prose =
        'See [PROD-0002, p. 2], PLT-0050, [Forensic Lab Report, Page 3], and docket 26-CR-04118.';
      const matchedTokens = Array.from(prose.matchAll(combinedPinpointRegex)).map(
        (m) => m[1]
      );
      expect(matchedTokens).toContain('[PROD-0002, p. 2]');
      expect(matchedTokens).toContain('PLT-0050');
      expect(matchedTokens).toContain('[Forensic Lab Report, Page 3]');
      // Must NOT falsely extract CR-04118 out of docket 26-CR-04118
      expect(matchedTokens).not.toContain('CR-04118');

      // 2. Quote-to-page sync: exhibit-level pinpoint [PLT-0050] with a quote from Page 2 must jump to Page 2
      const quoteOnPage2 = resolveSourcePinpoint(
        'PLT-0050',
        docs,
        'The log notes "Secondary cruiser arrived at mile marker 92" [PLT-0050].'
      );
      expect(quoteOnPage2).not.toBeNull();
      expect(quoteOnPage2!.documentId).toBe('doc-single-bates-multi');
      expect(quoteOnPage2!.pageNumber).toBe(2);
      expect(quoteOnPage2!.highlightText).toContain('Secondary cruiser arrived');

      // 3. Paragraph lookup on single-Bates multi-page exhibit + line 2+ numbered paragraph highlight
      const paraJump = resolveSourcePinpoint('[PLT-0050, ¶ 3]', docs);
      expect(paraJump).not.toBeNull();
      expect(paraJump!.documentId).toBe('doc-single-bates-multi');
      expect(paraJump!.pageNumber).toBe(2);
      expect(paraJump!.highlightText).toContain('3. Secondary cruiser arrived');

      // 4. Chronology citation splitting must split "vs." (seeded fact-vt-2) into two clickable exhibits
      const factParts = splitChronologyCitations(
        'BWC 23:16:25–23:16:42 [STATE-BWC-0004] vs. Affidavit ¶ 5 [STATE-0003]'
      );
      expect(factParts).toEqual([
        'BWC 23:16:25–23:16:42 [STATE-BWC-0004]',
        'Affidavit ¶ 5 [STATE-0003]',
      ]);
      expect(resolveSourcePinpoint(factParts[0], docs)?.documentId).toBe('doc-vt-bwc');
      expect(resolveSourcePinpoint(factParts[1], docs)?.documentId).toBe('doc-vt-affidavit');

      // 5. Auto-Bates range preserves embedded Bates spans and avoids collisions
      expect(
        computeAutoBatesRange(docs, [
          { batesLabel: 'VSP-0001' },
          { batesLabel: 'VSP-0002' },
          { batesLabel: 'VSP-0003' },
        ])
      ).toBe('VSP-0001 to VSP-0003');
      expect(
        findNormalizedSpanInText('He said “clean  paperwork” at scene.', '"clean paperwork"')
      ).not.toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

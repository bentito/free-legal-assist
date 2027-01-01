import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  MatterDocument,
  ParsedDocumentPage,
  ScannedPdfExtractionResult,
} from '../../shared/types';
import { extractFirstBatesLabel } from '../../shared/sourceVerification';
import { LegalDatabase } from '../db/database';

export interface RecognizedPdfPage {
  pageNumber: number;
  text: string;
}

export type OsVisionExecRunner = (
  command: string,
  args: string[],
  options: { cwd: string; timeout: number; maxBuffer: number }
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecRunner: OsVisionExecRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(
          new Error(
            (stderr && stderr.trim()) ||
              error.message ||
              `Local text extraction command failed (${command})`
          )
        );
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });

/**
 * Built-in macOS JXA (JavaScript for Automation) script using PDFKit + Vision
 * (`VNRecognizeTextRequest`). Runs 100% locally on-device with zero external
 * binaries and no Xcode Command Line Tools required.
 */
const MACOS_VISION_JXA_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('PDFKit');
ObjC.import('Vision');
ObjC.import('AppKit');
ObjC.import('CoreGraphics');

function run(argv) {
  if (!argv || argv.length < 1) {
    throw new Error('Missing PDF path argument');
  }
  var pdfPath = argv[0];
  var maxPages = argv.length >= 2 ? parseInt(argv[1], 10) : 200;
  if (isNaN(maxPages) || maxPages < 1) maxPages = 200;

  var url = $.NSURL.fileURLWithPath(pdfPath);
  var pdfDoc = $.PDFDocument.alloc.initWithURL(url);
  if (!pdfDoc || pdfDoc.isNil()) {
    throw new Error('Unable to open PDF with macOS PDFKit: ' + pdfPath);
  }

  var pageCount = Math.min(Number(pdfDoc.pageCount), maxPages);
  var results = [];

  for (var i = 0; i < pageCount; i++) {
    var page = pdfDoc.pageAtIndex(i);
    if (!page || page.isNil()) {
      results.push({ pageNumber: i + 1, text: '' });
      continue;
    }

    var bounds = page.boundsForBox($.kPDFDisplayBoxMediaBox);
    var width = Math.max(100, Math.round(bounds.size.width * 2));
    var height = Math.max(100, Math.round(bounds.size.height * 2));
    var thumb = page.thumbnailOfSizeForBox($.NSMakeSize(width, height), $.kPDFDisplayBoxMediaBox);
    var tiffData = thumb.TIFFRepresentation;
    var bitmap = $.NSBitmapImageRep.imageRepWithData(tiffData);
    var pngData = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));

    var request = $.VNRecognizeTextRequest.alloc.init;
    request.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
    request.usesLanguageCorrection = true;

    var handler = $.VNImageRequestHandler.alloc.initWithDataOptions(pngData, $({}));
    var errPtr = Ref();
    var ok = handler.performRequestsError($.NSArray.arrayWithObject(request), errPtr);

    var lines = [];
    if (ok) {
      var obs = request.results;
      if (obs && !obs.isNil()) {
        var obsCount = Number(obs.count);
        for (var j = 0; j < obsCount; j++) {
          var item = obs.objectAtIndex(j);
          var candidates = item.topCandidates(1);
          if (candidates && Number(candidates.count) > 0) {
            var str = ObjC.unwrap(candidates.objectAtIndex(0).string);
            if (str) lines.push(str);
          }
        }
      }
    }

    results.push({
      pageNumber: i + 1,
      text: lines.join('\\n')
    });
  }

  return JSON.stringify(results);
}
`.trim();

/**
 * Built-in Windows PowerShell script using native WinRT APIs:
 * `Windows.Data.Pdf.PdfDocument` + `Windows.Media.Ocr.OcrEngine`.
 * Runs 100% locally on Windows 10/11 with zero external binaries.
 */
const WINDOWS_WINRT_OCR_SCRIPT = `
param(
  [Parameter(Mandatory=$true)][string]$PdfPath,
  [int]$MaxPages = 200
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]

function Await-Op($WinRtTask, $ResultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
function Await-Action($WinRtTask) {
  $netTask = $asTaskAction.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
}

[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null

$ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $ocrEngine) {
  throw 'Windows built-in optical character recognition language pack is not available.'
}

$resolved = (Resolve-Path -LiteralPath $PdfPath).Path
$file = Await-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($resolved)) ([Windows.Storage.StorageFile])
$pdfDoc = Await-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])

$pageCount = [Math]::Min([int]$pdfDoc.PageCount, $MaxPages)
$results = @()

for ($i = 0; $i -lt $pageCount; $i++) {
  $page = $pdfDoc.GetPage([uint32]$i)
  $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  Await-Action ($page.RenderToStreamAsync($stream))
  $decoder = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $ocrResult = Await-Op ($ocrEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($line in $ocrResult.Lines) {
    $lines += $line.Text
  }
  $results += [PSCustomObject]@{
    pageNumber = $i + 1
    text = ($lines -join "\`n")
  }
  $stream.Dispose()
  $page.Dispose()
}

$results | ConvertTo-Json -Compress -Depth 4
`.trim();

export class ScannedPdfExtractor {
  private execRunner: OsVisionExecRunner;
  private platform: NodeJS.Platform;

  constructor(options?: {
    execRunner?: OsVisionExecRunner;
    platform?: NodeJS.Platform;
  }) {
    this.execRunner = options?.execRunner ?? defaultExecRunner;
    this.platform = options?.platform ?? process.platform;
  }

  getSupportedEngine(): ScannedPdfExtractionResult['engine'] {
    if (this.platform === 'darwin') return 'macos_vision';
    if (this.platform === 'win32') return 'windows_ocr';
    return 'unavailable';
  }

  /**
   * Runs local operating-system text recognition on a PDF file.
   * Scratch scripts live strictly inside `<scratchBaseDir>/ocr_scratch` (inside `<userData>`)
   * so macOS TCC never prompts for home-folder access.
   */
  async extractPagesFromPdfFile(
    pdfPath: string,
    scratchBaseDir: string,
    options?: { maxPages?: number; timeoutMs?: number }
  ): Promise<{
    engine: ScannedPdfExtractionResult['engine'];
    pages: RecognizedPdfPage[];
    errorMessage?: string;
  }> {
    const engine = this.getSupportedEngine();
    if (engine === 'unavailable') {
      return {
        engine,
        pages: [],
        errorMessage:
          'Built-in local text recognition is currently supported on macOS (Vision framework) and Windows 10/11 (Windows built-in text recognition).',
      };
    }

    if (!pdfPath || !fs.existsSync(pdfPath)) {
      return {
        engine,
        pages: [],
        errorMessage:
          'Original PDF file is not available on disk for text extraction. Re-import the PDF or link the matter folder and try again.',
      };
    }

    const scratchDir = path.join(scratchBaseDir, 'ocr_scratch');
    if (!fs.existsSync(scratchDir)) {
      fs.mkdirSync(scratchDir, { recursive: true });
    }

    const maxPages = Math.max(1, Math.min(1500, options?.maxPages ?? 250));
    const timeout = options?.timeoutMs ?? 180_000;
    const maxBuffer = 64 * 1024 * 1024;

    let scriptPath = '';
    try {
      let rawStdout = '';
      if (engine === 'macos_vision') {
        scriptPath = path.join(scratchDir, `vision_extract_${Date.now()}.js`);
        fs.writeFileSync(scriptPath, MACOS_VISION_JXA_SCRIPT, 'utf8');
        const res = await this.execRunner(
          '/usr/bin/osascript',
          ['-l', 'JavaScript', scriptPath, pdfPath, String(maxPages)],
          { cwd: scratchDir, timeout, maxBuffer }
        );
        rawStdout = res.stdout;
      } else {
        scriptPath = path.join(scratchDir, `winrt_extract_${Date.now()}.ps1`);
        fs.writeFileSync(scriptPath, WINDOWS_WINRT_OCR_SCRIPT, 'utf8');
        const res = await this.execRunner(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            scriptPath,
            '-PdfPath',
            pdfPath,
            '-MaxPages',
            String(maxPages),
          ],
          { cwd: scratchDir, timeout, maxBuffer }
        );
        rawStdout = res.stdout;
      }

      const trimmed = rawStdout.trim();
      const jsonStart = trimmed.indexOf('[');
      const jsonObjStart = trimmed.indexOf('{');
      let parsed: unknown;
      if (jsonStart !== -1) {
        parsed = JSON.parse(trimmed.slice(jsonStart));
      } else if (jsonObjStart !== -1) {
        parsed = [JSON.parse(trimmed.slice(jsonObjStart))];
      } else {
        parsed = [];
      }

      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const pages: RecognizedPdfPage[] = rows
        .map((r, idx) => {
          const obj = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
          return {
            pageNumber: Number(obj.pageNumber) || idx + 1,
            text: String(obj.text || '').trim(),
          };
        })
        .sort((a, b) => a.pageNumber - b.pageNumber);

      return { engine, pages };
    } catch (err) {
      return {
        engine,
        pages: [],
        errorMessage:
          err instanceof Error
            ? err.message
            : 'Local operating-system text extraction failed.',
      };
    } finally {
      if (scriptPath && fs.existsSync(scriptPath)) {
        try {
          fs.unlinkSync(scriptPath);
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }

  /**
   * Runs local OS text recognition on an indexed scanned PDF document in LegalDatabase,
   * replaces its placeholder content & page anchors, re-indexes `document_chunks`,
   * and marks `extractionStatus = 'extracted'`.
   */
  async extractAndIndexDocument(
    db: LegalDatabase,
    docId: string,
    options?: { maxPages?: number; timeoutMs?: number }
  ): Promise<{
    extraction: ScannedPdfExtractionResult;
    document: MatterDocument | null;
  }> {
    const doc = db.getDocument(docId);
    if (!doc) {
      return {
        extraction: {
          documentId: docId,
          success: false,
          engine: this.getSupportedEngine(),
          pagesExtracted: 0,
          charactersExtracted: 0,
          errorMessage: `Document not found: ${docId}`,
        },
        document: null,
      };
    }

    const blobCandidate = path.join(
      db.getStorageDir(),
      'document_blobs',
      `${doc.id.replace(/[^a-zA-Z0-9._-]/g, '_')}.pdf`
    );
    const resolvedPdfPath =
      doc.sourceFilePath && fs.existsSync(doc.sourceFilePath)
        ? doc.sourceFilePath
        : fs.existsSync(blobCandidate)
        ? blobCandidate
        : '';

    const runResult = await this.extractPagesFromPdfFile(
      resolvedPdfPath,
      db.getStorageDir(),
      options
    );

    if (runResult.errorMessage) {
      return {
        extraction: {
          documentId: docId,
          success: false,
          engine: runResult.engine,
          pagesExtracted: 0,
          charactersExtracted: 0,
          errorMessage: runResult.errorMessage,
        },
        document: doc,
      };
    }

    const nonEmptyPages = runResult.pages.filter((p) => p.text.trim().length > 0);
    if (nonEmptyPages.length === 0) {
      return {
        extraction: {
          documentId: docId,
          success: false,
          engine: runResult.engine,
          pagesExtracted: runResult.pages.length,
          charactersExtracted: 0,
          errorMessage:
            'Text recognition completed, but no readable text was detected on the scanned pages.',
        },
        document: doc,
      };
    }

    let runningParagraph = 1;
    const parsedPages: ParsedDocumentPage[] = runResult.pages.map((p) => {
      const text = p.text.trim();
      const lines = text
        .split(/\n+/)
        .map((l) => l.trim())
        .filter(Boolean);
      const paraCount = Math.max(1, lines.length);
      const heading = lines.find(
        (l) => l === l.toUpperCase() && l.length >= 5 && l.length <= 90 && /[A-Z]{3,}/.test(l)
      );
      const page: ParsedDocumentPage = {
        pageNumber: p.pageNumber,
        batesLabel: extractFirstBatesLabel(text),
        sectionTitle: heading,
        paragraphStart: runningParagraph,
        paragraphEnd: runningParagraph + paraCount - 1,
        text: text || `[Page ${p.pageNumber}: no readable text detected]`,
      };
      runningParagraph += paraCount;
      return page;
    });

    const combinedContent = parsedPages
      .map((p) => p.text)
      .filter(Boolean)
      .join('\n\n')
      .trim();
    const summary =
      combinedContent.replace(/\s+/g, ' ').slice(0, 160) ||
      `Extracted text from ${parsedPages.length} scanned page(s).`;

    const updatedDoc = db.updateDocument(docId, {
      content: combinedContent,
      pages: parsedPages,
      pageCount: Math.max(doc.pageCount, parsedPages.length),
      summary,
      extractionStatus: 'extracted',
    });

    return {
      extraction: {
        documentId: docId,
        success: true,
        engine: runResult.engine,
        pagesExtracted: parsedPages.length,
        charactersExtracted: combinedContent.length,
      },
      document: updatedDoc,
    };
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DocumentCategory,
  FolderSyncResult,
  MatterDocument,
} from '../../shared/types';
import { computeAutoBatesRange } from '../../shared/sourceVerification';
import { LegalDatabase } from '../db/database';
import {
  parseDocumentBuffer,
  SUPPORTED_IMPORT_EXTENSIONS,
} from './DocxParser';

export function isSupportedImportExtension(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase().replace(/^\./, '');
  return (SUPPORTED_IMPORT_EXTENSIONS as readonly string[]).includes(ext);
}

export function inferCategoryFromFileName(fileName: string): DocumentCategory {
  const lower = fileName.toLowerCase();
  if (lower.includes('deposition') || lower.includes('transcript') || lower.includes('bwc')) {
    return 'DEPOSITION';
  }
  if (
    lower.includes('motion') ||
    lower.includes('brief') ||
    lower.includes('complaint') ||
    lower.includes('pleading') ||
    lower.includes('petition') ||
    lower.includes('answer')
  ) {
    return 'PLEADING';
  }
  if (
    lower.includes('contract') ||
    lower.includes('agreement') ||
    lower.includes('lease') ||
    lower.includes('nda') ||
    lower.includes('amendment')
  ) {
    return 'CONTRACT';
  }
  if (
    lower.includes('statute') ||
    lower.includes('authority') ||
    lower.includes('rule') ||
    lower.includes('opinion')
  ) {
    return 'STATUTE_AUTHORITY';
  }
  return 'EXHIBIT';
}

interface DiscoveredFolderFile {
  fullPath: string;
  fileName: string;
  relativePath: string;
  exhibitGroup?: string;
  mtimeMs: number;
  sizeBytes: number;
}

function normalizeRelativePath(relPath: string): string {
  return relPath.split(path.sep).join('/').replace(/^\/+/, '');
}

function formatExhibitGroup(relativePath: string): string | undefined {
  const dir = path.posix.dirname(relativePath);
  if (!dir || dir === '.') return undefined;
  return dir
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .join(' / ');
}

function shouldSkipEntryName(name: string): boolean {
  return (
    name.startsWith('.') ||
    name.startsWith('~$') ||
    name === 'node_modules' ||
    name === '__MACOSX'
  );
}

function collectSupportedFilesRecursively(
  rootDir: string
): DiscoveredFolderFile[] {
  const discovered: DiscoveredFolderFile[] = [];
  const visitedDirs = new Set<string>();

  const walk = (currentDir: string) => {
    let realDir = currentDir;
    try {
      realDir = fs.realpathSync(currentDir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (shouldSkipEntryName(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            walk(fullPath);
            continue;
          }
          if (stat.isFile() && isSupportedImportExtension(entry.name)) {
            const rel = normalizeRelativePath(path.relative(rootDir, fullPath));
            discovered.push({
              fullPath,
              fileName: entry.name,
              relativePath: rel,
              exhibitGroup: formatExhibitGroup(rel),
              mtimeMs: Math.trunc(stat.mtimeMs),
              sizeBytes: stat.size,
            });
          }
        } catch {
          // Ignore broken symlinks
        }
        continue;
      }

      if (entry.isFile() && isSupportedImportExtension(entry.name)) {
        try {
          const stat = fs.statSync(fullPath);
          const rel = normalizeRelativePath(path.relative(rootDir, fullPath));
          discovered.push({
            fullPath,
            fileName: entry.name,
            relativePath: rel,
            exhibitGroup: formatExhibitGroup(rel),
            mtimeMs: Math.trunc(stat.mtimeMs),
            sizeBytes: stat.size,
          });
        } catch {
          // Ignore unreadable or transient files
        }
      }
    }
  };

  walk(rootDir);
  return discovered.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export class MatterFolderWatcher {
  private activeWatcher: fs.FSWatcher | null = null;
  private watchedMatterId: string | null = null;
  private watchedPath: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceMs: number;

  constructor(private db: LegalDatabase, options?: { debounceMs?: number }) {
    this.debounceMs = options?.debounceMs ?? 200;
  }

  /**
   * Resolves a matter's folderPath (expanding leading `~` to os.homedir() or storageDir fallback)
   * without touching or creating directories on disk.
   */
  resolveFolderPath(folderPath: string): string {
    const trimmed = (folderPath || '').trim();
    if (!trimmed) return '';
    if (trimmed === '~') {
      return '';
    }
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      const homeResolved = path.join(os.homedir(), trimmed.slice(2));
      if (fs.existsSync(homeResolved)) {
        return homeResolved;
      }
      // Fallback check inside <storageDir>/matters/<basename>
      const storageMattersCandidate = path.join(
        this.db.getStorageDir(),
        'matters',
        path.basename(trimmed)
      );
      if (fs.existsSync(storageMattersCandidate)) {
        return storageMattersCandidate;
      }
      return homeResolved;
    }
    return path.resolve(trimmed);
  }

  /**
   * Recursively scans the matter's linked local folder, preserves relative subfolder
   * paths as exhibit groups, indexes new supported files, and incrementally re-indexes
   * modified files via mtime + SHA-256 content hash without creating duplicates.
   */
  syncMatterFolder(matterId: string): FolderSyncResult {
    const matter = this.db.getMatter(matterId);
    if (!matter || matter.id !== matterId) {
      return {
        matterId,
        resolvedPath: '',
        folderExists: false,
        syncedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        newDocuments: [],
        updatedDocuments: [],
      };
    }

    const resolvedPath = this.resolveFolderPath(matter.folderPath);
    if (!resolvedPath || resolvedPath === os.homedir()) {
      return {
        matterId,
        resolvedPath,
        folderExists: false,
        syncedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        newDocuments: [],
        updatedDocuments: [],
      };
    }

    let isDir = false;
    try {
      isDir = fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory();
    } catch {
      isDir = false;
    }

    if (!isDir) {
      return {
        matterId,
        resolvedPath,
        folderExists: false,
        syncedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        newDocuments: [],
        updatedDocuments: [],
      };
    }

    const discoveredFiles = collectSupportedFilesRecursively(resolvedPath);
    const existingDocs = this.db.listDocuments(matterId);

    const existingByRelativePath = new Map<string, MatterDocument>();
    const existingLegacyByFileName = new Map<string, MatterDocument>();
    const missingSyncedBySha = new Map<string, MatterDocument[]>();
    const discoveredRelKeys = new Set(
      discoveredFiles.map((f) => f.relativePath.trim().toLowerCase())
    );
    const normalizedRootWithSep = resolvedPath.endsWith(path.sep)
      ? resolvedPath
      : `${resolvedPath}${path.sep}`;

    const isSyncedFromThisFolder = (doc: MatterDocument): boolean => {
      if (doc.category === 'WORK_PRODUCT') return false;
      if (doc.id.startsWith('doc-sync-')) return true;
      if (
        doc.sourceFilePath &&
        path.resolve(doc.sourceFilePath).startsWith(normalizedRootWithSep)
      ) {
        return true;
      }
      return false;
    };

    for (const doc of existingDocs) {
      if (doc.relativePath) {
        const relKey = doc.relativePath.trim().toLowerCase();
        existingByRelativePath.set(relKey, doc);
        if (
          isSyncedFromThisFolder(doc) &&
          !discoveredRelKeys.has(relKey) &&
          doc.contentSha256
        ) {
          const list = missingSyncedBySha.get(doc.contentSha256) || [];
          list.push(doc);
          missingSyncedBySha.set(doc.contentSha256, list);
        }
      } else {
        const key = doc.fileName.trim().toLowerCase();
        if (!existingLegacyByFileName.has(key)) {
          existingLegacyByFileName.set(key, doc);
        }
      }
    }

    const newDocuments: MatterDocument[] = [];
    const updatedDocuments: MatterDocument[] = [];
    const matchedDocIds = new Set<string>();
    let skippedCount = 0;
    let removedCount = 0;
    let dbDirty = false;

    const trackedDocsForBates: Array<Pick<MatterDocument, 'batesRange'>> = [
      ...existingDocs,
    ];

    for (const entry of discoveredFiles) {
      const relKey = entry.relativePath.trim().toLowerCase();
      const nameKey = entry.fileName.trim().toLowerCase();
      const existingMatch =
        existingByRelativePath.get(relKey) ??
        (!entry.exhibitGroup ? existingLegacyByFileName.get(nameKey) : undefined);

      try {
        if (existingMatch) {
          matchedDocIds.add(existingMatch.id);

          // Fast-path: identical mtime AND identical byte size AND already hashed -> unchanged
          if (
            existingMatch.fileMtimeMs !== undefined &&
            existingMatch.fileMtimeMs === entry.mtimeMs &&
            existingMatch.fileSizeBytes !== undefined &&
            existingMatch.fileSizeBytes === entry.sizeBytes &&
            existingMatch.contentSha256 &&
            existingMatch.relativePath === entry.relativePath
          ) {
            skippedCount++;
            continue;
          }

          const buffer = fs.readFileSync(entry.fullPath);
          const contentSha256 = crypto
            .createHash('sha256')
            .update(buffer)
            .digest('hex');

          // Content hash unchanged (e.g., mtime touched or legacy doc gaining hash/size metadata)
          if (
            existingMatch.contentSha256 &&
            existingMatch.contentSha256 === contentSha256
          ) {
            this.db.updateDocument(
              existingMatch.id,
              {
                relativePath: entry.relativePath,
                exhibitGroup: entry.exhibitGroup,
                sourceFilePath: entry.fullPath,
                fileMtimeMs: entry.mtimeMs,
                fileSizeBytes: entry.sizeBytes,
                contentSha256,
              },
              false
            );
            dbDirty = true;
            skippedCount++;
            continue;
          }

          const parsed = parseDocumentBuffer(buffer, entry.fileName);

          // Preserve locally OCR-extracted text if the underlying PDF still has no embedded text layer
          if (
            existingMatch.extractionStatus === 'extracted' &&
            parsed.extractionStatus === 'scanned_no_text'
          ) {
            this.db.updateDocument(
              existingMatch.id,
              {
                relativePath: entry.relativePath,
                exhibitGroup: entry.exhibitGroup,
                sourceFilePath: entry.fullPath,
                fileMtimeMs: entry.mtimeMs,
                fileSizeBytes: entry.sizeBytes,
                contentSha256,
              },
              false
            );
            dbDirty = true;
            skippedCount++;
            continue;
          }

          // Legacy doc without stored hash whose parsed text is identical: backfill hash without reporting spurious update
          if (
            !existingMatch.contentSha256 &&
            parsed.content === existingMatch.content
          ) {
            this.db.updateDocument(
              existingMatch.id,
              {
                relativePath: entry.relativePath,
                exhibitGroup: entry.exhibitGroup,
                sourceFilePath: entry.fullPath,
                fileMtimeMs: entry.mtimeMs,
                fileSizeBytes: entry.sizeBytes,
                contentSha256,
                extractionStatus: parsed.extractionStatus,
              },
              false
            );
            dbDirty = true;
            skippedCount++;
            continue;
          }

          // File was genuinely modified: re-index pages and chunks in place (zero duplicates)
          const updatedDoc = this.db.updateDocument(
            existingMatch.id,
            {
              title: parsed.suggestedTitle || existingMatch.title || entry.fileName,
              fileName: entry.fileName,
              content: parsed.content,
              summary:
                parsed.summary ||
                parsed.content.replace(/\s+/g, ' ').trim().slice(0, 140) ||
                `Re-indexed from matter folder (${entry.relativePath})`,
              pageCount: Math.max(
                1,
                parsed.pageCount || Math.ceil(parsed.content.length / 1800)
              ),
              pages: parsed.pages,
              relativePath: entry.relativePath,
              exhibitGroup: entry.exhibitGroup,
              sourceFilePath: entry.fullPath,
              fileMtimeMs: entry.mtimeMs,
              fileSizeBytes: entry.sizeBytes,
              contentSha256,
              extractionStatus: parsed.extractionStatus,
            },
            false
          );
          if (updatedDoc) {
            dbDirty = true;
            existingByRelativePath.set(relKey, updatedDoc);
            updatedDocuments.push(updatedDoc);
          }
          continue;
        }

        // Brand-new path discovered (could be a renamed/moved synced file or genuinely new file)
        const buffer = fs.readFileSync(entry.fullPath);
        const contentSha256 = crypto
          .createHash('sha256')
          .update(buffer)
          .digest('hex');

        // Detect rename/move of an existing synced file via matching SHA-256 -> update in place (preserves ID & OCR)
        const movedCandidates = missingSyncedBySha.get(contentSha256);
        const movedDoc = movedCandidates?.shift();
        if (movedDoc) {
          matchedDocIds.add(movedDoc.id);
          const relocated = this.db.updateDocument(
            movedDoc.id,
            {
              fileName: entry.fileName,
              relativePath: entry.relativePath,
              exhibitGroup: entry.exhibitGroup,
              sourceFilePath: entry.fullPath,
              fileMtimeMs: entry.mtimeMs,
              fileSizeBytes: entry.sizeBytes,
              contentSha256,
            },
            false
          );
          if (relocated) {
            dbDirty = true;
            existingByRelativePath.set(relKey, relocated);
            updatedDocuments.push(relocated);
          }
          continue;
        }

        const parsed = parseDocumentBuffer(buffer, entry.fileName);
        const now = new Date().toISOString();
        const batesRange = computeAutoBatesRange(trackedDocsForBates, parsed.pages);
        trackedDocsForBates.push({ batesRange });

        const docId = `doc-sync-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newDoc: MatterDocument = {
          id: docId,
          matterId,
          title: parsed.suggestedTitle || entry.fileName,
          fileName: entry.fileName,
          relativePath: entry.relativePath,
          exhibitGroup: entry.exhibitGroup,
          sourceFilePath: entry.fullPath,
          fileMtimeMs: entry.mtimeMs,
          fileSizeBytes: entry.sizeBytes,
          contentSha256,
          extractionStatus: parsed.extractionStatus,
          category: inferCategoryFromFileName(entry.relativePath),
          batesRange,
          pageCount: Math.max(
            1,
            parsed.pageCount || Math.ceil(parsed.content.length / 1800)
          ),
          summary:
            parsed.summary ||
            parsed.content.replace(/\s+/g, ' ').trim().slice(0, 140) ||
            `Auto-synced from matter folder (${entry.relativePath})`,
          content: parsed.content,
          pages: parsed.pages?.map((p) => ({
            id: `${docId}-p${p.pageNumber}`,
            documentId: docId,
            pageNumber: p.pageNumber,
            batesLabel: p.batesLabel,
            sectionTitle: p.sectionTitle,
            paragraphStart: p.paragraphStart,
            paragraphEnd: p.paragraphEnd,
            text: p.text,
          })),
          createdAt: now,
          updatedAt: now,
        };

        const inserted = this.db.insertDocument(newDoc, false);
        dbDirty = true;
        matchedDocIds.add(inserted.id);
        existingByRelativePath.set(relKey, inserted);
        newDocuments.push(inserted);
      } catch (err) {
        console.warn(
          `[MatterFolderWatcher] Skipped unreadable or invalid file "${entry.relativePath}":`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    // Prune documents that were previously synced from this folder but have since been deleted on disk
    for (const doc of existingDocs) {
      if (matchedDocIds.has(doc.id)) continue;
      if (!isSyncedFromThisFolder(doc)) continue;
      const diskPath =
        doc.sourceFilePath ||
        (doc.relativePath ? path.join(resolvedPath, doc.relativePath) : '');
      if (diskPath && !fs.existsSync(diskPath)) {
        if (this.db.deleteDocument(doc.id, false)) {
          removedCount++;
          dbDirty = true;
        }
      }
    }

    // Batch-flush SQLite database once at the end of the sync pass (avoids O(N^2) disk rewrites)
    if (dbDirty) {
      this.db.flush();
    }

    return {
      matterId,
      resolvedPath,
      folderExists: true,
      syncedCount: newDocuments.length + updatedDocuments.length + removedCount,
      updatedCount: updatedDocuments.length,
      removedCount,
      skippedCount,
      newDocuments,
      updatedDocuments,
    };
  }

  /**
   * Runs an initial recursive sync on the matter's folder and starts a live
   * recursive filesystem watcher (`fs.watch`) if the directory exists on disk.
   */
  watchMatter(
    matterId: string,
    onAutoSynced?: (result: FolderSyncResult) => void
  ): FolderSyncResult {
    this.stopWatching();
    const initial = this.syncMatterFolder(matterId);
    if (initial.syncedCount > 0) {
      onAutoSynced?.(initial);
    }

    if (!initial.folderExists || !initial.resolvedPath) {
      return initial;
    }

    const handleWatchEvent = (_eventType: string, filename: string | Buffer | null) => {
      if (filename) {
        const nameStr = String(filename);
        const base = path.basename(nameStr);
        if (shouldSkipEntryName(base)) {
          return;
        }
      }
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        if (!this.watchedMatterId) return;
        const res = this.syncMatterFolder(this.watchedMatterId);
        if (res.syncedCount > 0) {
          onAutoSynced?.(res);
        }
      }, this.debounceMs);
    };

    try {
      this.watchedMatterId = matterId;
      this.watchedPath = initial.resolvedPath;
      try {
        this.activeWatcher = fs.watch(
          initial.resolvedPath,
          { persistent: false, recursive: true },
          handleWatchEvent
        );
      } catch {
        this.activeWatcher = fs.watch(
          initial.resolvedPath,
          { persistent: false },
          handleWatchEvent
        );
      }
      this.activeWatcher.on('error', () => {
        this.stopWatching();
      });
    } catch {
      this.stopWatching();
    }

    return initial;
  }

  getWatchedMatterId(): string | null {
    return this.watchedMatterId;
  }

  getWatchedPath(): string | null {
    return this.watchedPath;
  }

  stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.activeWatcher) {
      try {
        this.activeWatcher.close();
      } catch {
        // ignore close errors
      }
      this.activeWatcher = null;
    }
    this.watchedMatterId = null;
    this.watchedPath = null;
  }
}

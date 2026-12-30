import fs from 'node:fs';
import path from 'node:path';
import { RoutingDecisionLog } from '../../../shared/types';
import { LegalDatabase } from '../../db/database';

export class RoutingDebugLogger {
  private logDirectory: string;
  private jsonlFilePath: string;

  constructor(private db: LegalDatabase) {
    this.logDirectory = path.join(db.getStorageDir(), 'logs');
    this.jsonlFilePath = path.join(this.logDirectory, 'routing-decisions.jsonl');
    this.ensureLogDir();
  }

  private ensureLogDir(): void {
    if (!fs.existsSync(this.logDirectory)) {
      try {
        fs.mkdirSync(this.logDirectory, { recursive: true });
      } catch {
        // Ignore if created concurrently
      }
    }
  }

  /**
   * Strips raw client-identifying `localValue` strings before writing outside SQLite
   * (append-only JSONL log or exported diagnostic/compliance bundle).
   */
  private sanitizeDecisionForExport(decision: RoutingDecisionLog): RoutingDecisionLog {
    if (!decision.piiAudit) {
      return decision;
    }
    return {
      ...decision,
      piiAudit: {
        ...decision.piiAudit,
        ...(Array.isArray(decision.piiAudit.redactedEntries)
          ? {
              redactedEntries: decision.piiAudit.redactedEntries.map((entry) => ({
                ...entry,
                localValue: '[HELD_LOCAL_ONLY]',
              })),
            }
          : {}),
      },
    };
  }

  /**
   * Appends decision telemetry to SQLite and sanitized local append-only JSON Lines file.
   */
  public async logDecision(decision: RoutingDecisionLog): Promise<void> {
    // 1. Persist to SQLite
    this.db.insertRoutingDebugLog(decision, true);

    // 2. Stream sanitized record (no raw localValue PII) to append-only JSONL
    try {
      this.ensureLogDir();
      const line = JSON.stringify(this.sanitizeDecisionForExport(decision)) + '\n';
      fs.appendFileSync(this.jsonlFilePath, line, 'utf8');
    } catch (err) {
      console.error('Failed writing routing decision to JSONL log:', err);
    }
  }

  public getLogs(matterId?: string, limit = 50): RoutingDecisionLog[] {
    return this.db.listRoutingDebugLogs(matterId, limit);
  }

  public clearLogs(matterId?: string): void {
    this.db.clearRoutingDebugLogs(matterId);
    if (!fs.existsSync(this.jsonlFilePath)) {
      return;
    }
    try {
      if (!matterId) {
        fs.writeFileSync(this.jsonlFilePath, '', 'utf8');
        return;
      }
      const raw = fs.readFileSync(this.jsonlFilePath, 'utf8');
      const kept = raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .filter((line) => {
          try {
            const parsed = JSON.parse(line) as { matterId?: string };
            return parsed.matterId !== matterId;
          } catch {
            return true;
          }
        });
      fs.writeFileSync(
        this.jsonlFilePath,
        kept.length > 0 ? `${kept.join('\n')}\n` : '',
        'utf8'
      );
    } catch (err) {
      console.error('Failed clearing routing decisions JSONL log:', err);
    }
  }

  /**
   * Exports sanitized diagnostic bundle as JSON string or writes to disk if path given.
   */
  public async exportLogs(destinationPath?: string): Promise<string> {
    const logs = this.db.listRoutingDebugLogs(undefined, 500);
    const exportBundle = {
      exportedAt: new Date().toISOString(),
      format: 'LexHarness Routing Decision Telemetry Audit Bundle',
      totalDecisions: logs.length,
      decisions: logs.map((log) => this.sanitizeDecisionForExport(log)),
    };
    const jsonStr = JSON.stringify(exportBundle, null, 2);

    if (destinationPath) {
      const dir = path.dirname(destinationPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(destinationPath, jsonStr, 'utf8');
    }

    return jsonStr;
  }

  public getJsonlPath(): string {
    return this.jsonlFilePath;
  }
}

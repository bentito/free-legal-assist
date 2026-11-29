import fs from 'node:fs';
import path from 'node:path';
import { MatterRosterEntity } from './PiiScrubberVault';

export class OnnxPiiClassifier {
  private isModelLoaded = false;
  private onnxSession: unknown = null;

  constructor(private modelPath?: string) {
    this.initModel();
  }

  private initModel(): void {
    const candidatePaths = [
      this.modelPath,
      path.join(process.cwd(), 'resources', 'models', 'legal-ner-scrubber.onnx'),
      path.join(__dirname, '../../../../resources', 'models', 'legal-ner-scrubber.onnx'),
      path.join(__dirname, '../../../resources', 'models', 'legal-ner-scrubber.onnx'),
      process.resourcesPath
        ? path.join(process.resourcesPath, 'resources', 'models', 'legal-ner-scrubber.onnx')
        : undefined,
      process.resourcesPath
        ? path.join(process.resourcesPath, 'models', 'legal-ner-scrubber.onnx')
        : undefined,
    ].filter(Boolean) as string[];

    const candidatePath = candidatePaths.find((p) => fs.existsSync(p));

    if (!candidatePath) {
      this.isModelLoaded = false;
      return;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const ort = require('onnxruntime-node');
      if (ort && ort.InferenceSession) {
        ort.InferenceSession.create(candidatePath)
          .then((session: unknown) => {
            this.onnxSession = session;
            this.isModelLoaded = true;
          })
          .catch(() => {
            this.isModelLoaded = false;
          });
      }
    } catch {
      this.isModelLoaded = false;
    }
  }

  /**
   * Scans text for contextual legal entities not in the initial Matter roster,
   * such as unlisted law enforcement officers, judges, or witnesses.
   */
  public async extractContextualEntities(text: string): Promise<MatterRosterEntity[]> {
    if (!text || text.trim().length === 0) return [];

    const entities: MatterRosterEntity[] = [];

    // 1. Detect Law Enforcement Officers: e.g. "Trooper Daniel Kelly", "Officer David Chen", "Deputy Sheriff Miller"
    const officerRegex = /\b(?:Trooper|Officer|Deputy|Sheriff|Corporal|Sergeant|Detective|Lieutenant|Sgt\.|Ofc\.|Trp\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    const rawOfficers: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = officerRegex.exec(text)) !== null) {
      const fullTitle = match[0].trim();
      if (!rawOfficers.includes(fullTitle)) {
        rawOfficers.push(fullTitle);
      }
    }
    // Prefer full 3-word names (e.g. "Trooper Garrett Cole") over short 2-word forms ("Trooper Cole")
    const sortedOfficers = [...rawOfficers].sort(
      (a, b) => b.split(/\s+/).length - a.split(/\s+/).length
    );
    for (const fullTitle of sortedOfficers) {
      const words = fullTitle.split(/\s+/);
      const lastName = words[words.length - 1];
      const alreadyCoveredByFullName = entities.some((e) => {
        if (e.category !== 'OFFICER_NAME') return false;
        const eWords = e.name.split(/\s+/);
        return (
          eWords.length >= 3 &&
          words.length === 2 &&
          eWords[eWords.length - 1].toLowerCase() === lastName.toLowerCase()
        );
      });
      if (!alreadyCoveredByFullName && !entities.some((e) => e.name === fullTitle)) {
        entities.push({
          name: fullTitle,
          category: 'OFFICER_NAME',
          tokenPrefix: 'LAW_ENFORCEMENT_WITNESS',
        });
      }
    }

    // 2. Detect Judges: e.g. "Judge Mary Miles Teachout", "Honorable David A. Suntag"
    const judgeRegex = /\b(?:Judge|Honorable|Hon\.)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+|\s+[A-Z]\.?)*)\b/g;
    while ((match = judgeRegex.exec(text)) !== null) {
      const fullJudge = match[0];
      if (!entities.some((e) => e.name === fullJudge)) {
        entities.push({
          name: fullJudge,
          category: 'JUDGE_NAME',
          tokenPrefix: 'JUDGE_NAME',
        });
      }
    }

    return entities;
  }

  public isReady(): boolean {
    return this.isModelLoaded;
  }
}

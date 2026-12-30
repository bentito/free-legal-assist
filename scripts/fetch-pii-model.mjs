#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const MODEL_REPO = 'onnx-community/bert-small-pii-detection-ONNX';
const MODEL_COMMIT = '6cb4e77c2b2c7f81e731b88cffa9b7a6fc675a4c';
const TARGET_DIR = path.join(repoRoot, 'resources', 'models', 'bert-small-pii-detection-int8');

const FILES = [
  {
    remotePath: 'onnx/model_int8.onnx',
    localName: 'model_int8.onnx',
    sha256: '40e94266f077c088d3dda3e12fe7be8faa1cae862c3e3fe84b799439c509095a',
  },
  {
    remotePath: 'config.json',
    localName: 'config.json',
    sha256: '0e4a9201c26b524b3b406dce8b2e1ccc178680775f9c579c351af1d9e3cc0ed7',
  },
  {
    remotePath: 'tokenizer.json',
    localName: 'tokenizer.json',
    sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
  },
];

function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function downloadFile(url, destPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  const tmpPath = `${destPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, Buffer.from(arrayBuffer));
  fs.renameSync(tmpPath, destPath);
}

async function main() {
  fs.mkdirSync(TARGET_DIR, { recursive: true });

  for (const file of FILES) {
    const destPath = path.join(TARGET_DIR, file.localName);
    if (fs.existsSync(destPath)) {
      const existingHash = await computeSha256(destPath);
      if (existingHash === file.sha256) {
        console.log(`[fetch-pii-model] Verified ${file.localName} (sha256 ok)`);
        continue;
      }
      console.warn(
        `[fetch-pii-model] Checksum mismatch on existing ${file.localName} (got ${existingHash}, expected ${file.sha256}). Re-downloading...`
      );
      fs.rmSync(destPath, { force: true });
    }

    const url = `https://huggingface.co/${MODEL_REPO}/resolve/${MODEL_COMMIT}/${file.remotePath}`;
    console.log(`[fetch-pii-model] Downloading ${file.remotePath} @ ${MODEL_COMMIT.slice(0, 10)}...`);
    await downloadFile(url, destPath);

    const downloadedHash = await computeSha256(destPath);
    if (downloadedHash !== file.sha256) {
      fs.rmSync(destPath, { force: true });
      throw new Error(
        `SHA-256 verification failed for ${file.localName}: got ${downloadedHash}, expected ${file.sha256}`
      );
    }
    console.log(`[fetch-pii-model] Downloaded and verified ${file.localName}`);
  }

  const manifestPath = path.join(TARGET_DIR, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        repo: MODEL_REPO,
        commit: MODEL_COMMIT,
        files: FILES.map(({ localName, sha256 }) => ({ localName, sha256 })),
      },
      null,
      2
    )
  );
  console.log(`[fetch-pii-model] Ready at ${TARGET_DIR}`);
}

main().catch((err) => {
  console.error('[fetch-pii-model] FAILED:', err?.message || err);
  process.exit(1);
});

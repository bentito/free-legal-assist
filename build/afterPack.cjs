const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ARCH_MAP = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
};

function pruneOnnxRuntimeBinaries(context) {
  const targetPlatform = context.electronPlatformName;
  const targetArch = ARCH_MAP[context.arch] || String(context.arch);
  const appName = context.packager.appInfo.productFilename;
  const resourcesDir =
    targetPlatform === 'darwin'
      ? path.join(context.appOutDir, `${appName}.app`, 'Contents', 'Resources')
      : path.join(context.appOutDir, 'resources');
  const ortBinDir = path.join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    'onnxruntime-node',
    'bin'
  );

  if (!fs.existsSync(ortBinDir)) {
    return;
  }

  for (const napiEntry of fs.readdirSync(ortBinDir, { withFileTypes: true })) {
    if (!napiEntry.isDirectory()) continue;
    const napiPath = path.join(ortBinDir, napiEntry.name);
    for (const osEntry of fs.readdirSync(napiPath, { withFileTypes: true })) {
      if (!osEntry.isDirectory()) continue;
      const osPath = path.join(napiPath, osEntry.name);
      if (osEntry.name !== targetPlatform) {
        fs.rmSync(osPath, { recursive: true, force: true });
        continue;
      }
      if (targetArch === 'universal') continue;
      for (const archEntry of fs.readdirSync(osPath, { withFileTypes: true })) {
        if (!archEntry.isDirectory()) continue;
        if (archEntry.name !== targetArch) {
          fs.rmSync(path.join(osPath, archEntry.name), {
            recursive: true,
            force: true,
          });
          continue;
        }
        // CPU-only inference is hardcoded; drop unused delay-loaded GPU DLLs on Windows
        if (targetPlatform === 'win32') {
          for (const unusedDll of ['DirectML.dll', 'dxcompiler.dll']) {
            const dllPath = path.join(osPath, archEntry.name, unusedDll);
            if (fs.existsSync(dllPath)) {
              fs.rmSync(dllPath, { force: true });
            }
          }
        }
        // Drop unreferenced versioned macOS dylib duplicate when libonnxruntime.1.dylib is present
        if (targetPlatform === 'darwin') {
          const archDir = path.join(osPath, archEntry.name);
          if (fs.existsSync(path.join(archDir, 'libonnxruntime.1.dylib'))) {
            for (const f of fs.readdirSync(archDir)) {
              if (/^libonnxruntime\.1\.\d+(?:\.\d+)*\.dylib$/.test(f)) {
                fs.rmSync(path.join(archDir, f), { force: true });
              }
            }
          }
        }
      }
    }
  }
}

exports.default = async function afterPack(context) {
  pruneOnnxRuntimeBinaries(context);

  if (context.electronPlatformName !== 'darwin') {
    return;
  }
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  try {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
      stdio: 'inherit',
    });
  } catch (err) {
    console.warn('Ad-hoc codesign in afterPack failed:', err);
  }
};

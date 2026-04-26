'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC_VAD = path.join(ROOT, 'node_modules', '@ricky0123', 'vad-web', 'dist');
const SRC_TRANSFORMERS = path.join(ROOT, 'node_modules', '@huggingface', 'transformers', 'dist');
const SRC_ORT_VAD = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
const NESTED_ORT = path.join(
  ROOT,
  'node_modules',
  '@huggingface',
  'transformers',
  'node_modules',
  'onnxruntime-web',
  'dist'
);
const SRC_ORT_TRANSFORMERS = fs.existsSync(NESTED_ORT) ? NESTED_ORT : SRC_ORT_VAD;
const OUT = path.join(ROOT, 'src', 'renderer', 'voice-assets');
const OUT_ORT_VAD = path.join(OUT, 'ort-vad');
const OUT_ORT_TRANSFORMERS = path.join(OUT, 'ort-transformers');

const VAD_FILES = [
  'silero_vad_v5.onnx',
  'silero_vad_legacy.onnx',
  'vad.worklet.bundle.min.js',
  'bundle.min.js',
];

function ortGlueFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^ort-wasm.*\.(mjs|wasm)$/.test(f));
}

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(OUT_ORT_VAD, { recursive: true });
fs.mkdirSync(OUT_ORT_TRANSFORMERS, { recursive: true });

function copy(src, dst) {
  if (!fs.existsSync(src)) {
    console.warn('  skip (missing):', src);
    return;
  }
  fs.copyFileSync(src, dst);
  console.log('  ✓', path.relative(OUT, dst));
}

function pkgVersion(p) {
  try {
    return require(path.join(p, '..', 'package.json')).version;
  } catch (_) {
    return '?';
  }
}

console.log('Copying VAD assets:');
for (const f of VAD_FILES) copy(path.join(SRC_VAD, f), path.join(OUT, f));

{
  const files = ortGlueFiles(SRC_ORT_VAD);
  console.log(`Copying ONNX Runtime WASM for VAD (v${pkgVersion(SRC_ORT_VAD)}, ${files.length} files):`);
  for (const f of files) copy(path.join(SRC_ORT_VAD, f), path.join(OUT_ORT_VAD, f));
}

{
  const files = ortGlueFiles(SRC_ORT_TRANSFORMERS);
  console.log(
    `Copying ONNX Runtime WASM for Transformers (v${pkgVersion(SRC_ORT_TRANSFORMERS)}, ${files.length} files):`
  );
  for (const f of files) copy(path.join(SRC_ORT_TRANSFORMERS, f), path.join(OUT_ORT_TRANSFORMERS, f));
}

console.log('Bundling transformers.js (esbuild):');
const esbuild = require('esbuild');
const bundlePath = path.join(OUT, 'transformers.bundle.mjs');
const entry = path.join(SRC_TRANSFORMERS, 'transformers.web.js');
esbuild.buildSync({
  entryPoints: [entry],
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120'],
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
});
const sizeKb = (fs.statSync(bundlePath).size / 1024).toFixed(0);
console.log(`  ✓ transformers.bundle.mjs (${sizeKb} KB)`);

console.log('Done →', OUT);

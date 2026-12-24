#!/usr/bin/env node
/**
 * Build a self-contained static-website folder for upload: dist/
 *
 * The runtime only needs the HTML/CSS/modules, web-optimized GLBs, the
 * remaining small original GLBs, detail-page JPGs and the BGM audio.
 * QA screenshots, preview images, source model masters and design tools are
 * intentionally excluded from the upload bundle.
 *
 * Usage: node tools/build-static-site.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const SRC = path.join(ROOT, 'src');

function copyFile(relativePath, required = true) {
  const from = path.join(ROOT, relativePath);
  if (!fs.existsSync(from)) {
    if (required) throw new Error(`Missing runtime asset: ${relativePath}`);
    return false;
  }
  const to = path.join(DIST, relativePath);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

function copyTree(relativePath, filter = () => true) {
  const from = path.join(ROOT, relativePath);
  if (!fs.existsSync(from)) throw new Error(`Missing runtime directory: ${relativePath}`);
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const child = path.join(relativePath, entry.name);
    if (entry.isDirectory()) copyTree(child, filter);
    else if (filter(child)) copyFile(child);
  }
}

// Guard against an unexpectedly configured destructive clean target.
if (fs.existsSync(DIST)) {
  const realRoot = fs.realpathSync(ROOT);
  const realDist = fs.realpathSync(DIST);
  if (!realDist.startsWith(realRoot + path.sep)) throw new Error(`Refusing to clean ${DIST}`);
  fs.rmSync(DIST, { recursive: true, force: true });
}
fs.mkdirSync(DIST, { recursive: true });

for (const pageFile of ['index.html', 'styles.css', 'favicon.svg']) copyFile(pageFile);
copyTree('src');
copyTree('vendor');

// Discover every runtime model/image/audio path directly from the shipped source,
// so forgotten references fail instead of producing a silently incomplete build.
const sourceText = [...fs.readdirSync(SRC).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(SRC, f), 'utf8')), fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')].join('\n');
const modelPaths = new Set([...sourceText.matchAll(/(?:\.\.\/)?(模型\/[^'"`\s)]+\.glb)/g)].map((m) => m[1]));
for (const model of [...modelPaths].sort()) copyFile(model);
const imagePaths = new Set([...sourceText.matchAll(/(图片\/景点\/[^'"`\s)]+\.(?:jpg|jpeg|png|webp))/g)].map((m) => m[1]));
for (const image of [...imagePaths].sort()) copyFile(image);
copyFile('音频/minecraft-calm-1.m4a');
fs.writeFileSync(path.join(DIST, '.nojekyll'), '');

let files = 0;
let bytes = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else { files += 1; bytes += fs.statSync(full).size; }
  }
}
walk(DIST);
console.log(`dist/ ready: ${files} files, ${(bytes / 1048576).toFixed(1)} MB (${modelPaths.size} GLBs referenced)`);

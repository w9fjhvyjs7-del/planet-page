#!/usr/bin/env node
/**
 * 离线资源优化：把原始 GLB 精简几何 + 压缩贴图，输出到 模型/web/。
 * 原始模型不会被改动，可随时重新运行。
 *
 * 用法：node tools/optimize-assets.mjs [--only=名称]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, '模型', 'web');
const ONLY = (process.argv.find((arg) => arg.startsWith('--only=')) || '').slice(7);

const { MeshoptSimplifier } = await import(
  pathToFileURL(path.join(ROOT, 'vendor', 'addons', 'meshopt_simplifier.js')).href
);
await MeshoptSimplifier.ready;

/**
 * maxTriangles 与 src/landmarks.js 的预算一致；纹理策略：
 * - single：只有 baseColor 贴图的模型，4096 → 2048 JPEG，保留更多表面细节
 * - pbr：带法线/金属粗糙度的三张贴图模型，2048 → 1024 JPEG
 */
const JOBS = [
  { src: '模型/中山桥.glb', out: '模型/web/中山桥.glb', maxTriangles: 16000, textureMode: 'single', maxTexture: 2048, quality: 88 },
  { src: '模型/兰州牛肉面.glb', out: '模型/web/兰州牛肉面.glb', maxTriangles: 14000, textureMode: 'single', maxTexture: 2048, quality: 88 },
  { src: '模型/张掖七彩丹霞.glb', out: '模型/web/张掖七彩丹霞.glb', maxTriangles: 16000, textureMode: 'single', maxTexture: 2048, quality: 88 },
  { src: '模型/鸣沙山月牙泉.glb', out: '模型/web/鸣沙山月牙泉.glb', maxTriangles: 12000, textureMode: 'single', maxTexture: 2048, quality: 88 },
  { src: '模型/扎尕那.glb', out: '模型/web/扎尕那.glb', maxTriangles: 14000, textureMode: 'pbr', maxTexture: 1024, quality: 86 },
  { src: '模型/防沙田字格.glb', out: '模型/web/防沙田字格.glb', maxTriangles: 12000, textureMode: 'pbr', maxTexture: 1024, quality: 86 },
  { src: '模型/黄河母亲.glb', out: '模型/web/黄河母亲.glb', maxTriangles: 14000, textureMode: 'pbr', maxTexture: 1024, quality: 86 },
  { src: '模型/白塔山.glb', out: '模型/web/白塔山.glb', maxTriangles: 7000, textureMode: 'single', maxTexture: 1024, quality: 88 },
  { src: '模型/崆峒山道观.glb', out: '模型/web/崆峒山道观.glb', maxTriangles: 16000, textureMode: 'single', maxTexture: 1024, quality: 88 },
  { src: '模型/庆阳环州故城.glb', out: '模型/web/庆阳环州故城.glb', maxTriangles: 16000, textureMode: 'single', maxTexture: 1024, quality: 88 },
  // 角色：运行时原本就会把面数降到 50k，这里直接离线降到 50k，并压缩三张 2048 PBR 贴图
  { src: '模型/小人3D模型/boy_character_final.glb', out: '模型/web/boy_character_final.glb', maxTriangles: 50000, textureMode: 'pbr', maxTexture: 1024, quality: 88 },
];

const COMPONENT_ARRAY = {
  5120: Int8Array,
  5121: Uint8Array,
  5122: Int16Array,
  5123: Uint16Array,
  5125: Uint32Array,
  5126: Float32Array,
};
const TYPE_COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const ARRAY_COMPONENT = new Map(
  Object.entries(COMPONENT_ARRAY).map(([code, Ctor]) => [Ctor, Number(code)]),
);

function parseGlb(buffer) {
  const magic = buffer.readUInt32LE(0);
  if (magic !== 0x46546c67) throw new Error('不是合法的 GLB 文件');
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset < buffer.length) {
    const chunkLength = buffer.readUInt32LE(offset);
    const chunkType = buffer.readUInt32LE(offset + 4);
    const chunk = buffer.subarray(offset + 8, offset + 8 + chunkLength);
    if (chunkType === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'));
    else if (chunkType === 0x004e4942) bin = chunk;
    offset += 8 + chunkLength;
  }
  if (!json || !bin) throw new Error('GLB 缺少 JSON 或 BIN 块');
  return { json, bin };
}

function writeGlb(json, bin) {
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  if (jsonPad) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (bin.length % 4)) % 4;
  const binBuf = binPad ? Buffer.concat([bin, Buffer.alloc(binPad, 0)]) : bin;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + binBuf.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonBuf.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binBuf.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHeader, jsonBuf, binHeader, binBuf]);
}

function readAccessor(json, bin, index) {
  const accessor = json.accessors[index];
  const view = json.bufferViews[accessor.bufferView];
  const Ctor = COMPONENT_ARRAY[accessor.componentType];
  if (!Ctor) throw new Error(`不支持的 componentType: ${accessor.componentType}`);
  const components = TYPE_COUNT[accessor.type];
  const elementBytes = components * Ctor.BYTES_PER_ELEMENT;
  const stride = view.byteStride || elementBytes;
  const base = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  if (stride === elementBytes) {
    const start = bin.byteOffset + base;
    return new Ctor(bin.buffer.slice(start, start + accessor.count * elementBytes));
  }
  const out = new Ctor(accessor.count * components);
  for (let i = 0; i < accessor.count; i++) {
    const start = bin.byteOffset + base + i * stride;
    const slice = new Ctor(bin.buffer.slice(start, start + elementBytes));
    out.set(slice, i * components);
  }
  return out;
}

function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function compressTexture(tmpDir, pngBuffer, maxDim, quality, tag) {
  const size = pngSize(pngBuffer);
  const originalMax = size ? Math.max(size.width, size.height) : maxDim * 2;
  // 已经不超过目标尺寸的贴图仍转 JPEG 以减小体积
  const target = Math.min(maxDim, originalMax);
  const pngPath = path.join(tmpDir, `${tag}.png`);
  const jpgPath = path.join(tmpDir, `${tag}.jpg`);
  fs.writeFileSync(pngPath, pngBuffer);
  execFileSync('sips', ['-Z', String(target), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), pngPath, '--out', jpgPath], { stdio: 'ignore' });
  const jpg = fs.readFileSync(jpgPath);
  fs.rmSync(pngPath, { force: true });
  fs.rmSync(jpgPath, { force: true });
  return { buffer: jpg, originalDim: originalMax, targetDim: target };
}

async function optimizeModel(job) {
  const srcPath = path.join(ROOT, job.src);
  if (!fs.existsSync(srcPath)) throw new Error(`找不到模型：${job.src}`);
  const srcBuffer = fs.readFileSync(srcPath);
  const { json, bin } = parseGlb(srcBuffer);
  const beforeBytes = srcBuffer.length;
  const meshes = json.meshes || [];
  const primitives = meshes.flatMap((mesh) => mesh.primitives || []);
  if (primitives.length !== 1) throw new Error(`仅支持单 primitive 模型，实际 ${primitives.length} 个：${job.src}`);
  const primitive = primitives[0];
  const attrEntries = Object.entries(primitive.attributes || {});
  const refCount = attrEntries.length + (primitive.indices !== undefined ? 1 : 0);
  if ((json.accessors || []).length !== refCount) throw new Error('模型包含 primitive 之外的 accessor，已跳过：' + job.src);
  if (primitive.targets) throw new Error('模型包含 morph target，已跳过：' + job.src);

  const positionAccessor = json.accessors[primitive.attributes.POSITION];
  const vertexCountBefore = positionAccessor.count;
  const indicesBefore = readAccessor(json, bin, primitive.indices);
  const indices32 = indicesBefore instanceof Uint32Array ? new Uint32Array(indicesBefore) : Uint32Array.from(indicesBefore);
  const trianglesBefore = indices32.length / 3;

  // ---- 几何简化（与运行时相同的 Meshopt 简化器，但离线执行一次）----
  let simplified = indices32;
  const targetIndexCount = Math.min(indices32.length, job.maxTriangles * 3);
  if (indices32.length > targetIndexCount) {
    const [result] = MeshoptSimplifier.simplify(indices32, readAccessor(json, bin, primitive.attributes.POSITION), 3, targetIndexCount, 0.02, []);
    if (result && result.length && result.length < indices32.length) simplified = result;
  }
  const trianglesAfter = simplified.length / 3;

  // ---- 顶点去重压缩：只留下仍被索引使用的顶点 ----
  const usedFlags = new Uint8Array(vertexCountBefore);
  for (let i = 0; i < simplified.length; i++) usedFlags[simplified[i]] = 1;
  const remap = new Int32Array(vertexCountBefore).fill(-1);
  const usedVertices = [];
  for (let i = 0; i < vertexCountBefore; i++) {
    if (usedFlags[i]) {
      remap[i] = usedVertices.length;
      usedVertices.push(i);
    }
  }
  const vertexCountAfter = usedVertices.length;
  const outIndicesCtor = vertexCountAfter <= 65535 ? Uint16Array : Uint32Array;
  const newIndices = new outIndicesCtor(simplified.length);
  for (let i = 0; i < simplified.length; i++) newIndices[i] = remap[simplified[i]];

  const newViews = [];
  const binParts = [];
  let binOffset = 0;
  const appendBytes = (bytes, target) => {
    const pad = (4 - (binOffset % 4)) % 4;
    if (pad) {
      binParts.push(Buffer.alloc(pad, 0));
      binOffset += pad;
    }
    const byteOffset = binOffset;
    binParts.push(bytes);
    binOffset += bytes.length;
    const view = { buffer: 0, byteOffset, byteLength: bytes.length };
    if (target) view.target = target;
    newViews.push(view);
    return newViews.length - 1 + 1; // 返回 1-based 临时编号，随后统一 -1
  };
  const viewRef = (bytes, target) => appendBytes(bytes, target) - 1;

  const newAccessors = [];
  const newAttributes = {};
  for (const [name, accessorIndex] of attrEntries) {
    const accessor = json.accessors[accessorIndex];
    const comps = TYPE_COUNT[accessor.type];
    const oldData = readAccessor(json, bin, accessorIndex);
    const Ctor = oldData.constructor;
    const newData = new Ctor(vertexCountAfter * comps);
    for (let v = 0; v < vertexCountAfter; v++) {
      const oldV = usedVertices[v];
      const from = oldV * comps;
      const to = v * comps;
      for (let c = 0; c < comps; c++) newData[to + c] = oldData[from + c];
    }
    const bytes = Buffer.from(newData.buffer, newData.byteOffset, newData.byteLength);
    const viewIndex = viewRef(bytes);
    const next = { bufferView: viewIndex, byteOffset: 0, componentType: accessor.componentType, count: vertexCountAfter, type: accessor.type };
    if (accessor.normalized) next.normalized = true;
    if (name === 'POSITION') {
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let v = 0; v < vertexCountAfter; v++) {
        for (let c = 0; c < 3; c++) {
          const value = newData[v * 3 + c];
          if (value < min[c]) min[c] = value;
          if (value > max[c]) max[c] = value;
        }
      }
      next.min = min;
      next.max = max;
    }
    newAccessors.push(next);
    newAttributes[name] = newAccessors.length - 1;
  }

  const indexBytes = Buffer.from(newIndices.buffer, newIndices.byteOffset, newIndices.byteLength);
  const indexView = viewRef(indexBytes, 34963);
  newAccessors.push({ bufferView: indexView, byteOffset: 0, componentType: ARRAY_COMPONENT.get(newIndices.constructor), count: newIndices.length, type: 'SCALAR' });
  const newIndicesAccessor = newAccessors.length - 1;

  // ---- 贴图：PNG → 目标尺寸 JPEG，大幅缩小体积 ----
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planet-opt-'));
  const imageReport = [];
  try {
    for (let i = 0; i < (json.images || []).length; i++) {
      const image = json.images[i];
      if (image.bufferView === undefined) continue;
      const view = json.bufferViews[image.bufferView];
      const start = view.byteOffset || 0;
      const pngBuffer = bin.subarray(start, start + view.byteLength);
      const compressed = compressTexture(tmpDir, pngBuffer, job.maxTexture, job.quality, `${path.basename(job.out, '.glb')}-${i}`);
      const viewIndex = viewRef(compressed.buffer);
      image.mimeType = 'image/jpeg';
      image.bufferView = viewIndex;
      delete image.name;
      imageReport.push({ originalDim: compressed.originalDim, targetDim: compressed.targetDim, kb: Math.round(compressed.buffer.length / 1024) });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const finalBin = Buffer.concat(binParts, binOffset);
  json.accessors = newAccessors;
  json.bufferViews = newViews;
  json.buffers = [{ byteLength: finalBin.length }];
  primitive.attributes = newAttributes;
  primitive.indices = newIndicesAccessor;
  delete primitive.mode;
  if (Array.isArray(json.buffers) && json.buffers.length > 1) throw new Error('不支持的额外 buffer');

  const outBuffer = writeGlb(json, finalBin);
  const outPath = path.join(ROOT, job.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outBuffer);

  return {
    name: path.basename(job.out),
    beforeMB: +(beforeBytes / 1048576).toFixed(2),
    afterMB: +(outBuffer.length / 1048576).toFixed(2),
    trianglesBefore: Math.round(trianglesBefore),
    trianglesAfter: Math.round(trianglesAfter),
    verticesBefore: vertexCountBefore,
    verticesAfter: vertexCountAfter,
    images: imageReport,
  };
}

console.log('开始离线优化（原始模型保留不动，输出到 模型/web/）…');
let totalBefore = 0;
let totalAfter = 0;
const reports = [];
for (const job of JOBS) {
  if (ONLY && !path.basename(job.out).includes(ONLY)) continue;
  const report = await optimizeModel(job);
  reports.push(report);
  totalBefore += report.beforeMB;
  totalAfter += report.afterMB;
  console.log(
    `✓ ${report.name}: ${report.beforeMB}MB → ${report.afterMB}MB | 面 ${report.trianglesBefore.toLocaleString()} → ${report.trianglesAfter.toLocaleString()} | 顶点 ${report.verticesBefore.toLocaleString()} → ${report.verticesAfter.toLocaleString()} | 贴图 ${report.images.map((img) => `${img.originalDim}→${img.targetDim}(${img.kb}KB)`).join(', ')}`,
  );
}
if (reports.length) console.log(`合计：${totalBefore.toFixed(2)}MB → ${totalAfter.toFixed(2)}MB（约减少 ${Math.round((1 - totalAfter / totalBefore) * 100)}%）`);

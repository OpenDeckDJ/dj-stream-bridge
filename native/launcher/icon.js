'use strict';

// 纯 Node.js 应用图标生成器：零外部依赖，直接生成 PNG、macOS .icns 与 Windows .ico。

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([head, tag, data, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, {level: 9})),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function blend(dst, idx, r, g, b, a) {
  const alpha = clamp(a, 0, 1);
  if (alpha <= 0) return;
  const inv = 1 - alpha;
  const da = dst[idx + 3] / 255;
  const outA = alpha + da * inv;
  if (outA <= 0) return;
  dst[idx] = Math.round((r * alpha + dst[idx] * da * inv) / outA);
  dst[idx + 1] = Math.round((g * alpha + dst[idx + 1] * da * inv) / outA);
  dst[idx + 2] = Math.round((b * alpha + dst[idx + 2] * da * inv) / outA);
  dst[idx + 3] = Math.round(outA * 255);
}

function renderIconPng(size) {
  const buf = Buffer.alloc(size * size * 4);
  const half = size * 0.5;
  const aa = 1.4 / size;
  // Rounded squircle bounds (normalized to [-1, 1])
  const boxHalf = 0.86;
  const corner = 0.24;

  for (let py = 0; py < size; py += 1) {
    const ny = (py + 0.5 - half) / half;
    for (let px = 0; px < size; px += 1) {
      const nx = (px + 0.5 - half) / half;
      const idx = (py * size + px) * 4;

      // Signed distance to rounded square
      const qx = Math.abs(nx) - (boxHalf - corner);
      const qy = Math.abs(ny) - (boxHalf - corner);
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const inside = Math.min(Math.max(qx, qy), 0);
      const sdf = outside + inside - corner;
      const mask = 1 - smoothstep(-aa, aa, sdf);
      if (mask <= 0) continue;

      // Subtle dark slate gradient background
      const gy = (ny + 1) * 0.5;
      const bgR = 16 + Math.round(14 * (1 - gy));
      const bgG = 21 + Math.round(17 * (1 - gy));
      const bgB = 33 + Math.round(24 * (1 - gy));
      blend(buf, idx, bgR, bgG, bgB, mask);

      // Subtle border highlight
      const border = (1 - smoothstep(0, aa * 2.5, Math.abs(sdf + 0.025))) * mask;
      if (border > 0) blend(buf, idx, 120, 150, 200, border * 0.22);

      // Turntable platter concentric disc
      const dist = Math.hypot(nx, ny);
      const platter = (1 - smoothstep(0.58 - aa, 0.58 + aa, dist)) * mask;
      if (platter > 0) blend(buf, idx, 10, 13, 21, platter * 0.72);

      // Outer amber glowing jog ring (broken into two sleek arcs)
      const angle = Math.atan2(ny, nx);
      const ringDist = Math.abs(dist - 0.54);
      const ring = (1 - smoothstep(0.055 - aa, 0.055 + aa, ringDist)) * mask;
      if (ring > 0) {
        const cyanArc = angle > -2.35 && angle < -0.55;
        if (cyanArc) blend(buf, idx, 88, 208, 255, ring * 0.96);
        else blend(buf, idx, 242, 168, 52, ring * 0.96);
      }

      // Inner vinyl groove ring
      const groove = (1 - smoothstep(0.018 - aa, 0.018 + aa, Math.abs(dist - 0.35))) * mask;
      if (groove > 0) blend(buf, idx, 180, 198, 224, groove * 0.35);

      // Center hub + amber spindle dot
      const hub = (1 - smoothstep(0.18 - aa, 0.18 + aa, dist)) * mask;
      if (hub > 0) blend(buf, idx, 32, 42, 62, hub * 0.95);
      const dot = (1 - smoothstep(0.075 - aa, 0.075 + aa, dist)) * mask;
      if (dot > 0) blend(buf, idx, 244, 178, 66, dot);

      // Tonearm / bridge accent diagonal bar on lower right
      const ax = nx - 0.34, ay = ny - 0.34;
      const proj = clamp((ax * (-0.707) + ay * 0.707) / 0.28, -1, 1);
      const segD = Math.hypot(ax - proj * (-0.707) * 0.28, ay - proj * 0.707 * 0.28);
      const arm = (1 - smoothstep(0.042 - aa, 0.042 + aa, segD)) * mask;
      if (arm > 0 && nx > 0.05 && ny > 0.05) blend(buf, idx, 238, 244, 252, arm * 0.92);
    }
  }
  return encodePng(size, buf);
}

function assetIconPng(size) {
  const file = path.join(__dirname, 'assets', 'icon-' + size + '.png');
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file);
  } catch {}
  return renderIconPng(size);
}

function buildIcnsBuffer() {
  const entries = [
    ['ic07', assetIconPng(128)],
    ['ic08', assetIconPng(256)],
    ['ic09', assetIconPng(512)],
  ];
  const chunks = entries.map(([type, png]) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, 4, 'ascii');
    h.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([h, png]);
  });
  const total = 8 + chunks.reduce((sum, b) => sum + b.length, 0);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 4, 'ascii');
  head.writeUInt32BE(total, 4);
  return Buffer.concat([head, ...chunks]);
}

function buildIcoBuffer() {
  const sizes = [16, 32, 48, 256];
  const pngs = sizes.map((s) => ({size: s, data: assetIconPng(s)}));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);

  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  for (let i = 0; i < pngs.length; i += 1) {
    const {size, data} = pngs[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(data.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }
  return Buffer.concat([header, dir, ...pngs.map((p) => p.data)]);
}

function writeIcons({icnsPath, icoPath} = {}) {
  if (icnsPath) {
    fs.mkdirSync(path.dirname(icnsPath), {recursive: true});
    fs.writeFileSync(icnsPath, buildIcnsBuffer());
  }
  if (icoPath) {
    fs.mkdirSync(path.dirname(icoPath), {recursive: true});
    fs.writeFileSync(icoPath, buildIcoBuffer());
  }
}

module.exports = {renderIconPng, buildIcnsBuffer, buildIcoBuffer, writeIcons};

if (require.main === module) {
  const outDir = path.resolve(process.argv[2] || '.');
  writeIcons({icnsPath: path.join(outDir, 'AppIcon.icns'), icoPath: path.join(outDir, 'app.ico')});
  console.log('已生成图标：' + outDir);
}

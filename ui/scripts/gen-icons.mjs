import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const uiRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(uiRoot, '..');
const iconsDir = join(repoRoot, 'apps', 'zevan-desktop', 'icons');
const publicDir = join(uiRoot, 'public');

mkdirSync(iconsDir, { recursive: true });
mkdirSync(publicDir, { recursive: true });

// Three D1 refractive prism paths in 64x64 viewBox coordinates
const PATH_STEM = 'M13 17C13 14.8 14.8 13 17 13H23.5V51H17C14.8 51 13 49.2 13 47V17Z';
const PATH_UPPER_WING = 'M28 13H47C49.2 13 51 14.8 51 17V23.5L36.5 38H28V13Z';
const PATH_LOWER_CORNER = 'M51 30.5V47C51 49.2 49.2 51 47 51H30.5L51 30.5Z';

const VIEWBOX_SIZE = 64;
const BOX_HALF = VIEWBOX_SIZE / 2;
const BOX_RADIUS = 14.5;
const CORNER_RADIUS = 4;
const CORNER_TANGENT = 2.2;
const CORNER_LUT_STEPS = 1024;

// Precompute cubic Bezier corner lookup table matching the C13 14.8 14.8 13 17 13 arc
function buildCornerLut() {
  const lut = new Float64Array(CORNER_LUT_STEPS + 1);
  const evalA = (t) => {
    const u = 1 - t;
    return (
      u * u * u * CORNER_RADIUS + 3 * u * u * t * CORNER_RADIUS + 3 * u * t * t * CORNER_TANGENT
    );
  };
  const evalB = (t) => {
    const u = 1 - t;
    return (
      3 * u * u * t * CORNER_TANGENT + 3 * u * t * t * CORNER_RADIUS + t * t * t * CORNER_RADIUS
    );
  };

  for (let i = 0; i <= CORNER_LUT_STEPS; i += 1) {
    const targetA = (i / CORNER_LUT_STEPS) * CORNER_RADIUS;
    let lo = 0;
    let hi = 1;
    for (let iter = 0; iter < 40; iter += 1) {
      const mid = (lo + hi) * 0.5;
      if (evalA(mid) > targetA) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    lut[i] = evalB((lo + hi) * 0.5);
  }
  return lut;
}

const CORNER_LUT = buildCornerLut();

function isInsideCorner(a, b) {
  if (a <= 0 || b <= 0) {
    return true;
  }
  if (a >= CORNER_RADIUS || b >= CORNER_RADIUS) {
    return false;
  }
  const scaled = (a / CORNER_RADIUS) * CORNER_LUT_STEPS;
  const idx = Math.floor(scaled);
  const frac = scaled - idx;
  const maxB =
    idx >= CORNER_LUT_STEPS
      ? CORNER_LUT[CORNER_LUT_STEPS]
      : CORNER_LUT[idx] + frac * (CORNER_LUT[idx + 1] - CORNER_LUT[idx]);
  return b <= maxB;
}

// Hit-test prism segments: 0 background, 1 primary white body, 2 lower-right silver corner
function hitTestPrism(ux, uy) {
  if (ux >= 13 && ux <= 23.5 && uy >= 13 && uy <= 51) {
    if (ux < 17 && uy < 17) {
      return isInsideCorner(17 - ux, 17 - uy) ? 1 : 0;
    }
    if (ux < 17 && uy > 47) {
      return isInsideCorner(17 - ux, uy - 47) ? 1 : 0;
    }
    return 1;
  }
  if (ux >= 28 && ux <= 51 && uy >= 13 && uy <= 38 && ux + uy <= 74.5) {
    if (ux > 47 && uy < 17) {
      return isInsideCorner(ux - 47, 17 - uy) ? 1 : 0;
    }
    return 1;
  }
  if (ux >= 30.5 && ux <= 51 && uy >= 30.5 && uy <= 51 && ux + uy >= 81.5) {
    if (ux > 47 && uy > 47) {
      return isInsideCorner(ux - 47, uy - 47) ? 2 : 0;
    }
    return 2;
  }
  return 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function sdRoundedBox(x, y, halfW, halfH, r) {
  const qx = Math.abs(x) - halfW + r;
  const qy = Math.abs(y) - halfH + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderZevanRgba(size, options = {}) {
  const { smallCrisp = size <= 32 } = options;
  const ss = size <= 64 ? 8 : 4;
  const totalSamples = ss * ss;
  const rgba = Buffer.alloc(size * size * 4);

  const borderPx = Math.max(1.0, size * (0.65 / VIEWBOX_SIZE));
  const borderW = (borderPx / size) * VIEWBOX_SIZE;
  const rimAlpha = smallCrisp ? 0.16 : 0.12;
  const topHighlightAlpha = smallCrisp ? 0.22 : 0.18;
  const topFalloffY = BOX_RADIUS * 1.15;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < ss; sy += 1) {
        const py = y + (sy + 0.5) / ss;
        const uy = (py / size) * VIEWBOX_SIZE;

        for (let sx = 0; sx < ss; sx += 1) {
          const px = x + (sx + 0.5) / ss;
          const ux = (px / size) * VIEWBOX_SIZE;

          const d = sdRoundedBox(ux - BOX_HALF, uy - BOX_HALF, BOX_HALF, BOX_HALF, BOX_RADIUS);
          if (d > 0) {
            continue;
          }

          sumA += 1;
          const hit = hitTestPrism(ux, uy);
          if (hit === 1 || (hit === 2 && smallCrisp)) {
            sumR += 255;
            sumG += 255;
            sumB += 255;
          } else if (hit === 2) {
            // Lower-right split corner in cool silver `#d4d6dc`
            sumR += 212;
            sumG += 214;
            sumB += 220;
          } else {
            // Dark porcelain vertical gradient `#27292e` -> `#111214`
            const t = uy / VIEWBOX_SIZE;
            let r = 39 + (17 - 39) * t;
            let g = 41 + (18 - 41) * t;
            let b = 46 + (20 - 46) * t;

            if (d >= -borderW) {
              const topRatio = uy < topFalloffY ? 1 - uy / topFalloffY : 0;
              const topBoost = topHighlightAlpha * topRatio * topRatio;
              const edgeAlpha = 1 - (1 - rimAlpha) * (1 - topBoost);
              r = r * (1 - edgeAlpha) + 255 * edgeAlpha;
              g = g * (1 - edgeAlpha) + 255 * edgeAlpha;
              b = b * (1 - edgeAlpha) + 255 * edgeAlpha;
            }

            sumR += r;
            sumG += g;
            sumB += b;
          }
        }
      }

      const off = (y * size + x) * 4;
      if (sumA === 0) {
        rgba[off] = 0;
        rgba[off + 1] = 0;
        rgba[off + 2] = 0;
        rgba[off + 3] = 0;
      } else {
        rgba[off] = Math.round(sumR / sumA);
        rgba[off + 1] = Math.round(sumG / sumA);
        rgba[off + 2] = Math.round(sumB / sumA);
        rgba[off + 3] = Math.round((sumA / totalSamples) * 255);
      }
    }
  }

  return rgba;
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y += 1) {
    const dstRow = y * (1 + size * 4);
    raw[dstRow] = 0;
    rgba.copy(raw, dstRow + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Encode standard 32-bit BGRA Win32 DIB frame for Windows Shell, taskbar, and LoadIcon API
function encodeIcoBmpDib(size, rgba) {
  const xorSize = size * size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andSize = andRowStride * size;

  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight covers both XOR and AND masks
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

  const xorBuf = Buffer.alloc(xorSize);
  const andBuf = Buffer.alloc(andSize);

  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y; // BMP rows are stored bottom-up
    for (let x = 0; x < size; x += 1) {
      const srcOff = (srcY * size + x) * 4;
      const dstOff = (y * size + x) * 4;
      xorBuf[dstOff] = rgba[srcOff + 2]; // B
      xorBuf[dstOff + 1] = rgba[srcOff + 1]; // G
      xorBuf[dstOff + 2] = rgba[srcOff]; // R
      xorBuf[dstOff + 3] = rgba[srcOff + 3]; // A

      if (rgba[srcOff + 3] < 128) {
        andBuf[y * andRowStride + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([header, xorBuf, andBuf]);
}

function buildMultiSizeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirBuffers = [];
  let offset = 6 + entries.length * 16;

  for (const { size, data } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(data.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirBuffers.push(dir);
    offset += data.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...entries.map((e) => e.data)]);
}

function buildIcns(entries) {
  const chunks = entries.map(({ type, data }) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'ascii');
    header.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([header, data]);
  });
  const totalLength = 8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 4, 'ascii');
  fileHeader.writeUInt32BE(totalLength, 4);
  return Buffer.concat([fileHeader, ...chunks]);
}

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const rendered = icoSizes.map((size) => {
  const rgba = renderZevanRgba(size);
  // Use PNG frame for 256x256 and 32-bit BGRA DIB frames for 16..128
  const data = size >= 256 ? encodePng(size, rgba) : encodeIcoBmpDib(size, rgba);
  return { size, rgba, data };
});

const renderedBySize = new Map(rendered.map((entry) => [entry.size, entry]));
const png16 = encodePng(16, renderedBySize.get(16).rgba);
const png64 = encodePng(64, renderedBySize.get(64).rgba);
const png128 = encodePng(128, renderedBySize.get(128).rgba);
const png256 = renderedBySize.get(256).data;
const png512 = encodePng(512, renderZevanRgba(512, { smallCrisp: false }));
const tray32 = encodePng(32, renderedBySize.get(32).rgba);
const icns = buildIcns([
  { type: 'icp4', data: png16 },
  { type: 'icp5', data: tray32 },
  { type: 'icp6', data: png64 },
  { type: 'ic07', data: png128 },
  { type: 'ic08', data: png256 },
  { type: 'ic09', data: png512 },
]);

writeFileSync(join(iconsDir, '32x32.png'), tray32);
writeFileSync(join(iconsDir, '128x128.png'), png128);
writeFileSync(join(iconsDir, '128x128@2x.png'), png256);
writeFileSync(join(iconsDir, 'icon.icns'), icns);
writeFileSync(join(iconsDir, 'icon.png'), png512);
writeFileSync(join(iconsDir, 'icon.ico'), buildMultiSizeIco(rendered));
writeFileSync(join(iconsDir, 'tray.png'), tray32);

// Generate matching D1 refractive prism dark-porcelain favicon.svg
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="zevan-bg" x1="32" y1="0" x2="32" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#27292e" />
      <stop offset="1" stop-color="#111214" />
    </linearGradient>
    <linearGradient id="zevan-rim" x1="32" y1="0.6" x2="32" y2="63.4" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.28" />
      <stop offset="0.22" stop-color="#ffffff" stop-opacity="0.12" />
      <stop offset="1" stop-color="#ffffff" stop-opacity="0.12" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14.5" fill="url(#zevan-bg)" />
  <rect x="0.6" y="0.6" width="62.8" height="62.8" rx="13.9" stroke="url(#zevan-rim)" stroke-width="1.2" />
  <path d="${PATH_STEM}" fill="#ffffff" />
  <path d="${PATH_UPPER_WING}" fill="#ffffff" />
  <path d="${PATH_LOWER_CORNER}" fill="#d4d6dc" />
</svg>
`;
writeFileSync(join(publicDir, 'favicon.svg'), faviconSvg, 'utf8');

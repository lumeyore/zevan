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

// H1 45-degree refracted lightning vector paths in 64x64 viewBox coordinates
const PATH_TOP =
  'M 34.4 7.4 L 18.2 23.6 C 17.6 24.2 18.0 25.0 18.8 25.0 H 24.4 C 28.0 25.0 30.0 22.8 30.6 19.4 C 31.2 22.8 33.2 25.0 36.8 25.0 H 38.6 C 37.2 23.8 36.5 22.2 36.5 20.0 V 8.6 C 36.5 6.4 35.4 6.4 34.4 7.4 Z';
const PATH_MID_L =
  'M 16.8 25.0 L 7.6 34.2 C 6.6 35.2 7.2 36.8 8.6 36.8 H 25.0 L 34.6 27.2 H 19.8 C 18.2 27.2 17.2 26.2 16.8 25.0 Z';

const VIEWBOX_SIZE = 64;
const BOX_HALF = VIEWBOX_SIZE / 2;

const COLOR_TEAL = [0x19, 0xc5, 0xb1];
const COLOR_SLATE = [0x35, 0x40, 0x57];
const COLOR_WHITE = [0xff, 0xff, 0xff];

// Inset rounded white plate (x=3, y=3, w=58, h=58, rx=14) keeps corners clear of bitmap bounds
const PLATE_INSET = 3;
const PLATE_HALF = BOX_HALF - PLATE_INSET;
const PLATE_RADIUS = 14;
const LIGHTNING_SCALE = 0.78;

// Flatten an absolute SVG path (M, L, H, V, C, Z) into a high-density closed polygon
function flattenSvgPath(d, curveSteps = 32) {
  const tokens = d.match(/[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)/g) ?? [];
  const points = [];
  let idx = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let cmd = '';

  const nextNum = () => Number.parseFloat(tokens[idx++]);

  while (idx < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[idx])) {
      cmd = tokens[idx++];
    }
    switch (cmd) {
      case 'M': {
        cx = nextNum();
        cy = nextNum();
        sx = cx;
        sy = cy;
        points.push([cx, cy]);
        cmd = 'L';
        break;
      }
      case 'L': {
        cx = nextNum();
        cy = nextNum();
        points.push([cx, cy]);
        break;
      }
      case 'H': {
        cx = nextNum();
        points.push([cx, cy]);
        break;
      }
      case 'V': {
        cy = nextNum();
        points.push([cx, cy]);
        break;
      }
      case 'C': {
        const x1 = nextNum();
        const y1 = nextNum();
        const x2 = nextNum();
        const y2 = nextNum();
        const x3 = nextNum();
        const y3 = nextNum();
        const x0 = cx;
        const y0 = cy;
        for (let step = 1; step <= curveSteps; step += 1) {
          const t = step / curveSteps;
          const u = 1 - t;
          const px = u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3;
          const py = u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3;
          points.push([px, py]);
        }
        cx = x3;
        cy = y3;
        break;
      }
      case 'Z':
      case 'z': {
        cx = sx;
        cy = sy;
        break;
      }
      default:
        throw new Error(`Unsupported SVG path command: ${cmd}`);
    }
  }
  return points;
}

function rotatePolygon180(poly) {
  return poly.map(([x, y]) => [VIEWBOX_SIZE - x, VIEWBOX_SIZE - y]);
}

function buildPolygonData(poly) {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of poly) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { poly, minX, minY, maxX, maxY };
}

function pointInPolygon(x, y, polyData) {
  if (x < polyData.minX || x > polyData.maxX || y < polyData.minY || y > polyData.maxY) {
    return false;
  }
  const { poly } = polyData;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

const POLY_TOP_RAW = flattenSvgPath(PATH_TOP, 36);
const POLY_MID_L_RAW = flattenSvgPath(PATH_MID_L, 36);
const WING_POLYGONS = [
  buildPolygonData(POLY_TOP_RAW),
  buildPolygonData(rotatePolygon180(POLY_TOP_RAW)),
];
const MID_POLYGONS = [
  buildPolygonData(POLY_MID_L_RAW),
  buildPolygonData(rotatePolygon180(POLY_MID_L_RAW)),
];

// Hit-test H1 lightning mark in local unscaled coordinates: 0 none, 1 wing, 2 mid bar
function hitTestLightning(lx, ly) {
  for (const wing of WING_POLYGONS) {
    if (pointInPolygon(lx, ly, wing)) return 1;
  }
  for (const mid of MID_POLYGONS) {
    if (pointInPolygon(lx, ly, mid)) return 2;
  }
  return 0;
}

function sdRoundedBox(x, y, halfW, halfH, r) {
  const qx = Math.abs(x) - halfW + r;
  const qy = Math.abs(y) - halfH + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Render light app icon with inset #FFFFFF plate, zero outer stroke, #19C5B1 wings, #354057 mid bar
function renderAppIconRgba(size) {
  const ss = size <= 64 ? 8 : 4;
  const totalSamples = ss * ss;
  const rgba = Buffer.alloc(size * size * 4);
  const invScale = 1 / LIGHTNING_SCALE;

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

          const d = sdRoundedBox(
            ux - BOX_HALF,
            uy - BOX_HALF,
            PLATE_HALF,
            PLATE_HALF,
            PLATE_RADIUS,
          );
          if (d > 0) {
            continue;
          }

          sumA += 1;
          const lx = (ux - BOX_HALF) * invScale + BOX_HALF;
          const ly = (uy - BOX_HALF) * invScale + BOX_HALF;
          const hit = hitTestLightning(lx, ly);

          if (hit === 1) {
            sumR += COLOR_TEAL[0];
            sumG += COLOR_TEAL[1];
            sumB += COLOR_TEAL[2];
          } else if (hit === 2) {
            sumR += COLOR_SLATE[0];
            sumG += COLOR_SLATE[1];
            sumB += COLOR_SLATE[2];
          } else {
            sumR += COLOR_WHITE[0];
            sumG += COLOR_WHITE[1];
            sumB += COLOR_WHITE[2];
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

// Render frameless monochrome silhouette tray icon (scale 0.94, macOS template mask)
function renderTrayIconRgba(size) {
  const ss = 8;
  const totalSamples = ss * ss;
  const rgba = Buffer.alloc(size * size * 4);
  const invScale = 1 / 0.94;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < ss; sy += 1) {
        const py = y + (sy + 0.5) / ss;
        const uy = (py / size) * VIEWBOX_SIZE;
        const ly = (uy - BOX_HALF) * invScale + BOX_HALF;

        for (let sx = 0; sx < ss; sx += 1) {
          const px = x + (sx + 0.5) / ss;
          const ux = (px / size) * VIEWBOX_SIZE;
          const lx = (ux - BOX_HALF) * invScale + BOX_HALF;

          if (hitTestLightning(lx, ly) !== 0) {
            hits += 1;
          }
        }
      }

      const off = (y * size + x) * 4;
      if (hits === 0) {
        rgba[off] = 0;
        rgba[off + 1] = 0;
        rgba[off + 2] = 0;
        rgba[off + 3] = 0;
      } else {
        rgba[off] = COLOR_WHITE[0];
        rgba[off + 1] = COLOR_WHITE[1];
        rgba[off + 2] = COLOR_WHITE[2];
        rgba[off + 3] = Math.round((hits / totalSamples) * 255);
      }
    }
  }

  return rgba;
}

// Render frameless transparent-background colored H1 tray icon for Windows (#19C5B1 wings + polarity mid bar)
function renderColorTrayIconRgba(size, midColor) {
  const ss = 8;
  const totalSamples = ss * ss;
  const rgba = Buffer.alloc(size * size * 4);
  const invScale = 1 / 0.94;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < ss; sy += 1) {
        const py = y + (sy + 0.5) / ss;
        const uy = (py / size) * VIEWBOX_SIZE;
        const ly = (uy - BOX_HALF) * invScale + BOX_HALF;

        for (let sx = 0; sx < ss; sx += 1) {
          const px = x + (sx + 0.5) / ss;
          const ux = (px / size) * VIEWBOX_SIZE;
          const lx = (ux - BOX_HALF) * invScale + BOX_HALF;

          const hit = hitTestLightning(lx, ly);
          if (hit === 1) {
            sumR += COLOR_TEAL[0];
            sumG += COLOR_TEAL[1];
            sumB += COLOR_TEAL[2];
            sumA += 1;
          } else if (hit === 2) {
            sumR += midColor[0];
            sumG += midColor[1];
            sumB += midColor[2];
            sumA += 1;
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

// Encode all 7 ICO sizes as 32-bit RGBA PNG frames so Windows composites straight alpha without 1-bit masks
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const rendered = icoSizes.map((size) => {
  const rgba = renderAppIconRgba(size);
  const data = encodePng(size, rgba);
  return { size, rgba, data };
});

const renderedBySize = new Map(rendered.map((entry) => [entry.size, entry]));
const png16 = renderedBySize.get(16).data;
const png32 = renderedBySize.get(32).data;
const png64 = renderedBySize.get(64).data;
const png128 = renderedBySize.get(128).data;
const png256 = renderedBySize.get(256).data;
const png512 = encodePng(512, renderAppIconRgba(512));
const tray32 = encodePng(32, renderTrayIconRgba(32));
const trayWinLight32 = encodePng(32, renderColorTrayIconRgba(32, COLOR_SLATE));
const trayWinDark32 = encodePng(32, renderColorTrayIconRgba(32, COLOR_WHITE));

const icns = buildIcns([
  { type: 'icp4', data: png16 },
  { type: 'icp5', data: png32 },
  { type: 'icp6', data: png64 },
  { type: 'ic07', data: png128 },
  { type: 'ic08', data: png256 },
  { type: 'ic09', data: png512 },
]);

writeFileSync(join(iconsDir, '32x32.png'), png32);
writeFileSync(join(iconsDir, '128x128.png'), png128);
writeFileSync(join(iconsDir, '128x128@2x.png'), png256);
writeFileSync(join(iconsDir, 'icon.icns'), icns);
writeFileSync(join(iconsDir, 'icon.png'), png512);
writeFileSync(join(iconsDir, 'icon.ico'), buildMultiSizeIco(rendered));
writeFileSync(join(iconsDir, 'tray.png'), tray32);
writeFileSync(join(iconsDir, 'tray-win-light.png'), trayWinLight32);
writeFileSync(join(iconsDir, 'tray-win-dark.png'), trayWinDark32);

// Generate light/dark adaptive H1 refracted lightning favicon.svg with matching inset plate
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <style>
    .zv-bg { fill: #FFFFFF; }
    .zv-mid { fill: #354057; }
    .zv-wing { fill: #19C5B1; }
    @media (prefers-color-scheme: dark) {
      .zv-bg { fill: #354057; }
      .zv-mid { fill: #FFFFFF; }
    }
  </style>
  <rect class="zv-bg" x="3" y="3" width="58" height="58" rx="14" />
  <g transform="translate(32 32) scale(0.78) translate(-32 -32)">
    <path class="zv-wing" d="${PATH_TOP}" />
    <path class="zv-mid" d="${PATH_MID_L}" />
    <g transform="rotate(180 32 32)">
      <path class="zv-mid" d="${PATH_MID_L}" />
      <path class="zv-wing" d="${PATH_TOP}" />
    </g>
  </g>
</svg>
`;
writeFileSync(join(publicDir, 'favicon.svg'), faviconSvg, 'utf8');

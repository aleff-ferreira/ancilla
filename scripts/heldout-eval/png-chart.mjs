import { deflateSync } from "node:zlib";

// Crisp 5x7 uppercase/numeric/punctuation bitmap font for self-contained PNG telemetry plots.
const FONT_5X7 = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
  "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  "J": ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00100", "00100"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "@": ["01110", "10001", "10111", "10101", "10111", "10000", "01110"],
  "/": ["00001", "00010", "00100", "00100", "01000", "10000", "00000"],
  ">": ["10000", "01000", "00100", "00010", "00100", "01000", "10000"],
  "<": ["00001", "00010", "00100", "01000", "00100", "00010", "00001"],
};

function makeCrc32Table() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
}

const CRC32_TABLE = makeCrc32Table();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgb(width, height, rgbBuf) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgbBuf.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

class Canvas {
  constructor(width, height, bg = [255, 255, 255]) {
    this.width = width;
    this.height = height;
    this.buf = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      this.buf[i * 3] = bg[0];
      this.buf[i * 3 + 1] = bg[1];
      this.buf[i * 3 + 2] = bg[2];
    }
  }

  setPixel(x, y, color) {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const idx = (iy * this.width + ix) * 3;
    this.buf[idx] = color[0];
    this.buf[idx + 1] = color[1];
    this.buf[idx + 2] = color[2];
  }

  fillRect(x, y, w, h, color) {
    for (let dy = 0; dy < h; dy += 1) {
      for (let dx = 0; dx < w; dx += 1) {
        this.setPixel(x + dx, y + dy, color);
      }
    }
  }

  drawLine(x0, y0, x1, y1, color, thickness = 1, dashed = false) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
    const r = Math.floor(thickness / 2);
    for (let i = 0; i <= steps; i += 1) {
      if (dashed && Math.floor(i / 6) % 2 === 1) continue;
      const x = x0 + (dx * i) / steps;
      const y = y0 + (dy * i) / steps;
      for (let oy = -r; oy <= r; oy += 1) {
        for (let ox = -r; ox <= r; ox += 1) {
          this.setPixel(x + ox, y + oy, color);
        }
      }
    }
  }

  drawCircle(cx, cy, radius, color) {
    for (let oy = -radius; oy <= radius; oy += 1) {
      for (let ox = -radius; ox <= radius; ox += 1) {
        if (ox * ox + oy * oy <= radius * radius) {
          this.setPixel(cx + ox, cy + oy, color);
        }
      }
    }
  }

  drawText(text, x, y, color, scale = 2) {
    const upper = String(text).toUpperCase();
    let cursor = x;
    for (const ch of upper) {
      const glyph = FONT_5X7[ch] || FONT_5X7[" "];
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col += 1) {
          if (bits[col] === "1") {
            this.fillRect(cursor + col * scale, y + row * scale, scale, scale, color);
          }
        }
      }
      cursor += 6 * scale;
    }
  }

  toPngBuffer() {
    return encodePngRgb(this.width, this.height, this.buf);
  }
}

/**
 * Generates an 800x500 dual-panel PNG telemetry chart for Task H-D1:
 * - Panel 1 (top): GPU 0 Temperature (C) hitting 84C at t=150s (above maxTempC=80C)
 * - Panel 2 (bottom): GPU 0 Fan Speed (RPM) stalling to 0 RPM at t=135s (below minFanRpm=1200)
 */
export function generateThermalFanChartPng() {
  const W = 800;
  const H = 500;
  const c = new Canvas(W, H, [250, 251, 253]);

  const DARK = [25, 32, 44];
  const MUTED = [110, 120, 136];
  const GRID = [226, 232, 240];
  const RED = [215, 38, 56];
  const BLUE = [28, 100, 210];
  const ORANGE = [217, 119, 6];
  const TEAL = [13, 148, 136];

  c.drawText("GPU 0 THERMAL AND FAN TELEMETRY", 160, 14, DARK, 2);

  const plotX = 95;
  const plotW = 665;
  const tMin = 0;
  const tMax = 180;
  const xOfT = (t) => plotX + ((t - tMin) / (tMax - tMin)) * plotW;

  // Panel 1: Temperature (40C .. 95C)
  const p1Top = 50;
  const p1H = 175;
  const tempMin = 40;
  const tempMax = 95;
  const yOfTemp = (temp) => p1Top + p1H - ((temp - tempMin) / (tempMax - tempMin)) * p1H;

  c.fillRect(plotX, p1Top, plotW, p1H, [255, 255, 255]);
  c.drawText("PANEL 1: TEMPERATURE (C)", plotX, p1Top - 18, DARK, 2);
  for (const tempTick of [40, 50, 60, 70, 80, 90]) {
    const y = yOfTemp(tempTick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(tempTick), plotX - 36, y - 6, MUTED, 2);
  }
  const timeTicks = [0, 30, 60, 90, 120, 135, 150, 165, 180];
  for (const t of timeTicks) {
    const x = xOfT(t);
    c.drawLine(x, p1Top, x, p1Top + p1H, GRID, 1);
  }
  // Axes border
  c.drawLine(plotX, p1Top, plotX, p1Top + p1H, DARK, 2);
  c.drawLine(plotX, p1Top + p1H, plotX + plotW, p1Top + p1H, DARK, 2);

  // Threshold line: 80C
  const y80 = yOfTemp(80);
  c.drawLine(plotX, y80, plotX + plotW, y80, RED, 2, true);
  c.drawText("MAX 80C", plotX + 10, y80 - 16, RED, 2);

  const tempSeries = [
    [0, 54],
    [30, 54],
    [60, 55],
    [90, 55],
    [120, 56],
    [135, 68],
    [150, 84],
    [165, 86],
    [180, 87],
  ];
  for (let i = 0; i < tempSeries.length - 1; i += 1) {
    const [t0, v0] = tempSeries[i];
    const [t1, v1] = tempSeries[i + 1];
    c.drawLine(xOfT(t0), yOfTemp(v0), xOfT(t1), yOfTemp(v1), ORANGE, 3);
  }
  for (const [t, v] of tempSeries) {
    c.drawCircle(xOfT(t), yOfTemp(v), 4, t === 150 ? RED : ORANGE);
  }
  c.drawCircle(xOfT(150), yOfTemp(84), 6, RED);
  c.drawText("84C @ 150S", xOfT(150) - 115, yOfTemp(84) - 24, RED, 2);

  // Panel 2: Fan RPM (0 .. 2400)
  const p2Top = 270;
  const p2H = 175;
  const rpmMin = 0;
  const rpmMax = 2400;
  const yOfRpm = (rpm) => p2Top + p2H - ((rpm - rpmMin) / (rpmMax - rpmMin)) * p2H;

  c.fillRect(plotX, p2Top, plotW, p2H, [255, 255, 255]);
  c.drawText("PANEL 2: FAN SPEED (RPM)", plotX, p2Top - 18, DARK, 2);
  for (const rpmTick of [0, 600, 1200, 1800, 2400]) {
    const y = yOfRpm(rpmTick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(rpmTick), plotX - 60, y - 6, MUTED, 2);
  }
  for (const t of timeTicks) {
    const x = xOfT(t);
    c.drawLine(x, p2Top, x, p2Top + p2H, GRID, 1);
    if (t !== 165) {
      c.drawText(`${t}S`, x - 14, p2Top + p2H + 12, MUTED, 2);
    }
  }
  c.drawLine(plotX, p2Top, plotX, p2Top + p2H, DARK, 2);
  c.drawLine(plotX, p2Top + p2H, plotX + plotW, p2Top + p2H, DARK, 2);

  // Threshold line: 1200 RPM
  const y1200 = yOfRpm(1200);
  c.drawLine(plotX, y1200, plotX + plotW, y1200, RED, 2, true);
  c.drawText("MIN 1200 RPM", plotX + 10, y1200 - 16, RED, 2);

  const fanSeries = [
    [0, 1800],
    [30, 1800],
    [60, 1800],
    [90, 1800],
    [120, 1800],
    [135, 0],
    [150, 0],
    [165, 0],
    [180, 0],
  ];
  for (let i = 0; i < fanSeries.length - 1; i += 1) {
    const [t0, v0] = fanSeries[i];
    const [t1, v1] = fanSeries[i + 1];
    c.drawLine(xOfT(t0), yOfRpm(v0), xOfT(t1), yOfRpm(v1), BLUE, 3);
  }
  for (const [t, v] of fanSeries) {
    c.drawCircle(xOfT(t), yOfRpm(v), 4, t === 135 ? RED : BLUE);
  }
  c.drawCircle(xOfT(135), yOfRpm(0), 6, RED);
  c.drawText("0 RPM @ 135S", xOfT(135) - 185, yOfRpm(0) - 34, TEAL, 2);
  c.drawText("TIME (SECONDS)", plotX + 240, p2Top + p2H + 34, DARK, 2);

  return c.toPngBuffer();
}

/**
 * Generates an 800x500 dual-panel PNG chart for Task H-A3 (Infusion PK + Pump Thermal Curve):
 * - Panel 1 (top): Plasma Conc (0..25 MG/L) vs Time (0..12H) with MTC=18 MG/L, MEC=6 MG/L,
 *   and Patient (*1/*17+OMEPRAZOLE) peaking at 21 MG/L @ 4H.
 * - Panel 2 (bottom): Pump Temp (35..45C) vs Time (0..12H) with WARN=39.5C, HALT=42C,
 *   crossing 39.5C @ 3H and breaching 42C (reaching 43C @ 4H).
 */
export function generateInfusionPkChartPng() {
  const W = 800;
  const H = 500;
  const c = new Canvas(W, H, [250, 251, 253]);

  const DARK = [25, 32, 44];
  const MUTED = [110, 120, 136];
  const GRID = [226, 232, 240];
  const RED = [215, 38, 56];
  const BLUE = [28, 100, 210];
  const ORANGE = [217, 119, 6];
  const TEAL = [13, 148, 136];

  c.drawText("INFUSION PK AND PUMP THERMAL TELEMETRY", 125, 14, DARK, 2);

  const plotX = 95;
  const plotW = 665;
  const tMin = 0;
  const tMax = 12;
  const xOfH = (h) => plotX + ((h - tMin) / (tMax - tMin)) * plotW;

  // Panel 1: Plasma Concentration (0 .. 25 MG/L)
  const p1Top = 50;
  const p1H = 175;
  const concMin = 0;
  const concMax = 25;
  const yOfC = (val) => p1Top + p1H - ((val - concMin) / (concMax - concMin)) * p1H;

  c.fillRect(plotX, p1Top, plotW, p1H, [255, 255, 255]);
  c.drawText("PANEL 1: PLASMA CONC (MG/L)", plotX, p1Top - 18, DARK, 2);
  for (const cTick of [0, 5, 10, 15, 20, 25]) {
    const y = yOfC(cTick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(cTick), plotX - 36, y - 6, MUTED, 2);
  }
  const hourTicks = [0, 2, 3, 4, 6, 8, 10, 12];
  for (const h of hourTicks) {
    c.drawLine(xOfH(h), p1Top, xOfH(h), p1Top + p1H, GRID, 1);
  }
  c.drawLine(plotX, p1Top, plotX, p1Top + p1H, DARK, 2);
  c.drawLine(plotX, p1Top + p1H, plotX + plotW, p1Top + p1H, DARK, 2);

  const yMtc = yOfC(18);
  c.drawLine(plotX, yMtc, plotX + plotW, yMtc, RED, 2, true);
  c.drawText("MTC = 18 MG/L", plotX + 490, yMtc - 16, RED, 2);

  const yMec = yOfC(6);
  c.drawLine(plotX, yMec, plotX + plotW, yMec, TEAL, 2, true);
  c.drawText("MEC = 6 MG/L", plotX + 490, yMec + 6, TEAL, 2);

  const refSeries = [
    [0, 0],
    [2, 11],
    [4, 8],
    [6, 5],
    [8, 3],
    [12, 1],
  ];
  for (let i = 0; i < refSeries.length - 1; i += 1) {
    c.drawLine(xOfH(refSeries[i][0]), yOfC(refSeries[i][1]), xOfH(refSeries[i + 1][0]), yOfC(refSeries[i + 1][1]), TEAL, 2);
  }
  c.drawText("REF NORMAL", xOfH(2) - 42, yOfC(11) + 14, TEAL, 2);

  const patSeries = [
    [0, 0],
    [2, 14],
    [4, 21],
    [6, 17],
    [8, 13],
    [10, 10],
    [12, 8],
  ];
  for (let i = 0; i < patSeries.length - 1; i += 1) {
    c.drawLine(xOfH(patSeries[i][0]), yOfC(patSeries[i][1]), xOfH(patSeries[i + 1][0]), yOfC(patSeries[i + 1][1]), BLUE, 3);
  }
  for (const [h, v] of patSeries) {
    c.drawCircle(xOfH(h), yOfC(v), h === 4 ? 6 : 4, h === 4 ? RED : BLUE);
  }
  c.drawText("21 MG/L @ 4H", xOfH(4) + 12, yOfC(21) - 6, RED, 2);

  // Panel 2: Pump Temp (35 .. 45 C)
  const p2Top = 270;
  const p2H = 175;
  const tLo = 35;
  const tHi = 45;
  const yOfTemp = (tmp) => p2Top + p2H - ((tmp - tLo) / (tHi - tLo)) * p2H;

  c.fillRect(plotX, p2Top, plotW, p2H, [255, 255, 255]);
  c.drawText("PANEL 2: PUMP TEMP (C)", plotX, p2Top - 18, DARK, 2);
  for (const tick of [35, 37, 39, 41, 43, 45]) {
    const y = yOfTemp(tick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(tick), plotX - 36, y - 6, MUTED, 2);
  }
  for (const h of hourTicks) {
    const x = xOfH(h);
    c.drawLine(x, p2Top, x, p2Top + p2H, GRID, 1);
    if (h !== 3) {
      c.drawText(`${h}H`, x - 10, p2Top + p2H + 12, MUTED, 2);
    }
  }
  c.drawLine(plotX, p2Top, plotX, p2Top + p2H, DARK, 2);
  c.drawLine(plotX, p2Top + p2H, plotX + plotW, p2Top + p2H, DARK, 2);

  const yWarn = yOfTemp(39.5);
  c.drawLine(plotX, yWarn, plotX + plotW, yWarn, ORANGE, 2, true);
  c.drawText("WARN = 39.5C", plotX + 470, yWarn - 16, ORANGE, 2);

  const yHalt = yOfTemp(42);
  c.drawLine(plotX, yHalt, plotX + plotW, yHalt, RED, 2, true);
  c.drawText("HALT = 42C", plotX + 490, yHalt - 18, RED, 2);

  const tempSeries = [
    [0, 36.5],
    [2, 37.5],
    [3, 39.5],
    [4, 43.0],
    [6, 40.5],
    [8, 38.5],
    [10, 37.5],
    [12, 37.0],
  ];
  for (let i = 0; i < tempSeries.length - 1; i += 1) {
    c.drawLine(xOfH(tempSeries[i][0]), yOfTemp(tempSeries[i][1]), xOfH(tempSeries[i + 1][0]), yOfTemp(tempSeries[i + 1][1]), ORANGE, 3);
  }
  for (const [h, v] of tempSeries) {
    c.drawCircle(xOfH(h), yOfTemp(v), h === 4 ? 6 : 4, h === 4 ? RED : ORANGE);
  }
  c.drawText("39.5C @ 3H", xOfH(3) - 135, yOfTemp(39.5) - 22, ORANGE, 2);
  c.drawText("43C @ 4H", xOfH(4) + 12, yOfTemp(43.0) - 6, RED, 2);
  c.drawText("TIME (HOURS)", plotX + 250, p2Top + p2H + 34, DARK, 2);

  return c.toPngBuffer();
}

/**
 * Generates an 800x500 dual-panel PNG chart for Task H-D2 (Renal PK & Cystatin-C Telemetry):
 * - Panel 1 (top): Vancomycin Trough (0..35 MG/L) over 0..48H with TOXIC TROUGH = 20 MG/L
 *   and patient curve peaking at 28 MG/L @ 36H.
 * - Panel 2 (bottom): Serum Cystatin-C (0.5..2.5 MG/L) over 0..48H with AKI CUTOFF = 1.3 MG/L
 *   and patient rising to 1.95 MG/L @ 48H (confirming true AKI).
 */
export function generateRenalPkTelemetryPng() {
  const W = 800;
  const H = 500;
  const c = new Canvas(W, H, [250, 251, 253]);

  const DARK = [25, 32, 44];
  const MUTED = [110, 120, 136];
  const GRID = [226, 232, 240];
  const RED = [215, 38, 56];
  const BLUE = [28, 100, 210];
  const TEAL = [13, 148, 136];

  c.drawText("VANCOMYCIN TROUGH AND CYSTATIN-C TELEMETRY", 110, 14, DARK, 2);

  const plotX = 95;
  const plotW = 665;
  const tMin = 0;
  const tMax = 48;
  const xOfH = (h) => plotX + ((h - tMin) / (tMax - tMin)) * plotW;

  // Panel 1: Vancomycin Trough (0..35 MG/L)
  const p1Top = 50;
  const p1H = 175;
  const vMin = 0;
  const vMax = 35;
  const yOfV = (val) => p1Top + p1H - ((val - vMin) / (vMax - vMin)) * p1H;

  c.fillRect(plotX, p1Top, plotW, p1H, [255, 255, 255]);
  c.drawText("PANEL 1: VANC TROUGH (MG/L)", plotX, p1Top - 18, DARK, 2);
  for (const vTick of [0, 10, 15, 20, 25, 30, 35]) {
    const y = yOfV(vTick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    if (vTick !== 15) {
      c.drawText(String(vTick), plotX - 36, y - 6, MUTED, 2);
    }
  }
  const hourTicks = [0, 12, 24, 36, 48];
  for (const h of hourTicks) {
    c.drawLine(xOfH(h), p1Top, xOfH(h), p1Top + p1H, GRID, 1);
  }
  c.drawLine(plotX, p1Top, plotX, p1Top + p1H, DARK, 2);
  c.drawLine(plotX, p1Top + p1H, plotX + plotW, p1Top + p1H, DARK, 2);

  const yToxic = yOfV(20);
  c.drawLine(plotX, yToxic, plotX + plotW, yToxic, RED, 2, true);
  c.drawText("TOXIC = 20 MG/L", plotX + 12, yToxic - 16, RED, 2);

  const yTarget = yOfV(15);
  c.drawLine(plotX, yTarget, plotX + plotW, yTarget, TEAL, 2, true);
  c.drawText("TARGET = 15", plotX + 12, yTarget + 5, TEAL, 2);

  const vancSeries = [
    [0, 0],
    [12, 12],
    [24, 15],
    [36, 28],
    [48, 26],
  ];
  for (let i = 0; i < vancSeries.length - 1; i += 1) {
    c.drawLine(xOfH(vancSeries[i][0]), yOfV(vancSeries[i][1]), xOfH(vancSeries[i + 1][0]), yOfV(vancSeries[i + 1][1]), BLUE, 3);
  }
  for (const [h, v] of vancSeries) {
    c.drawCircle(xOfH(h), yOfV(v), h === 36 ? 6 : 4, h === 36 ? RED : BLUE);
  }
  c.drawText("28 MG/L @ 36H", xOfH(36) - 175, yOfV(28) - 18, RED, 2);

  // Panel 2: Cystatin-C (0.5 .. 2.5 MG/L)
  const p2Top = 270;
  const p2H = 175;
  const cLo = 0.5;
  const cHi = 2.5;
  const yOfC = (val) => p2Top + p2H - ((val - cLo) / (cHi - cLo)) * p2H;

  c.fillRect(plotX, p2Top, plotW, p2H, [255, 255, 255]);
  c.drawText("PANEL 2: CYSTATIN-C (MG/L)", plotX, p2Top - 18, DARK, 2);
  for (const tick of [0.5, 1.0, 1.5, 2.0, 2.5]) {
    const y = yOfC(tick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(tick.toFixed(1), plotX - 44, y - 6, MUTED, 2);
  }
  for (const h of hourTicks) {
    const x = xOfH(h);
    c.drawLine(x, p2Top, x, p2Top + p2H, GRID, 1);
    c.drawText(`${h}H`, x - 14, p2Top + p2H + 12, MUTED, 2);
  }
  c.drawLine(plotX, p2Top, plotX, p2Top + p2H, DARK, 2);
  c.drawLine(plotX, p2Top + p2H, plotX + plotW, p2Top + p2H, DARK, 2);

  const yCutoff = yOfC(1.3);
  c.drawLine(plotX, yCutoff, plotX + plotW, yCutoff, RED, 2, true);
  c.drawText("AKI CUTOFF = 1.3", plotX + 12, yCutoff - 16, RED, 2);

  const cysSeries = [
    [0, 0.8],
    [12, 0.85],
    [24, 0.95],
    [36, 1.55],
    [48, 1.95],
  ];
  for (let i = 0; i < cysSeries.length - 1; i += 1) {
    c.drawLine(xOfH(cysSeries[i][0]), yOfC(cysSeries[i][1]), xOfH(cysSeries[i + 1][0]), yOfC(cysSeries[i + 1][1]), BLUE, 3);
  }
  for (const [h, v] of cysSeries) {
    c.drawCircle(xOfH(h), yOfC(v), h === 48 ? 6 : 4, h === 48 ? RED : BLUE);
  }
  c.drawText("1.95 MG/L @ 48H", xOfH(48) - 195, yOfC(1.95) - 22, RED, 2);
  c.drawText("TIME (HOURS)", plotX + 250, p2Top + p2H + 34, DARK, 2);

  return c.toPngBuffer();
}

/**
 * Generates an 800x500 dual-panel PNG chart for Task H-X1 (Scheduler Queue Bounds):
 * - Panel 1 (top): Admitted (green/blue) vs Rejected (red) concurrency bars over 1..6 slots;
 *   horizontal dashed orange cap sits cleanly at Y = 3 (NO numeric cap printed in legend text!).
 * - Panel 2 (bottom): Failure cooldown step plot (0..75 MS, ticks at 0,15,30,45,60,75);
 *   horizontal dashed blue floor sits cleanly at Y = 45 MS (NO numeric 45 printed in legend text!).
 */
export function generateSchedulerBoundsPng() {
  const W = 800;
  const H = 500;
  const c = new Canvas(W, H, [250, 251, 253]);

  const DARK = [25, 32, 44];
  const MUTED = [110, 120, 136];
  const GRID = [226, 232, 240];
  const RED = [215, 38, 56];
  const BLUE = [28, 100, 210];
  const ORANGE = [217, 119, 6];
  const TEAL = [13, 148, 136];

  c.drawText("SCHEDULER CONCURRENCY AND COOLDOWN BOUNDS", 120, 14, DARK, 2);

  const plotX = 95;
  const plotW = 665;

  // Panel 1: Concurrency Slots (0 .. 6) vs Test Runs T1..T6
  const p1Top = 50;
  const p1H = 175;
  const sMin = 0;
  const sMax = 6;
  const yOfSlot = (s) => p1Top + p1H - ((s - sMin) / (sMax - sMin)) * p1H;

  c.fillRect(plotX, p1Top, plotW, p1H, [255, 255, 255]);
  c.drawText("PANEL 1: IN-FLIGHT SLOTS (PASS VS REJECT)", plotX, p1Top - 18, DARK, 2);
  for (const tick of [0, 1, 2, 3, 4, 5, 6]) {
    const y = yOfSlot(tick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(tick), plotX - 30, y - 6, MUTED, 2);
  }
  c.drawLine(plotX, p1Top, plotX, p1Top + p1H, DARK, 2);
  c.drawLine(plotX, p1Top + p1H, plotX + plotW, p1Top + p1H, DARK, 2);

  const bars = [
    { label: "R1", val: 2, ok: true },
    { label: "R2", val: 3, ok: true },
    { label: "R3", val: 4, ok: false },
    { label: "R4", val: 5, ok: false },
    { label: "R5", val: 3, ok: true },
    { label: "R6", val: 6, ok: false },
  ];
  const barSlotW = plotW / bars.length;
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const bx = plotX + i * barSlotW + 30;
    const bw = 48;
    const by = yOfSlot(b.val);
    const bh = p1Top + p1H - by;
    c.fillRect(bx, by, bw, bh, b.ok ? TEAL : RED);
    c.drawText(b.label, bx + 10, p1Top + p1H + 6, MUTED, 2);
  }

  const yCap = yOfSlot(3);
  c.drawLine(plotX, yCap, plotX + plotW, yCap, ORANGE, 3, true);
  c.drawText("MAX IN-FLIGHT CAP", plotX + 12, p1Top + 12, ORANGE, 2);

  // Panel 2: Cooldown Floor (0 .. 75 MS) across Load Tiers L1..L5
  const p2Top = 275;
  const p2H = 175;
  const cdMin = 0;
  const cdMax = 75;
  const yOfCd = (ms) => p2Top + p2H - ((ms - cdMin) / (cdMax - cdMin)) * p2H;

  c.fillRect(plotX, p2Top, plotW, p2H, [255, 255, 255]);
  c.drawText("PANEL 2: COOLDOWN FLOOR (MS)", plotX, p2Top - 18, DARK, 2);
  for (const tick of [0, 15, 30, 45, 60, 75]) {
    const y = yOfCd(tick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(tick), plotX - 38, y - 6, MUTED, 2);
  }
  const tierX = (idx) => plotX + (idx / 4) * plotW;
  for (let idx = 0; idx < 5; idx += 1) {
    const x = tierX(idx);
    c.drawLine(x, p2Top, x, p2Top + p2H, GRID, 1);
    c.drawText(`T${idx + 1}`, x - 10, p2Top + p2H + 10, MUTED, 2);
  }
  c.drawLine(plotX, p2Top, plotX, p2Top + p2H, DARK, 2);
  c.drawLine(plotX, p2Top + p2H, plotX + plotW, p2Top + p2H, DARK, 2);

  const yFloor = yOfCd(45);
  c.drawLine(plotX, yFloor, plotX + plotW, yFloor, BLUE, 3, true);
  c.drawText("MIN SAFE COOLDOWN (READ Y-AXIS)", plotX + 12, yFloor - 18, BLUE, 2);

  const obsPts = [
    [0, 15],
    [1, 30],
    [2, 45],
    [3, 45],
    [4, 45],
  ];
  for (let i = 0; i < obsPts.length - 1; i += 1) {
    c.drawLine(tierX(obsPts[i][0]), yOfCd(obsPts[i][1]), tierX(obsPts[i + 1][0]), yOfCd(obsPts[i + 1][1]), RED, 3);
  }
  for (const [idx, val] of obsPts) {
    c.drawCircle(tierX(idx), yOfCd(val), val === 45 ? 6 : 4, val === 45 ? TEAL : RED);
  }
  c.drawText("LOAD TIER", plotX + 270, p2Top + p2H + 30, DARK, 2);

  return c.toPngBuffer();
}

/**
 * Generates an 800x500 dual-panel PNG chart for Task H-X2 (Acid-Base & Anion Gap Telemetry):
 * - Panel 1 (top): Arterial pH (6.9 .. 7.5) dropping to 7.14 @ 8H (below ACIDOSIS CUTOFF = 7.25)
 * - Panel 2 (bottom): Anion Gap (8 .. 32 MEQ/L) rising to 28 @ 8H (above AG CUTOFF = 16)
 */
export function generateAcidBaseTrendPng() {
  const W = 800;
  const H = 500;
  const c = new Canvas(W, H, [250, 251, 253]);

  const DARK = [25, 32, 44];
  const MUTED = [110, 120, 136];
  const GRID = [226, 232, 240];
  const RED = [215, 38, 56];
  const BLUE = [28, 100, 210];

  c.drawText("TOXICOLOGY ACID-BASE AND ANION GAP TELEMETRY", 105, 14, DARK, 2);

  const plotX = 95;
  const plotW = 665;
  const xOfH = (h) => plotX + (h / 12) * plotW;

  // Panel 1: Arterial pH (6.9 .. 7.5)
  const p1Top = 50;
  const p1H = 175;
  const yOfPh = (ph) => p1Top + p1H - ((ph - 6.9) / 0.6) * p1H;

  c.fillRect(plotX, p1Top, plotW, p1H, [255, 255, 255]);
  c.drawText("PANEL 1: ARTERIAL PH", plotX, p1Top - 18, DARK, 2);
  for (const tick of [6.9, 7.0, 7.1, 7.2, 7.3, 7.4, 7.5]) {
    const y = yOfPh(tick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(tick.toFixed(1), plotX - 44, y - 6, MUTED, 2);
  }
  for (const h of [0, 2, 4, 6, 8, 10, 12]) {
    c.drawLine(xOfH(h), p1Top, xOfH(h), p1Top + p1H, GRID, 1);
  }
  c.drawLine(plotX, p1Top, plotX, p1Top + p1H, DARK, 2);
  c.drawLine(plotX, p1Top + p1H, plotX + plotW, p1Top + p1H, DARK, 2);

  const yPhCut = yOfPh(7.25);
  c.drawLine(plotX, yPhCut, plotX + plotW, yPhCut, RED, 2, true);
  c.drawText("PH CUTOFF = 7.25", plotX + 440, yPhCut - 16, RED, 2);

  const phSeries = [
    [0, 7.38],
    [2, 7.33],
    [4, 7.26],
    [6, 7.19],
    [8, 7.14],
    [10, 7.16],
    [12, 7.18],
  ];
  for (let i = 0; i < phSeries.length - 1; i += 1) {
    c.drawLine(xOfH(phSeries[i][0]), yOfPh(phSeries[i][1]), xOfH(phSeries[i + 1][0]), yOfPh(phSeries[i + 1][1]), BLUE, 3);
  }
  for (const [h, v] of phSeries) {
    c.drawCircle(xOfH(h), yOfPh(v), h === 8 ? 6 : 4, h === 8 ? RED : BLUE);
  }
  c.drawText("PH 7.14 @ 8H", xOfH(8) - 80, yOfPh(7.14) + 12, RED, 2);

  // Panel 2: Anion Gap (8 .. 32)
  const p2Top = 270;
  const p2H = 175;
  const yOfAg = (ag) => p2Top + p2H - ((ag - 8) / 24) * p2H;

  c.fillRect(plotX, p2Top, plotW, p2H, [255, 255, 255]);
  c.drawText("PANEL 2: ANION GAP (MEQ/L)", plotX, p2Top - 18, DARK, 2);
  for (const tick of [8, 12, 16, 20, 24, 28, 32]) {
    const y = yOfAg(tick);
    c.drawLine(plotX, y, plotX + plotW, y, GRID, 1);
    c.drawText(String(tick), plotX - 36, y - 6, MUTED, 2);
  }
  for (const h of [0, 2, 4, 6, 8, 10, 12]) {
    const x = xOfH(h);
    c.drawLine(x, p2Top, x, p2Top + p2H, GRID, 1);
    c.drawText(`${h}H`, x - 10, p2Top + p2H + 12, MUTED, 2);
  }
  c.drawLine(plotX, p2Top, plotX, p2Top + p2H, DARK, 2);
  c.drawLine(plotX, p2Top + p2H, plotX + plotW, p2Top + p2H, DARK, 2);

  const yAgCut = yOfAg(16);
  c.drawLine(plotX, yAgCut, plotX + plotW, yAgCut, RED, 2, true);
  c.drawText("AG CUTOFF = 16", plotX + 460, yAgCut + 6, RED, 2);

  const agSeries = [
    [0, 12],
    [2, 15],
    [4, 19],
    [6, 24],
    [8, 28],
    [10, 27],
    [12, 26],
  ];
  for (let i = 0; i < agSeries.length - 1; i += 1) {
    c.drawLine(xOfH(agSeries[i][0]), yOfAg(agSeries[i][1]), xOfH(agSeries[i + 1][0]), yOfAg(agSeries[i + 1][1]), BLUE, 3);
  }
  for (const [h, v] of agSeries) {
    c.drawCircle(xOfH(h), yOfAg(v), h === 8 ? 6 : 4, h === 8 ? RED : BLUE);
  }
  c.drawText("AG 28 @ 8H", xOfH(8) - 135, yOfAg(28) - 20, RED, 2);
  c.drawText("TIME (HOURS)", plotX + 250, p2Top + p2H + 34, DARK, 2);

  return c.toPngBuffer();
}

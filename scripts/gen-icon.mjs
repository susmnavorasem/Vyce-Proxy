// Generate a multi-resolution VyceAI.ico from electron/tray-icons/running.png.
// Embeds PNG-encoded entries at 16/32/48/64/128/256 px (Windows reads PNG-embedded ICO entries fine).
// ICO format is little-endian throughout. We write big-endian-declared fields via Buffer (network byte order is NOT used here).
//@ts-check
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const trayDir = path.join(rootDir, "electron", "tray-icons");
const srcPng = path.join(trayDir, "running.png");
const outIco = path.join(trayDir, "vyceai.ico");

// Windows ICO: sizes to embed. 256 declared as 0 in the u8 width/height byte.
const SIZES = [16, 32, 48, 64, 128, 256];

/** Write a little-endian u16 into a Buffer at offset. */
function writeU16LE(buf, offset, value) {
  buf.writeUInt16LE(value & 0xffff, offset);
}
/** Write a little-endian u32 into a Buffer at offset. */
function writeU32LE(buf, offset, value) {
  buf.writeUInt32LE(value >>> 0, offset);
}

async function main() {
  const srcBuf = await fs.readFile(srcPng);
  // Sanity: PNG magic.
  if (srcBuf.length < 8 || srcBuf[0] !== 0x89 || srcBuf[1] !== 0x50) {
    throw new Error(`Source ${srcPng} is not a PNG (size=${srcBuf.length})`);
  }

  // Upscale to each target size via sharp (high-quality Lanczos3); output 32-bit RGBA PNG.
  // NOTE: We keep the source aspect (square 16x16) so all outputs are NxN.
  const pngEntries = [];
  for (const size of SIZES) {
    // Use nearest then smooth: sharp's default kernel for upscaling is Lanczos3, which is fine.
    const out = await sharp(srcBuf, { density: 96 })
      .resize(size, size, { fit: "fill", kernel: sharp.kernel.lanczos3 })
      .png({ compressionLevel: 9 })
      .toBuffer();
    pngEntries.push({ size, bytes: out });
    console.log(`  upscaled ${size}x${size}: ${out.length} bytes`);
  }

  // Build ICO binary.
  const count = pngEntries.length;
  const headerSize = 6; // ICONDIR
  const entrySize = 16; // per ICONDIRENTRY
  const dirSize = headerSize + entrySize * count;
  const imageOffsets = [];
  let cursor = dirSize;
  for (const e of pngEntries) {
    imageOffsets.push(cursor);
    cursor += e.bytes.length;
  }
  const totalSize = cursor;

  const buf = Buffer.alloc(totalSize, 0);
  // ICONDIR
  writeU16LE(buf, 0, 0); // reserved
  writeU16LE(buf, 2, 1); // type=1 (icon)
  writeU16LE(buf, 4, count); // count
  // ICONDIRENTRY for each
  for (let i = 0; i < count; i++) {
    const base = headerSize + i * entrySize;
    const e = pngEntries[i];
    const wByte = e.size === 256 ? 0 : e.size;
    const hByte = e.size === 256 ? 0 : e.size;
    buf[base + 0] = wByte; // width
    buf[base + 1] = hByte; // height
    buf[base + 2] = 0; // colorCount (0 = >=256 colors)
    buf[base + 3] = 0; // reserved
    writeU16LE(buf, base + 4, 1); // planes
    writeU16LE(buf, base + 6, 32); // bitCount
    writeU32LE(buf, base + 8, e.bytes.length); // bytesInRes
    writeU32LE(buf, base + 12, imageOffsets[i]); // imageOffset
  }
  // Concat PNG data
  for (let i = 0; i < count; i++) {
    pngEntries[i].bytes.copy(buf, imageOffsets[i]);
  }

  // Atomic-ish write: temp then rename.
  const tmp = outIco + ".tmp";
  await fs.writeFile(tmp, buf);
  await fs.rename(tmp, outIco);
  console.log(`\nWrote ${outIco} (${buf.length} bytes)`);

  // ---- Self-validate by reading back ----
  const back = await fs.readFile(outIco);
  const v = (o, n) => back.readUInt16LE(o);
  const v32 = (o) => back.readUInt32LE(o);
  console.log("\nVALIDATION:");
  console.log(`  ICONDIR: reserved=${v(0)} type=${v(2)} count=${v(4)} (fileSize=${back.length})`);
  const decoded = [];
  for (let i = 0; i < v(4); i++) {
    const base = 6 + i * 16;
    const w = back[base];
    const h = back[base + 1];
    const wDec = w === 0 ? 256 : w;
    const hDec = h === 0 ? 256 : h;
    const planes = v(base + 4);
    const bitCount = v(base + 6);
    const bytesInRes = v32(base + 8);
    const imageOffset = v32(base + 12);
    // Check PNG magic at imageOffset
    const pngMagic =
      back[imageOffset] === 0x89 && back[imageOffset + 1] === 0x50 && back[imageOffset + 2] === 0x4e;
    decoded.push({ i, wDec, hDec, planes, bitCount, bytesInRes, imageOffset, pngMagic });
    console.log(
      `  entry[${i}]: ${wDec}x${hDec} planes=${planes} bitCount=${bitCount} bytes=${bytesInRes} offset=${imageOffset} pngMagic=0x${back[imageOffset].toString(16)}${back[imageOffset + 1].toString(16)}`
    );
  }
  const ok =
    v(0) === 0 && v(2) === 1 && decoded.every((e) => e.pngMagic && e.bitCount === 32 && e.planes === 1);
  if (!ok) {
    console.error("VALIDATION FAILED — file is invalid");
    process.exit(1);
  }
  console.log("\nVALIDATION OK");
}

main().catch((e) => {
  console.error("gen-icon failed:", e);
  process.exit(1);
});

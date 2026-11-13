import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii")
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([len, typeBytes, data, crcBuf])
}

/**
 * Generates a crisp anti-aliased RGBA PNG rounded-badge icon with a stylized
 * "译 / A↔文" minimalist split mark using pure Node zlib (zero native deps).
 */
function renderIconRgba(size) {
  const pixels = new Uint8Array(size * size * 4)
  const margin = Math.max(1, size * 0.06)
  const radius = size * 0.24
  const half = size / 2

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5
      const py = y + 0.5
      // Signed distance to rounded rectangle
      const innerHalf = half - margin - radius
      const dx = Math.max(Math.abs(px - half) - innerHalf, 0)
      const dy = Math.max(Math.abs(py - half) - innerHalf, 0)
      const dist = Math.hypot(dx, dy) - radius
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - dist))
      if (bgAlpha <= 0) continue

      const t = (px + py) / (2 * size)
      let r = Math.round(22 + t * 18) // Deep slate-teal -> indigo
      let g = Math.round(108 - t * 24)
      let b = Math.round(219 - t * 10)

      // Crisp centered glyph bars representing source -> target lines
      const nx = px / size
      const ny = py / size
      const topBar = ny >= 0.30 && ny <= 0.40 && nx >= 0.24 && nx <= 0.76
      const midBar = ny >= 0.48 && ny <= 0.56 && nx >= 0.24 && nx <= 0.58
      const botBar = ny >= 0.64 && ny <= 0.72 && nx >= 0.36 && nx <= 0.76
      const accentDot = Math.hypot(nx - 0.27, ny - 0.68) <= 0.055
      if (topBar || midBar || botBar || accentDot) {
        r = accentDot ? 147 : 255
        g = accentDot ? 213 : 255
        b = accentDot ? 255 : 255
      }

      const idx = (y * size + x) * 4
      pixels[idx] = r
      pixels[idx + 1] = g
      pixels[idx + 2] = b
      pixels[idx + 3] = Math.round(bgAlpha * 255)
    }
  }
  return pixels
}

function encodePng(size, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = size * 4 + 1
  const raw = Buffer.alloc(stride * size)
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0 // filter type None
    rgba.subarray(y * size * 4, (y + 1) * size * 4).forEach((v, i) => {
      raw[y * stride + 1 + i] = v
    })
  }

  const compressed = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

const outDir = path.resolve(import.meta.dirname, "../public/icons")
fs.mkdirSync(outDir, { recursive: true })
for (const size of [16, 48, 128]) {
  const buf = encodePng(size, renderIconRgba(size))
  const file = path.join(outDir, `icon-${size}.png`)
  fs.writeFileSync(file, buf)
  console.log(`Generated ${path.relative(process.cwd(), file)} (${buf.length} bytes)`)
}

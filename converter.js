// Conversion logic, no DOM: reads fonts and writes the .rs file.
// Classic script (not an ES module) so index.html also works over file://.
//
// Intermediate representation ("bitmap font"):
//   { begin, end, height, glyphs: [{ code, width, bytes }] }
// glyphs covers begin..=end without gaps; an absent character has width 0 and empty bytes.
// bytes: rows top to bottom, ceil(width / 8) bytes per row, MSB on the left.
(function (root) {
  "use strict";

  const MAX_U8 = 255;
  const MAX_U16 = 65535;

  /* ---------- Tables TTF / OTF / WOFF ---------- */

  async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // Returns { chars: Set of supported code points, weight: {min, def, max} | null },
  // or null if the container cannot be read here (WOFF2).
  async function readFontInfo(buffer) {
    const view = new DataView(buffer);
    const signature = view.getUint32(0);
    if (signature === 0x774f4632) return null;

    const table = async (tag) => {
      const woff = signature === 0x774f4646;
      let base = 0;
      if (signature === 0x74746366) base = view.getUint32(12); // collection: first font
      const count = view.getUint16(base + (woff ? 12 : 4));
      for (let i = 0; i < count; i++) {
        const rec = woff ? 44 + i * 20 : base + 12 + i * 16;
        const name = String.fromCharCode(...new Uint8Array(buffer, rec, 4));
        if (name !== tag) continue;
        if (!woff) return new DataView(buffer, view.getUint32(rec + 8), view.getUint32(rec + 12));
        const packed = view.getUint32(rec + 8);
        const raw = new Uint8Array(buffer, view.getUint32(rec + 4), packed);
        const data = packed < view.getUint32(rec + 12) ? await inflate(raw) : raw;
        return new DataView(data.buffer, data.byteOffset, data.byteLength);
      }
      return null;
    };

    const cmap = await table("cmap");
    if (!cmap) return null;
    const chars = readCmap(cmap);
    return { chars, weight: readWeightAxis(await table("fvar")) };
  }

  function readCmap(t) {
    const chars = new Set();
    let symbol = false;
    for (let i = 0; i < t.getUint16(2); i++) {
      const platform = t.getUint16(4 + i * 8);
      const encoding = t.getUint16(6 + i * 8);
      if (platform !== 0 && platform !== 3) continue;
      if (platform === 3 && encoding === 0) symbol = true;
      const o = t.getUint32(8 + i * 8);
      const format = t.getUint16(o);
      if (format === 4) {
        const segX2 = t.getUint16(o + 6);
        for (let s = 0; s < segX2; s += 2) {
          const end = t.getUint16(o + 14 + s);
          const start = t.getUint16(o + 16 + segX2 + s);
          const delta = t.getUint16(o + 16 + segX2 * 2 + s);
          const rangePos = o + 16 + segX2 * 3 + s;
          const range = t.getUint16(rangePos);
          for (let c = start; c <= end && c < 0xffff; c++) {
            let glyph = c;
            if (range) {
              const pos = rangePos + range + (c - start) * 2;
              glyph = pos + 2 <= t.byteLength ? t.getUint16(pos) : 0;
              if (!glyph) continue;
            }
            if ((glyph + delta) & 0xffff) chars.add(c);
          }
        }
      } else if (format === 6) {
        const first = t.getUint16(o + 6);
        for (let k = 0; k < t.getUint16(o + 8); k++) if (t.getUint16(o + 10 + k * 2)) chars.add(first + k);
      } else if (format === 12) {
        for (let g = 0; g < t.getUint32(o + 12); g++) {
          const rec = o + 16 + g * 12;
          const start = t.getUint32(rec);
          const end = Math.min(t.getUint32(rec + 4), 0x10ffff);
          const glyph = t.getUint32(rec + 8);
          for (let c = start; c <= end; c++) if (glyph + c - start) chars.add(c);
        }
      }
    }
    // Symbol fonts: characters 0x20-0xFF are stored at U+F020-F0FF.
    if (symbol) for (let c = 0x20; c <= 0xff; c++) if (chars.has(0xf000 + c)) chars.add(c);
    return chars;
  }

  function readWeightAxis(t) {
    if (!t) return null;
    const axes = t.getUint16(4);
    for (let i = 0; i < t.getUint16(8); i++) {
      const o = axes + i * t.getUint16(10);
      if (t.getUint32(o) !== 0x77676874) continue; // 'wght'
      return { min: t.getInt32(o + 4) / 65536, def: t.getInt32(o + 8) / 65536, max: t.getInt32(o + 12) / 65536 };
    }
    return null;
  }

  /* ---------- Rust output ---------- */

  function rustName(text) {
    const name = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
    if (!name) return "FONT";
    return /^\d/.test(name) ? "FONT_" + name : name;
  }

  function layout(font) {
    let offset = 0;
    const offsets = font.glyphs.map((g) => {
      if (!g.bytes.length) return 0;
      const at = offset;
      offset += g.bytes.length;
      return at;
    });
    return { offsets, dataSize: offset };
  }

  // Type limits of crate 0.6.2: width u8, max_height u8, offset u16.
  function findLimits(font) {
    const errors = [];
    const { offsets, dataSize } = layout(font);
    if (font.height > MAX_U8) errors.push(`Glyphs are ${font.height} px tall; the crate allows 255 px at most. Reduce the font size.`);
    const wide = font.glyphs.find((g) => g.width > MAX_U8);
    if (wide) errors.push(`“${String.fromCodePoint(wide.code)}” is ${wide.width} px wide; the crate allows 255 px at most. Reduce the font size.`);
    if (offsets.some((o) => o > MAX_U16)) errors.push(`The bitmap takes ${dataSize} bytes, more than a u16 offset can address (65,535). Reduce the font size or the number of characters.`);
    return errors;
  }

  const hex = (v, n) => "0x" + v.toString(16).toUpperCase().padStart(n, "0");

  function label(code) {
    const c = String.fromCodePoint(code);
    const unicode = "U+" + code.toString(16).toUpperCase().padStart(4, "0");
    return /[\p{C}\p{Z}\p{M}]/u.test(c) ? unicode : `${unicode} ${c}`;
  }

  function toRust(font, name, origin) {
    const { offsets, dataSize } = layout(font);
    // False when every character has the same width.
    const widths = new Set(font.glyphs.filter((g) => g.width).map((g) => g.width));
    const out = [
      `// ${origin.replace(/[\p{C}]/gu, " ")}`,
      "// Generated for embedded-graphics-glyphix 0.6",
      "",
      "use embedded_graphics_glyphix::font::{Font, GlyphEntry};",
      "",
      `pub const ${name}: Font = Font {`,
      `    lookup_table: &${name}_LOOKUP_TABLE,`,
      `    data: &${name}_DATA,`,
      `    ascii_begin: ${font.begin},`,
      `    ascii_end: ${font.end},`,
      `    max_height: ${font.height},`,
      `    proportional_width: ${widths.size > 1},`,
      "};",
      "",
      `pub static ${name}_LOOKUP_TABLE: [GlyphEntry; ${font.glyphs.length}] = [`,
    ];
    font.glyphs.forEach((g, i) => out.push(`    GlyphEntry { width: ${hex(g.width, 2)}, offset: ${hex(offsets[i], 4)} }, // ${label(g.code)}`));
    out.push("];", "", "#[rustfmt::skip]", `pub static ${name}_DATA: [u8; ${dataSize}] = [`);
    for (const g of font.glyphs) {
      if (!g.bytes.length) continue;
      out.push(`    // ${label(g.code)}`);
      const perLine = Math.ceil(g.width / 8) * Math.max(1, Math.floor(16 / Math.ceil(g.width / 8)));
      for (let i = 0; i < g.bytes.length; i += perLine) {
        out.push("    " + Array.from(g.bytes.subarray(i, i + perLine), (b) => hex(b, 2) + ",").join(" "));
      }
    }
    out.push("];", "");
    return out.join("\n");
  }

  const api = { readFontInfo, rustName, findLimits, layout, toRust, label };
  if (typeof module !== "undefined") module.exports = api;
  else root.Converter = api;
})(globalThis);

"use strict";
const $ = (id) => document.getElementById(id);
const { readFontInfo, rustName, findLimits, layout, toRust } = Converter;

const WHITE = [255, 255, 255]; // preview pixels, on the blue screen
let ink = WHITE; // glyph grid pixels: --text of the active theme, set by applyTheme()
const fonts = []; // { id, file, face, family, info, base, weight, name }
let current = null;
let converted = null; // { font, missing, errors } for the displayed font
let nextId = 1;

/* ---------- Loading ---------- */

async function loadFile(file) {
  const entry = { id: nextId++, file: file.name, name: null };
  const base = file.name.replace(/\.[^.]+$/, "");
  const buffer = await file.arrayBuffer();
  const family = `source-${entry.id}`;
  let info = null;
  let face;
  try {
    info = await readFontInfo(buffer);
    const weight = info?.weight ? `${info.weight.min} ${info.weight.max}` : "normal";
    face = await new FontFace(family, buffer, { weight }).load();
  } catch {
    throw new Error("not a readable font (TTF, OTF, WOFF or WOFF2).");
  }
  document.fonts.add(face);
  return Object.assign(entry, { face, family, info, base: rustName(base), weight: info?.weight?.def });
}

async function addFiles(list) {
  const errors = [];
  for (const file of list) {
    try {
      const entry = await loadFile(file);
      fonts.push(entry);
      current = entry;
    } catch (e) {
      errors.push(`${file.name}: ${e.message}`);
    }
  }
  $("load-error").textContent = errors.join(" ");
  $("load-error").hidden = !errors.length;
  showCurrent();
}

/* ---------- Rasterization ---------- */

const scratch = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

function wantedChars() {
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  switch ($("charset").value) {
    case "ascii": return range(32, 126);
    case "latin1": return [...range(32, 126), ...range(160, 255)];
    case "digits": return toCodes("0123456789+-,.:/% ");
    default: return toCodes($("custom").value);
  }
}
function toCodes(text) {
  return [...new Set(Array.from(text.normalize("NFC").replace(/[\r\n\t]/g, ""), (c) => c.codePointAt(0)))].sort((a, b) => a - b);
}

// Draws one character and returns its advance and lit pixels.
function drawChar(fontCss, size, char, threshold) {
  scratch.font = fontCss;
  const advance = scratch.measureText(char).width;
  const pad = size;
  const w = Math.ceil(advance) + pad * 2;
  const h = size * 3;
  const baseline = size * 2;
  if (scratch.canvas.width < w || scratch.canvas.height !== h) {
    scratch.canvas.width = Math.max(w, scratch.canvas.width);
    scratch.canvas.height = h;
  }
  scratch.font = fontCss; // resizing resets the context
  scratch.clearRect(0, 0, scratch.canvas.width, h);
  scratch.fillText(char, pad, baseline);
  const { data } = scratch.getImageData(0, 0, w, h);
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  const on = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] < threshold) continue;
    on[y * w + x] = 1;
    if (x < left) left = x;
    if (x > right) right = x;
    if (y < top) top = y;
    if (y > bottom) bottom = y;
  }
  return { advance, on, w, h, pad, baseline, left, right, top, bottom, blank: left === Infinity };
}

// WOFF2: the cmap table is Brotli-compressed. Missing characters are detected
// by checking whether their rendering changes with the fallback font.
function isMissing(entry, code) {
  if (entry.info) return !entry.info.chars.has(code);
  entry.missingCache ??= new Map();
  if (!entry.missingCache.has(code)) {
    const char = String.fromCodePoint(code);
    const [a, b] = ["serif", "monospace"].map((fb) => drawChar(`32px "${entry.family}", ${fb}`, 32, char, 128));
    entry.missingCache.set(code, a.advance !== b.advance || a.on.some((v, i) => v !== b.on[i]));
  }
  return entry.missingCache.get(code);
}

function rasterize(entry, opts) {
  const codes = wantedChars();
  const missing = codes.filter((c) => isMissing(entry, c));
  const present = codes.filter((c) => !isMissing(entry, c));
  if (!present.length) throw new Error(codes.length ? "This font contains none of the requested characters." : "Enter at least one character to include.");
  const begin = present[0];
  const end = present[present.length - 1];
  if (end - begin > 65535) throw new Error("The chosen characters are too far apart in Unicode: the crate’s table is contiguous from first to last.");

  const css = `${entry.weight ?? 400} ${opts.size}px "${entry.family}"`;
  const drawn = new Map(present.map((c) => [c, drawChar(css, opts.size, String.fromCodePoint(c), opts.threshold)]));
  const inked = [...drawn.values()].filter((d) => !d.blank);
  const baseline = opts.size * 2;
  let top = Math.min(...inked.map((d) => d.top));
  let bottom = Math.max(...inked.map((d) => d.bottom));
  if (!opts.crop || !inked.length) {
    scratch.font = css;
    const m = scratch.measureText("x");
    top = Math.min(top, baseline - Math.round(m.fontBoundingBoxAscent));
    bottom = Math.max(bottom, baseline + Math.round(m.fontBoundingBoxDescent) - 1);
  }
  top = Math.max(0, top);
  bottom = Math.min(opts.size * 3 - 1, bottom);
  const height = bottom - top + 1;

  // Cell: the font's advance, widened when ink overflows it (italics, j, f).
  const cells = new Map();
  for (const [code, d] of drawn) {
    const from = d.blank ? d.pad : Math.min(d.pad, d.left);
    const to = Math.max(d.pad + Math.round(d.advance), d.blank ? 0 : d.right + 1);
    cells.set(code, { from, width: to - from });
  }
  if (opts.mono) {
    const width = Math.max(...[...cells.values()].map((c) => c.width));
    for (const c of cells.values()) {
      c.from -= Math.floor((width - c.width) / 2);
      c.width = width;
    }
  }

  const glyphs = [];
  for (let code = begin; code <= end; code++) {
    const d = drawn.get(code);
    if (!d) { glyphs.push({ code, width: 0, bytes: new Uint8Array(0) }); continue; }
    const { from, width } = cells.get(code);
    const stride = Math.ceil(width / 8);
    const bytes = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const sx = from + x;
      if (sx >= 0 && sx < d.w && d.on[(top + y) * d.w + sx]) bytes[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
    }
    glyphs.push({ code, width, bytes });
  }
  return { font: { begin, end, height, glyphs }, missing };
}

function convert(entry) {
  const clamp = (id, lo, hi, fallback) => {
    const v = Math.round(Number($(id).value));
    return v ? Math.min(hi, Math.max(lo, v)) : fallback;
  };
  const size = clamp("size", 4, 250, 24);
  let { font, missing } = rasterize(entry, { size, threshold: 255 - Number($("ink").value), crop: $("crop").checked, mono: $("mono").checked });

  const space = clamp("space", 1, 255, null);
  if (space) {
    font = { ...font, glyphs: font.glyphs.map((g) => g.code === 32 && g.width
      ? { ...g, width: space, bytes: new Uint8Array(Math.ceil(space / 8) * font.height) } : g) };
  }
  return { font, missing, errors: findLimits(font), name: entry.name ?? defaultName(entry, size) };
}
const defaultName = (entry, size) => `${entry.base}_${size}`;

/* ---------- Display ---------- */

// Same algorithm as the crate's renderer::draw_str, run on the exported bytes.
function paint(canvas, font, text, tracking, zoom, color) {
  const glyphs = Array.from(text, (c) => font.glyphs[c.codePointAt(0) - font.begin]).map((g) => g ?? { width: 0, bytes: [] });
  let end = 0, total = 1;
  for (const g of glyphs) { total = Math.max(total, end + g.width); end += g.width + tracking; }
  canvas.width = total;
  canvas.height = font.height;
  canvas.style.width = total * zoom + "px";
  canvas.style.height = font.height * zoom + "px";
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(total, font.height);
  let cursor = 0;
  for (const g of glyphs) {
    const stride = Math.ceil(g.width / 8);
    for (let y = 0; y < font.height; y++) for (let x = 0; x < g.width; x++) {
      const px = cursor + x;
      if (px < 0 || px >= total || !(g.bytes[y * stride + (x >> 3)] & (0x80 >> (x & 7)))) continue;
      img.data.set([...color, 255], (y * total + px) * 4);
    }
    cursor += g.width + tracking;
  }
  ctx.putImageData(img, 0, 0);
}

function showCurrent() {
  $("fonts").replaceChildren(...fonts.map((f) => {
    const li = document.createElement("li");
    const pick = Object.assign(document.createElement("button"), { type: "button", className: "pick", textContent: f.file, title: f.file });
    pick.setAttribute("aria-pressed", f === current);
    pick.onclick = () => { current = f; showCurrent(); };
    const remove = Object.assign(document.createElement("button"), { type: "button", textContent: "✕" });
    remove.setAttribute("aria-label", `Remove ${f.file}`);
    remove.onclick = () => {
      document.fonts.delete(f.face);
      fonts.splice(fonts.indexOf(f), 1);
      if (current === f) current = fonts.at(-1) ?? null;
      showCurrent();
    };
    li.append(pick, remove);
    return li;
  }));
  const any = Boolean(current);
  document.body.classList.toggle("has-fonts", any);
  for (const id of ["form", "result", "preview"]) $(id).hidden = !any;
  $("empty").hidden = any;
  $("download-all").hidden = fonts.length < 2;
  if (!any) return;
  const axis = current.info?.weight;
  $("weight-row").hidden = !axis;
  if (axis) Object.assign($("weight"), { min: axis.min, max: axis.max, value: current.weight });
  $("name").value = current.name ?? "";
  update();
}

function update() {
  if (!current) return;
  $("custom-row").hidden = $("charset").value !== "custom";
  let failure = null;
  try { converted = convert(current); } catch (e) { converted = null; failure = e.message; }
  const errors = failure ? [failure] : converted.errors;
  $("limits").textContent = errors.join(" ");
  $("limits").hidden = !errors.length;
  $("download").disabled = $("copy").disabled = errors.length > 0;
  $("missing").hidden = !converted?.missing.length;
  if (!converted) {
    $("download").textContent = "Download";
    $("preview").hidden = true;
    $("stats").textContent = $("code").textContent = $("usage").textContent = "";
    $("glyphs").replaceChildren();
    return;
  }

  const { font, missing, name } = converted;
  $("name").placeholder = name;
  $("preview").hidden = false;
  $("missing").textContent = `Not in this font, left empty: ${missing.map((c) => String.fromCodePoint(c)).join(" ")}`;
  paintPreview();

  const drawn = font.glyphs.filter((g) => g.width);
  const bytes = layout(font).dataSize + font.glyphs.length * 4; // GlyphEntry : aligned u8 + u16 = 4 bytes
  $("stats").textContent = `${drawn.length} characters, ${font.height} px tall, ${(bytes / 1024).toLocaleString("en", { maximumFractionDigits: 1 })} KiB of flash`;
  $("download").textContent = `Download ${name.toLowerCase()}.rs`;

  const scale = font.height <= 24 ? 2 : 1;
  const widest = drawn.reduce((w, g) => Math.max(w, g.width), 0);
  $("glyphs").style.setProperty("--cell", `${Math.max(54, widest * scale + 14)}px`);
  $("glyphs").replaceChildren(...drawn.slice(0, 600).map((g) => {
    const figure = document.createElement("figure");
    const canvas = document.createElement("canvas");
    paint(canvas, font, String.fromCodePoint(g.code), 0, scale, ink);
    const caption = document.createElement("figcaption");
    caption.textContent = `${g.width} px`;
    figure.title = Converter.label(g.code);
    figure.append(canvas, caption);
    return figure;
  }));

  const mod = name.toLowerCase();
  $("usage").textContent = `// src/${mod}.rs
mod ${mod};
use ${mod}::${name};

use embedded_graphics::{geometry::AnchorPoint, pixelcolor::Rgb565, prelude::*};
use embedded_graphics_glyphix::{Text, WithAnchor};

Text::new("Hello", Point::new(160, 120), &${name}, Rgb565::WHITE)
    .with_anchor(AnchorPoint::Center)
    .draw(&mut display)?;`;
  const lines = rustFor(current, converted).split("\n");
  $("code").textContent = lines.slice(0, 40).join("\n") + (lines.length > 40 ? `\n… ${lines.length - 40} more lines` : "");
}

function paintPreview() {
  if (converted) paint($("preview"), converted.font, $("text").value, Math.round(Number($("tracking").value)) || 0, Number($("zoom").value), WHITE);
}

const rustFor = (entry, c) => toRust(c.font, c.name, `Source: ${entry.file}`);

/* ---------- Export ---------- */

function save(filename, content) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  Object.assign(document.createElement("a"), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$("download").onclick = () => { update(); if (converted && !converted.errors.length) save(`${converted.name.toLowerCase()}.rs`, rustFor(current, converted)); };
$("download-all").onclick = async () => {
  const failed = [];
  const used = new Set();
  for (const f of fonts) {
    try {
      const c = convert(f);
      if (c.errors.length) throw new Error(c.errors[0]);
      let file = c.name.toLowerCase();
      for (let n = 2; used.has(file); n++) file = `${c.name.toLowerCase()}_${n}`;
      used.add(file);
      save(`${file}.rs`, rustFor(f, c));
      await new Promise((r) => setTimeout(r, 250)); // browsers drop simultaneous downloads
    } catch (e) { failed.push(`${f.file}: ${e.message}`); }
  }
  $("load-error").textContent = failed.join(" ");
  $("load-error").hidden = !failed.length;
};
$("copy").onclick = async () => {
  update();
  if (!converted || converted.errors.length) return;
  try {
    await navigator.clipboard.writeText(rustFor(current, converted));
    $("copy").textContent = "Code copied";
  } catch {
    $("copy").textContent = "Copy blocked by the browser";
  }
  setTimeout(() => { $("copy").textContent = "Copy code"; }, 2000);
};

/* ---------- Theme ---------- */

const systemDark = matchMedia("(prefers-color-scheme: dark)");
const isDark = () => (document.documentElement.dataset.theme ?? (systemDark.matches ? "dark" : "light")) === "dark";

function applyTheme() {
  ink = getComputedStyle(document.body).color.match(/\d+/g).slice(0, 3).map(Number);
  document.querySelector("meta[name=theme-color]").content = getComputedStyle(document.body).backgroundColor;
  $("theme").textContent = isDark() ? "Light mode" : "Dark mode";
  update(); // canvases hold painted pixels, so redraw them
}
$("theme").onclick = () => {
  const theme = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("theme", theme); } catch { /* storage blocked: the choice lasts until reload */ }
  applyTheme();
};
systemDark.onchange = applyTheme;
applyTheme();

/* ---------- Events ---------- */

let timer;
const updateSoon = () => { clearTimeout(timer); timer = setTimeout(update, 120); };

$("files").onchange = async (e) => { const list = [...e.target.files]; e.target.value = ""; await addFiles(list); };
$("form").onsubmit = (e) => e.preventDefault();
$("form").oninput = (e) => {
  if (e.target.id === "name") current.name = e.target.value.trim() ? rustName(e.target.value) : null;
  if (e.target.id === "weight") {
    const { min, max, def } = current.info.weight;
    current.weight = Math.min(max, Math.max(min, Number(e.target.value) || def));
  }
  updateSoon();
};
$("name").onchange = () => { $("name").value = current.name ?? ""; };
for (const id of ["text", "tracking", "zoom"]) $(id).oninput = paintPreview;

addEventListener("dragover", (e) => { e.preventDefault(); document.body.classList.add("dragging"); });
addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dragging"); });
addEventListener("drop", (e) => {
  e.preventDefault();
  document.body.classList.remove("dragging");
  if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
});

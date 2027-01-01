# Glyphix font converter

Convert TTF, OTF, WOFF and WOFF2 fonts into Rust source files for the [embedded-graphics-glyphix](https://crates.io/crates/embedded-graphics-glyphix) crate.

**Use it online: [glyphix-font-convert.tes-maker.eu](https://glyphix-font-convert.tes-maker.eu)**

Everything runs in the browser. Your fonts are never uploaded.

![The converter with a font loaded](docs/screenshot.png)

## Features

- Pixel-exact preview, drawn from the exported bytes with the same algorithm as the crate
- Character sets: ASCII, Latin-1 accents, digits, or your own list
- Adjustable font size, stroke thickness, space width and fixed-width mode
- Weight setting for variable fonts (TTF, OTF and WOFF)
- Several fonts at once, with one `.rs` file per font
- Live estimate of the flash size
- Light and dark themes

## Using the generated file

Add the dependencies:

```bash
cargo add embedded-graphics embedded-graphics-glyphix
```

Copy the downloaded file into `src/`, then:

```rust
mod dejavusans_24;
use dejavusans_24::DEJAVUSANS_24;

use embedded_graphics::{geometry::AnchorPoint, pixelcolor::Rgb565, prelude::*};
use embedded_graphics_glyphix::{Text, WithAnchor};

Text::new("Hello", Point::new(160, 120), &DEJAVUSANS_24, Rgb565::WHITE)
    .with_anchor(AnchorPoint::Center)
    .draw(&mut display)?;
```

Generated files target version 0.6 of the crate.

## Limits

These come from the crate's data types. The converter blocks the export and explains why when one is exceeded.

- **Bitmap size:** glyph offsets are `u16`, so a font can hold about 64 KiB of bitmap data.
- **Glyph size:** width and height are `u8`, so 255 px at most.
- **Character range:** the lookup table is contiguous from the first to the last character, at 4 bytes per entry. Adding a distant character such as `€` to ASCII creates more than 8,000 entries, about 32 KiB.

Characters missing from the source font are listed in the interface and left empty.

## Running locally

There is nothing to install or build. Open `index.html` in a browser, or start a local server:

```bash
python3 -m http.server 8000
```

The interface needs a browser from 2024 or later (Chrome 123, Firefox 120, Safari 17.5).

## Project structure

| File | Role |
| --- | --- |
| `converter.js` | Reads font tables and writes the Rust source |
| `app.js` | Rasterizes glyphs and runs the interface |
| `index.html`, `style.css` | Page and themes |
| `fonts/dinish/` | Interface typeface |

## Font licences

Check that the licence of your font allows embedding before you distribute a converted file.

The interface uses [DINish](https://github.com/playbeing/dinish), under the [SIL Open Font License 1.1](fonts/dinish/OFL.txt).

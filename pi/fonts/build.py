"""Build PinoteIcons.ttf: the pinned note and the desktop's field icons for Pi's footer.

Each name in icons.json is drawn at U+100100 plus its index.
Icons the desktop adds are appended, so a glyph keeps its code point. Strokes become
outlines, sized like Hack Nerd Font's Material Design icons, which Kitty draws over
the space that follows them.

    uv run --with picosvg --with fonttools pi/fonts/build.py
"""

import json
import re
from pathlib import Path

import pathops
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path
from picosvg.svg import SVG

HERE = Path(__file__).parent
ROOT = HERE.parent.parent
FIRST = 0x100100
# Hack Nerd Font's em, line metrics and cell advance, and the square its icons fill.
EM, ASCENT, DESCENT, ADVANCE = 2048, 1901, -483, 1233
SIZE, BOTTOM = 1704, -143


def shipped():
    """The desktop's shipped icons, and those that are its own rather than Lucide's."""
    source = (ROOT / "electron/src/protocol.ts").read_text()
    names = lambda key: re.findall(r"'([a-z0-9-]+)'", re.search(key + r" = \[(.*?)\]", source, re.S).group(1))
    return names("CUSTOM_ACTION_ICONS"), set(names("OWN_ICONS"))


def outline(svg_path, size=SIZE):
    # The rule in some icons shows a hidden drawing at 12 px. picosvg skips hidden drawings but rejects <style>.
    svg = SVG.fromstring(re.sub(r"<style>.*?</style>", "", Path(svg_path).read_text())).topicosvg()
    box = svg.view_box()
    scale = size / max(box.w, box.h)
    # Flip SVG's downward y axis. Centre vertically on the field icons' midline
    # but grow rightward from the start of the cell, into the following space.
    flip = (scale, 0, 0, -scale, (size - box.w * scale) / 2 - box.x * scale,
            BOTTOM + SIZE - (SIZE - box.h * scale) / 2 + box.y * scale)
    union = pathops.Path()
    for shape in svg.shapes():
        path = pathops.Path(fillType=pathops.FillType.EVEN_ODD if shape.fill_rule == "evenodd" else pathops.FillType.WINDING)
        parse_path(shape.as_path().d, TransformPen(path.getPen(), flip))
        union = pathops.op(union, path, pathops.PathOp.UNION)
    union.simplify(fix_winding=True, clockwise=True)
    pen = TTGlyphPen(None)
    union.draw(Cu2QuPen(pen, max_err=1))
    glyph = pen.glyph()
    return glyph, round(min(x for x, _ in glyph.coordinates))


def main():
    icons, own = shipped()
    listing = HERE / "icons.json"
    names = json.loads(listing.read_text()) if listing.exists() else []
    names += [name for name in [*icons, "pinned-note"] if name not in names]
    glyphs, metrics, codes = {".notdef": TTGlyphPen(None).glyph()}, {".notdef": (ADVANCE, 0)}, {}
    for index, name in enumerate(names):
        glyph = name.replace("-", "_")
        if name == "pinned-note":
            # The launcher gets a full em; field glyphs stay at their original size.
            glyphs[glyph], left = outline(HERE / "pinned-note.svg", EM)
        else:
            glyphs[glyph], left = outline(ROOT / "electron/icons" / f"{'' if name in own else 'lucide-'}{name}.svg")
        metrics[glyph], codes[FIRST + index] = (ADVANCE, left), glyph
    font = FontBuilder(EM, isTTF=True)
    font.setupGlyphOrder(list(glyphs))
    font.setupCharacterMap(codes)
    font.setupGlyf(glyphs)
    font.setupHorizontalMetrics(metrics)
    font.setupHorizontalHeader(ascent=ASCENT, descent=DESCENT)
    font.setupNameTable({
        "familyName": "Pinote Icons",
        "styleName": "Regular",
        "copyright": "Lucide icons (ISC), see LICENSE-Lucide.txt; Pinote's own icons (MIT); Kitty logo from Simple Icons (CC0-1.0).",
    })
    font.setupOS2(sTypoAscender=ASCENT, sTypoDescender=DESCENT, usWinAscent=ASCENT, usWinDescent=-DESCENT)
    font.setupPost()
    # A fixed timestamp keeps rebuilds byte-identical.
    font.font["head"].created = font.font["head"].modified = 3_850_000_000
    font.font.recalcTimestamp = False
    font.save(HERE / "PinoteIcons.ttf")
    listing.write_text(json.dumps(names, indent=1) + "\n")


if __name__ == "__main__":
    main()

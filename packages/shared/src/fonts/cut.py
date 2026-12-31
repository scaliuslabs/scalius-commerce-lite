#!/usr/bin/env python3
"""The storefront's font files (*.woff2 beside this script), cut from the fontsource packages.

Every family is under the SIL Open Font Licence, none with a reserved name: OFL-*.txt here.
A file holds one script, without hinting (half of Hind Siliguri), so a page fetches only the letters it shows. What
stands in its place is one line of program (`smooth`): Chrome on Linux fits the letters of a font without any to whole
pixels by itself, and sets them unevenly ("Pres s Glas s").
Two things the sources lack are added:
  - `tnum` for Hind Siliguri's Latin digits, one width each, so sums under each other and a running count stand still
    (`font-variant-numeric: tabular-nums`). Not for its Bangla ones: they differ by a third (0.49 to 0.69 em), so even
    ones look letter-spaced;
  - a wider space in Anek Bangla 800, whose own (0.16 em) lets two words of a title run together.

  npm pack @fontsource/hind-siliguri@5.3.0 @fontsource/tiro-bangla@5.3.1 @fontsource/anek-bangla@5.3.0 @fontsource-variable/figtree@5.3.0 \
    @fontsource/baloo-da-2@6.0.2 @fontsource/gloock@6.0.1 @fontsource-variable/jost@6.0.1 @fontsource-variable/archivo@6.0.2 @fontsource-variable/fraunces@6.0.3
  # each unpacked as <sources>/<name>
  pip install fonttools brotli uharfbuzz && python3 cut.py <sources> [--metrics <local fonts>] [--only jost,gloock]

`--metrics` prints the measured fallbacks of apps/storefront/src/lib/theme-fonts.ts instead.
"""
import os
import sys

from fontTools import subset
from fontTools.otlLib import builder as otl
from fontTools.ttLib import TTFont, newTable
from fontTools.ttLib.tables import otTables
from fontTools.ttLib.tables._g_l_y_f import Glyph, GlyphComponent
from fontTools.ttLib.tables.ttProgram import Program
from fontTools.varLib import instancer

HERE = os.path.dirname(os.path.abspath(__file__))
# theme-fonts.ts LATIN_RANGE, without the controls and joiners no letter is drawn for.
LATIN = "0020-007E,00A0-00FF,0131,0152-0153,02BB-02BC,02C6,02DA,02DC,2010-2015,2018-201A,201C-201E,2020-2022,2026,2030,2039-203A,2044,20AC,2122,2190-2193,2212,2215"
LATIN_FEATURES = ["ccmp", "locl", "kern", "liga", "calt", "mark", "mkmk", "lnum", "tnum"]
FILES = [
    ("hind-siliguri", 400), ("hind-siliguri", 600), ("tiro-bangla", 400), ("anek-bangla", 800), ("figtree", "400-600"),
    ("baloo-da-2", 700), ("jost", "400-600"), ("archivo", "400-600"), ("archivo-wide", 600), ("fraunces", 400), ("gloock", 400),
]
SCRIPTS = ("latin", "latin-ext", "bengali")


# What is left of a family with axes: its package's folder, the file that holds them, and where each axis stands or runs.
AXES = {
    "figtree": ("figtree", "wght", {"wght": (400, 400, 600)}),
    "jost": ("jost", "wght", {"wght": (400, 400, 600)}),
    "archivo": ("archivo", "wght", {"wght": (400, 400, 600)}),
    "archivo-wide": ("archivo", "wdth", {"wght": 600, "wdth": 118}),
    "fraunces": ("fraunces", "full", {"wght": 400, "opsz": 48, "SOFT": 100, "WONK": 0}),
}


def source(folder, family, script, weight):
    package, cut = AXES[family][:2] if family in AXES else (family, str(weight))
    path = os.path.join(folder, package, "files", f"{package}-{script}-{cut}-normal.woff2")
    return path if os.path.exists(path) else None


def even_digits(font, first):
    """Ten digits from `first` on, of one width, as wide as the widest, behind `tnum`."""
    cmap, glyf, hmtx = font.getBestCmap(), font["glyf"], font["hmtx"]
    digits = [cmap[code] for code in range(first, first + 10)]
    width = max(hmtx[name][0] for name in digits)
    mapping = {}
    order = list(font.getGlyphOrder())
    for name in digits:
        advance, bearing = hmtx[name]
        shift = round((width - advance) / 2)
        part = GlyphComponent()
        part.glyphName, part.x, part.y, part.flags = name, shift, 0, 0x4 | 0x2
        glyph = Glyph()
        glyph.numberOfContours, glyph.components = -1, [part]
        even = f"{name}.tnum"
        order.append(even)
        glyf.glyphs[even] = glyph
        hmtx[even] = (width, bearing + shift)
        mapping[name] = even
    glyf.glyphOrder = order
    font.setGlyphOrder(order)
    for even in mapping.values():
        glyf[even].recalcBounds(glyf)
    font["maxp"].numGlyphs = len(order)
    font["maxp"].maxComponentElements = max(font["maxp"].maxComponentElements, 1)
    font["maxp"].maxComponentDepth = max(font["maxp"].maxComponentDepth, 2)
    if "GDEF" in font and font["GDEF"].table.GlyphClassDef:
        font["GDEF"].table.GlyphClassDef.classDefs.update({even: 1 for even in mapping.values()})
    table = font["GSUB"].table
    lookup = otl.buildLookup([otl.buildSingleSubstSubtable(mapping)])
    table.LookupList.Lookup.append(lookup)
    table.LookupList.LookupCount = len(table.LookupList.Lookup)
    record = otTables.FeatureRecord()
    record.FeatureTag, record.Feature = "tnum", otTables.Feature()
    record.Feature.FeatureParams, record.Feature.LookupListIndex = None, [len(table.LookupList.Lookup) - 1]
    old = table.FeatureList.FeatureRecord
    new = sorted([*old, record], key=lambda each: each.FeatureTag)
    place = {id(each): at for at, each in enumerate(new)}
    moved = {at: place[id(each)] for at, each in enumerate(old)}
    for script in table.ScriptList.ScriptRecord:
        for system in [script.Script.DefaultLangSys, *(each.LangSys for each in script.Script.LangSysRecord)]:
            if system is None:
                continue
            system.FeatureIndex = sorted([moved[at] for at in system.FeatureIndex] + [place[id(record)]])
            if system.ReqFeatureIndex != 0xFFFF:
                system.ReqFeatureIndex = moved[system.ReqFeatureIndex]
            system.FeatureCount = len(system.FeatureIndex)
    table.FeatureList.FeatureRecord = new
    table.FeatureList.FeatureCount = len(new)


def smooth(font):
    """Smooth at every size: no pixel fitting, only a stroke too thin for a pixel is kept."""
    font["gasp"] = newTable("gasp")
    font["gasp"].gaspRange = {0xFFFF: 0x000F}
    font["prep"] = newTable("prep")
    font["prep"].program = Program()
    font["prep"].program.fromBytecode([0xB8, 0x01, 0xFF, 0x85, 0xB0, 0x04, 0x8D])


def cut(folder, family, weight, script):
    path = source(folder, family, script, weight)
    if not path:
        return
    options = subset.Options()
    options.hinting = False
    options.flavor = "woff2"
    options.notdef_outline = True
    options.name_IDs = [0, 1, 2, 4, 6, 13, 14]
    options.drop_tables += ["DSIG", "STAT", "MVAR"]
    options.layout_features = LATIN_FEATURES if script != "bengali" else ["*"]
    font = subset.load_font(path, options)
    if family == "anek-bangla":
        for code in (0x20, 0xA0):
            name = font.getBestCmap().get(code)
            if name:
                font["hmtx"][name] = (round(font["head"].unitsPerEm * 0.22), 0)
    if family == "hind-siliguri" and script == "latin":
        even_digits(font, 0x30)
    cutter = subset.Subsetter(options)
    cutter.populate(unicodes=subset.parse_unicodes(LATIN) if script == "latin" else list(font.getBestCmap()))
    cutter.subset(font)
    if family in AXES:
        font = instancer.instantiateVariableFont(font, AXES[family][2])
    smooth(font)
    target = os.path.join(HERE, f"{family}-{script}-{weight}.woff2")
    subset.save_font(font, target, options)
    print(f"{os.path.basename(target)}: {os.path.getsize(path)} -> {os.path.getsize(target)}")


# ── The measured fallbacks ────────────────────────────────────────────────

LATIN_TEXT = (
    "The quick brown fox jumps over the lazy dog. Free delivery inside Dhaka on orders over 3,000. Add to cart, buy now, choose "
    "your size and colour. Handwoven cotton saree with a silk border, made by hand in Tangail. Pay when it arrives at your door."
)
# (No comma: it is a Latin letter's, not in these files.)
BANGLA_TEXT = (
    "ঢাকার ভেতরে তিন হাজার টাকার বেশি অর্ডারে ডেলিভারি ফ্রি। কার্টে যোগ করুন এখনই কিনুন আপনার মাপ ও রং বেছে নিন। হাতে বোনা সুতি শাড়ি "
    "সিল্কের পাড় টাঙ্গাইলে হাতে তৈরি। পণ্য হাতে পেয়ে দাম দিন। সাত দিনের মধ্যে ফেরত দেওয়া যায়। প্রশ্ন থাকলে হোয়াটসঅ্যাপে লিখুন।"
)


def width(path, text, index=0, variations=None):
    """The text's width in em, shaped as a browser shapes it."""
    import uharfbuzz as hb

    if path.endswith(".woff2"):
        font = TTFont(path)
        font.flavor = None
        path = os.path.join(os.environ.get("TMPDIR", "/tmp"), "cut-measure.ttf")
        font.save(path)
    face = hb.Face(hb.Blob.from_file_path(path), index)
    font = hb.Font(face)
    if variations:
        font.set_variations(variations)
    buffer = hb.Buffer()
    buffer.add_str(text)
    buffer.guess_segment_properties()
    hb.shape(font, buffer, {})
    missing = sum(1 for info in buffer.glyph_infos if info.codepoint == 0)
    return sum(position.x_advance for position in buffer.glyph_positions) / face.upem, missing


def metrics(folder):
    system = "/System/Library/Fonts/"
    noto = os.path.join(folder, "noto-sans-bengali", "files", "noto-sans-bengali-bengali-wght-normal.woff2")
    latin = {
        "400": [("Arial", system + "Supplemental/Arial.ttf", 0, None)], "600": [("Arial Bold", system + "Supplemental/Arial Bold.ttf", 0, None)],
        "serif": [("Georgia", system + "Supplemental/Georgia.ttf", 0, None)],
    }
    bangla = {
        weight: [
            ("Noto Sans Bengali", noto, 0, {"wght": value}),
            ("Bangla Sangam MN", system + "Supplemental/Bangla Sangam MN.ttc", 1 if value > 500 else 0, None),
        ] for weight, value in (("400", 400), ("600", 700))
    }
    for family, weight in FILES:
        for script, text in (("latin", LATIN_TEXT), ("bengali", BANGLA_TEXT)):
            path = os.path.join(HERE, f"{family}-{script}-{weight}.woff2")
            if not os.path.exists(path):
                continue
            head = TTFont(path)
            em = head["head"].unitsPerEm
            hhea = head["hhea"]
            for value in ((400, 500, 600) if weight == "400-600" else (weight,)):
                own, gaps = width(path, text, 0, {"wght": value} if weight == "400-600" else None)
                kind = "serif" if family in ("tiro-bangla", "fraunces", "gloock") and script == "latin" else "600" if value >= 600 else "400"
                for name, other, index, variations in (latin if script == "latin" else bangla)[kind]:
                    theirs, others = width(other, text, index, variations)
                    size = own / theirs
                    print(f"{family} {value} {script} on {name}: size-adjust {size:.2%}; ascent {hhea.ascent / em / size:.2%}; descent {-hhea.descent / em / size:.2%}; line-gap {hhea.lineGap / em / size:.2%}  (missing {gaps}/{others})")


if __name__ == "__main__":
    if "--only" in sys.argv:
        FILES = [each for each in FILES if each[0] in sys.argv[sys.argv.index("--only") + 1].split(",")]
    if "--metrics" in sys.argv:
        metrics(sys.argv[1])
    else:
        for each, heaviness in FILES:
            for letters in SCRIPTS:
                cut(sys.argv[1], each, heaviness, letters)

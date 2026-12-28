"""Build PatchCage proposal deck on the college template (Sample PPT format)."""
import argparse
import copy
import os
from pathlib import Path

from pptx import Presentation
from pptx.util import Inches, Pt, Emu
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.enum.shapes import MSO_SHAPE, MSO_CONNECTOR
from pptx.oxml.ns import qn

DEFAULT_DIR = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description="Build PatchCage proposal deck.")
parser.add_argument(
    "--template",
    default=os.environ.get("PATCHCAGE_PROPOSAL_TEMPLATE", str(DEFAULT_DIR / "template.pptx")),
    help="Path to the input .pptx template.",
)
parser.add_argument(
    "--out",
    default=os.environ.get("PATCHCAGE_PROPOSAL_OUT", str(DEFAULT_DIR / "PatchCage-Proposal.pptx")),
    help="Path to write the generated .pptx deck.",
)
_args = parser.parse_args()
TEMPLATE = _args.template
OUT = _args.out

# Title / team slide fields — edit ROLL_NO if needed.
STUDENT_NAME = "Nihar Shah"
ROLL_NO = "23CS087"
INTERNAL_GUIDE = "Prof. Dharmendrasinh Rathod"
INTERNAL_DESIG = "Assistant Professor"
INTERNAL_DEPT = "Department of Computer Science and Engineering"
EXTERNAL_GUIDE = "N/A — Solo project"
EXTERNAL_DESIG = "—"
EXTERNAL_ORG = "—"

NAVY = RGBColor(0x1F, 0x49, 0x7D)   # theme dk2 (titles)
BLUE = RGBColor(0x4F, 0x81, 0xBD)   # theme accent1
RED = RGBColor(0xC0, 0x50, 0x4D)    # theme accent2
BLACK = RGBColor(0x00, 0x00, 0x00)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)
GRAY = RGBColor(0x59, 0x59, 0x59)
LIGHT_BLUE = RGBColor(0xDC, 0xE6, 0xF1)
LIGHT_GRAY = RGBColor(0xF2, 0xF2, 0xF2)
FONT = "Times New Roman"

prs = Presentation(TEMPLATE)
EMU_W, EMU_H = prs.slide_width, prs.slide_height  # 12192000 x 6858000


def set_text(shape, lines, size=14, color=BLACK, bold=False, align=PP_ALIGN.LEFT,
             space_after=4):
    """lines: list of str or (str, dict-overrides) tuples."""
    tf = shape.text_frame
    tf.word_wrap = True
    tf.clear()
    for i, line in enumerate(lines):
        text, ov = (line, {}) if isinstance(line, str) else line
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = ov.get("align", align)
        p.space_after = Pt(ov.get("space_after", space_after))
        r = p.add_run()
        r.text = text
        f = r.font
        f.name = ov.get("font", FONT)
        f.size = Pt(ov.get("size", size))
        f.bold = ov.get("bold", bold)
        f.italic = ov.get("italic", False)
        f.color.rgb = ov.get("color", color)


def add_box(slide, x, y, w, h, shape=MSO_SHAPE.RECTANGLE, fill=WHITE,
            line_color=BLUE, line_w=1.0):
    sp = slide.shapes.add_shape(shape, Inches(x), Inches(y), Inches(w), Inches(h))
    sp.fill.solid()
    sp.fill.fore_color.rgb = fill
    if line_color is None:
        sp.line.fill.background()
    else:
        sp.line.color.rgb = line_color
        sp.line.width = Pt(line_w)
    sp.shadow.inherit = False
    tf = sp.text_frame
    tf.margin_left = tf.margin_right = Inches(0.12)
    tf.margin_top = tf.margin_bottom = Inches(0.07)
    tf.word_wrap = True
    return sp


def add_text(slide, x, y, w, h, lines, **kw):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    set_text(tb, lines, **kw)
    return tb


def add_arrow(slide, x1, y1, x2, y2, color=NAVY, w=1.75, both=False):
    # python-pptx writes raw begin/end into off/ext; negative ext is invalid
    # OOXML, so normalize to positive extents and flip direction instead
    x, y = min(x1, x2), min(y1, y2)
    cx, cy = abs(x2 - x1), abs(y2 - y1)
    conn = slide.shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Inches(x),
                                      Inches(y), Inches(x + cx), Inches(y + cy))
    xfrm = conn._element.spPr.find(qn("a:xfrm"))
    if x2 < x1:
        xfrm.set("flipH", "1")
    if y2 < y1:
        xfrm.set("flipV", "1")
    conn.line.color.rgb = color
    conn.line.width = Pt(w)
    conn.shadow.inherit = False
    ln = conn.line._get_or_add_ln()
    tail = ln.makeelement(qn("a:tailEnd"), {"type": "triangle", "w": "med",
                                           "len": "med"})
    ln.append(tail)
    if both:
        head = ln.makeelement(qn("a:headEnd"), {"type": "triangle", "w": "med",
                                                "len": "med"})
        ln.append(head)
    return conn


def delete_slide(prs, index):
    xml_slides = prs.slides._sldIdLst
    slide_ids = list(xml_slides)
    rId = slide_ids[index].get(qn("r:id"))
    prs.part.drop_rel(rId)
    xml_slides.remove(slide_ids[index])


def find_shape(slide, name):
    for sh in slide.shapes:
        if sh.name == name:
            return sh
    raise KeyError(name)


def remove_shape(shape):
    """Drop a shape from its slide (used to clear template watermark art)."""
    sp = shape._element
    sp.getparent().remove(sp)


# ---------------------------------------------------------------- slide 1 (title)
s1 = prs.slides[0]

# Template ships with a centered "Reliance Industries Limited" logo picture
# that sits on top of the project title block — remove it.
remove_shape(find_shape(s1, "Content Placeholder 2"))

title = find_shape(s1, "Title 4")
tf = title.text_frame
tf.word_wrap = True
tf.clear()
p0 = tf.paragraphs[0]
p0.alignment = PP_ALIGN.CENTER
r = p0.add_run(); r.text = "PatchCage"
r.font.name = FONT; r.font.size = Pt(40); r.font.color.rgb = NAVY; r.font.bold = True
p2 = tf.add_paragraph(); p2.alignment = PP_ALIGN.CENTER
r = p2.add_run(); r.text = "A Local-LLM Remediation Harness with Least-Privilege Sandboxing"
r.font.name = FONT; r.font.size = Pt(16); r.font.color.rgb = BLACK
p3 = tf.add_paragraph(); p3.alignment = PP_ALIGN.CENTER
r = p3.add_run(); r.text = "(August 2026 to November 2026)"
r.font.name = FONT; r.font.size = Pt(18); r.font.color.rgb = BLACK

# Prepared By details (left column)
set_text(find_shape(s1, "TextBox 42"), [
    (STUDENT_NAME, {"bold": True}),
    f"({ROLL_NO})",
], size=14)
# External Guide details (middle column) — solo project
set_text(find_shape(s1, "TextBox 41"), [
    (EXTERNAL_GUIDE, {"bold": True}),
    EXTERNAL_DESIG,
    EXTERNAL_ORG,
], size=14, align=PP_ALIGN.CENTER)
# Internal Guide details (right column)
set_text(find_shape(s1, "TextBox 29"), [
    (INTERNAL_GUIDE, {"bold": True}),
    INTERNAL_DESIG,
    "CSPIT — CSE",
], size=14, align=PP_ALIGN.CENTER)

# ------------------------------------------------------- drop sample content slides
delete_slide(prs, 2)
delete_slide(prs, 1)

content_layout = None
for layout in prs.slide_masters[0].slide_layouts:
    if layout.part.partname.endswith("slideLayout2.xml"):
        content_layout = layout
assert content_layout is not None

DATE_TEXT = "03-Sep-26"


def new_content_slide(title_text):
    slide = prs.slides.add_slide(content_layout)
    # title
    for ph in slide.placeholders:
        if ph.placeholder_format.type is not None and ph.name.startswith("Title"):
            set_text(ph, [(title_text, {"bold": True, "size": 32,
                                        "color": NAVY})])
    # drop the empty body content placeholder; fix the date field text
    for ph in list(slide.placeholders):
        fmt = ph.placeholder_format
        if fmt.idx == 1:
            ph._element.getparent().remove(ph._element)
        elif fmt.idx == 10:  # date
            for fld in ph._element.iter(qn("a:fld")):
                t = fld.find(qn("a:t"))
                if t is not None:
                    t.text = DATE_TEXT
    return slide


CX = 13.333  # slide width in inches


# ---------------------------------------------------------------- slide: problem
s = new_content_slide("Problem Statement")
add_text(s, 0.85, 1.5, 11.6, 0.7, [
    "Letting an LLM loose on a security finding is dangerous: its patches are "
    "untrusted input \u2014 and sending proprietary code to cloud models leaks "
    "it off the machine.",
], size=15)

cards = [
    ("Untrusted patches", "Model output can exfiltrate secrets, weaken checks, "
     "or plant new vulnerabilities while 'fixing' one."),
    ("Code leaves the machine", "Cloud LLM APIs ship proprietary source "
     "off-device. Local models need a harness that keeps code and weights local."),
    ("No least privilege", "Agent tools hand the model a shell, network access, "
     "and the whole repo \u2014 far beyond what a one-finding fix needs."),
    ("Unverified 'fixes'", "A patch that compiles is not a fix. Without "
     "independent oracles and clean replay, spoofed or vacuous checks pass."),
]
positions = [(0.7, 2.35), (6.95, 2.35), (0.7, 4.15), (6.95, 4.15)]
for (name, desc), (x, y) in zip(cards, positions):
    box = add_box(s, x, y, 5.65, 1.55, MSO_SHAPE.ROUNDED_RECTANGLE,
                  fill=LIGHT_GRAY, line_color=BLUE)
    box.adjustments[0] = 0.07
    set_text(box, [
        (name, {"bold": True, "size": 16, "color": NAVY, "space_after": 3}),
        (desc, {"size": 13}),
    ])

bar = add_box(s, 0.7, 6.0, 11.9, 0.7, fill=LIGHT_BLUE, line_color=BLUE)
set_text(bar, [
    ("Existing agent tools let the model own policy, verification, and export "
     "\u2014 PatchCage moves all three to the host.",
     {"size": 13.5, "italic": True, "align": PP_ALIGN.CENTER}),
])
bar.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE

# ---------------------------------------------------------------- slide: team
s = new_content_slide("Team Details")
# Three cards: student / external (N/A) / internal — matches title slide
team_cards = [
    ("Prepared By", STUDENT_NAME, f"({ROLL_NO})", INTERNAL_DEPT),
    ("External Guide", EXTERNAL_GUIDE, EXTERNAL_DESIG, EXTERNAL_ORG),
    ("Internal Guide", INTERNAL_GUIDE, INTERNAL_DESIG, INTERNAL_DEPT),
]
for i, (hdr, name, line2, line3) in enumerate(team_cards):
    x = 0.55 + i * 4.2
    b = add_box(s, x, 1.55, 3.95, 2.55, MSO_SHAPE.ROUNDED_RECTANGLE,
                fill=LIGHT_GRAY, line_color=BLUE)
    b.adjustments[0] = 0.05
    set_text(b, [
        (hdr, {"bold": True, "size": 16, "color": NAVY, "space_after": 8}),
        (name, {"bold": True, "size": 14, "space_after": 2}),
        (line2, {"size": 12, "space_after": 2}),
        (line3, {"size": 12}),
    ])

add_text(s, 0.7, 4.4, 11.9, 0.4, [
    ("Solo project \u2014 end-to-end ownership of every workstream:",
     {"size": 14, "italic": True, "color": GRAY}),
])
chips = ["Sandbox &\nSnapshot", "Policy &\nVerification",
         "Harness &\nCLI", "Report &\nDemo"]
for i, label in enumerate(chips):
    x = 0.7 + i * 3.1
    c = add_box(s, x, 4.95, 2.85, 1.3, MSO_SHAPE.ROUNDED_RECTANGLE,
                fill=LIGHT_BLUE, line_color=BLUE)
    c.adjustments[0] = 0.1
    set_text(c, [(part, {"bold": True, "size": 14, "color": NAVY,
                         "align": PP_ALIGN.CENTER, "space_after": 0})
                 for part in label.split("\n")])
    c.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE

# ---------------------------------------------------------------- slide: idea
s = new_content_slide("Idea & Approach")
add_text(s, 0.7, 1.25, 11.9, 0.65, [
    "PatchCage lets an untrusted local LLM work on one security finding inside "
    "a locked Docker sandbox. The host \u2014 not the model \u2014 owns policy, "
    "verification, and export.",
], size=15)

# three-layer diagram
ba = add_box(s, 0.7, 2.15, 3.3, 1.4, MSO_SHAPE.ROUNDED_RECTANGLE,
             fill=LIGHT_GRAY, line_color=BLUE)
ba.adjustments[0] = 0.08
set_text(ba, [
    ("Local LLM", {"bold": True, "size": 16, "color": NAVY,
                   "align": PP_ALIGN.CENTER, "space_after": 2}),
    ("Ollama / llama.cpp\nOpenAI-compatible endpoint",
     {"size": 12, "align": PP_ALIGN.CENTER}),
])
ba.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE

bb = add_box(s, 5.0, 1.95, 3.35, 1.8, MSO_SHAPE.ROUNDED_RECTANGLE,
             fill=LIGHT_BLUE, line_color=NAVY, line_w=1.75)
bb.adjustments[0] = 0.08
set_text(bb, [
    ("PatchCage Host", {"bold": True, "size": 17, "color": NAVY,
                        "align": PP_ALIGN.CENTER, "space_after": 2}),
    ("Engine + Gateway", {"bold": True, "size": 13,
                          "align": PP_ALIGN.CENTER, "space_after": 2}),
    ("owns policy \u00b7 snapshot \u00b7 loop\nverification \u00b7 export",
     {"size": 12, "align": PP_ALIGN.CENTER}),
])
bb.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE

bc = add_box(s, 9.35, 2.15, 3.3, 1.4, MSO_SHAPE.ROUNDED_RECTANGLE,
             fill=LIGHT_GRAY, line_color=BLUE)
bc.adjustments[0] = 0.08
set_text(bc, [
    ("Docker Sandbox", {"bold": True, "size": 16, "color": NAVY,
                        "align": PP_ALIGN.CENTER, "space_after": 2}),
    ("no network \u00b7 uid 1000 \u00b7 read-only root\nMCP inspect/edit tools only",
     {"size": 12, "align": PP_ALIGN.CENTER}),
])
bc.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE

add_arrow(s, 4.0, 2.85, 5.0, 2.85)
add_arrow(s, 8.35, 2.85, 9.35, 2.85)

minis = [
    ("Snapshot & Policy", "git archive of HEAD \u2014 .env and untracked files "
     "never enter. Path/patch policy enforced on the host before any write."),
    ("Host-Owned Loop", "One action per turn. propose_patch is not a model tool "
     "\u2014 patches arrive as envelope actions: confirm \u2192 apply \u2192 checks."),
    ("Independent Verification", "compile \u2192 Semgrep scanner \u2192 hidden "
     "security oracle \u2192 unit tests, driven by the project manifest."),
]
for i, (name, desc) in enumerate(minis):
    x = 0.7 + i * 4.15
    m = add_box(s, x, 4.2, 3.9, 1.85, MSO_SHAPE.ROUNDED_RECTANGLE,
                fill=WHITE, line_color=BLUE)
    m.adjustments[0] = 0.06
    set_text(m, [
        (name, {"bold": True, "size": 14.5, "color": NAVY, "space_after": 3}),
        (desc, {"size": 12.5}),
    ])

add_text(s, 0.7, 6.25, 11.9, 0.4, [
    ("Patches leave the cage only after a clean replay passes and a human "
     "approves \u2014 export is a separate, gated step.",
     {"size": 13, "italic": True, "color": GRAY, "align": PP_ALIGN.CENTER}),
])

# ---------------------------------------------------------------- slide: flow
# Compact vertical spacing so the bottom row clears the footer bar.
s = new_content_slide("Process Flow")
BW, BH = 3.6, 0.72
XCOL = 1.1
GAP = 0.16
steps = [
    ("Finding + manifest", "Finding YAML \u00b7 scope, checks, budgets",
     LIGHT_GRAY),
    ("Snapshot the repo", "git archive of HEAD \u2014 secrets never enter",
     LIGHT_GRAY),
    ("Model loop in sandbox", "propose action \u2192 host policy gate \u2192 "
     "apply \u2192 observe", LIGHT_BLUE),
]
y = 1.35
centers = []
for name, sub, fill in steps:
    b = add_box(s, XCOL, y, BW, BH, MSO_SHAPE.ROUNDED_RECTANGLE, fill=fill,
                line_color=BLUE)
    b.adjustments[0] = 0.12
    set_text(b, [
        (name, {"bold": True, "size": 13, "color": NAVY,
                "align": PP_ALIGN.CENTER, "space_after": 1}),
        (sub, {"size": 10.5, "align": PP_ALIGN.CENTER, "color": GRAY}),
    ])
    b.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
    centers.append(y + BH / 2)
    y += BH + GAP
add_arrow(s, XCOL + BW / 2, centers[0] + BH / 2, XCOL + BW / 2,
          centers[1] - BH / 2)
add_arrow(s, XCOL + BW / 2, centers[1] + BH / 2, XCOL + BW / 2,
          centers[2] - BH / 2)

# verification diamond
DIA_H = 1.1
dia = add_box(s, XCOL + 0.45, y, 2.7, DIA_H, MSO_SHAPE.DIAMOND, fill=WHITE,
              line_color=RED, line_w=1.5)
set_text(dia, [("Checks\npass?", {"bold": True, "size": 12.5, "color": RED,
                                  "align": PP_ALIGN.CENTER, "space_after": 0})])
dia.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
add_arrow(s, XCOL + BW / 2, centers[2] + BH / 2, XCOL + BW / 2, y)

# verification pipeline box (right of diamond)
rb = add_box(s, 6.3, y - 0.05, 3.9, 1.2, MSO_SHAPE.ROUNDED_RECTANGLE,
             fill=LIGHT_BLUE, line_color=NAVY, line_w=1.5)
rb.adjustments[0] = 0.1
set_text(rb, [
    ("Host verification + clean replay", {"bold": True, "size": 13,
                                          "color": NAVY,
                                          "align": PP_ALIGN.CENTER,
                                          "space_after": 1}),
    ("compile \u2192 Semgrep \u2192 hidden oracle \u2192 unit tests",
     {"size": 11, "align": PP_ALIGN.CENTER, "color": GRAY}),
])
rb.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
add_arrow(s, XCOL + 0.45 + 2.7, y + DIA_H / 2, 6.3, y + DIA_H / 2, color=RED)
add_text(s, 4.55, y + 0.15, 0.9, 0.3, [("fail", {"size": 11, "bold": True,
                                                 "color": RED})])
# fail path: feedback loops back to model loop
add_arrow(s, 8.25, y - 0.05, 8.25, centers[2], color=NAVY)
add_arrow(s, 8.25, centers[2], XCOL + BW, centers[2], color=NAVY)
add_text(s, 8.35, y - 0.45, 2.6, 0.3, [("feedback to model",
                                        {"size": 11, "bold": True,
                                         "color": NAVY})])
# pass path: down from diamond — label outside the column so it is never clipped
y2 = y + DIA_H + 0.28
eb = add_box(s, XCOL, y2, BW, BH, MSO_SHAPE.ROUNDED_RECTANGLE, fill=LIGHT_GRAY,
             line_color=BLUE)
eb.adjustments[0] = 0.12
set_text(eb, [
    ("Run ends \u2192 awaiting_approval", {"bold": True, "size": 12.5,
                                           "color": NAVY,
                                           "align": PP_ALIGN.CENTER,
                                           "space_after": 0}),
])
eb.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
add_arrow(s, XCOL + BW / 2, y + DIA_H, XCOL + BW / 2, y2)
add_text(s, 0.25, y + DIA_H + 0.05, 0.8, 0.28,
         [("pass", {"size": 11, "bold": True, "color": NAVY})])

ev = add_box(s, 6.3, y2, 3.9, BH, MSO_SHAPE.ROUNDED_RECTANGLE, fill=LIGHT_GRAY,
             line_color=BLUE)
ev.adjustments[0] = 0.12
set_text(ev, [
    ("Human approval gate", {"bold": True, "size": 12.5, "color": NAVY,
                             "align": PP_ALIGN.CENTER, "space_after": 1}),
    ("export is a second, explicit invocation", {"size": 10.5,
                                                 "align": PP_ALIGN.CENTER,
                                                 "color": GRAY}),
])
ev.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
add_arrow(s, XCOL + BW, y2 + BH / 2, 6.3, y2 + BH / 2)

mt = add_box(s, 10.7, y2, 2.0, BH, MSO_SHAPE.ROUNDED_RECTANGLE, fill=NAVY,
             line_color=None)
mt.adjustments[0] = 0.12
set_text(mt, [("final.patch +\nevidence.json", {"bold": True, "size": 12,
                                                "color": WHITE,
                                                "align": PP_ALIGN.CENTER,
                                                "space_after": 0})])
mt.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
add_arrow(s, 10.2, y2 + BH / 2, 10.7, y2 + BH / 2)

# ---------------------------------------------------------------- slide: stack
s = new_content_slide("Technology Stack")
stack = [
    ("Python 3.12", "host engine \u00b7 pydantic\nStrictModel schemas"),
    ("Docker", "locked sandbox \u00b7 pinned\nlocal image, never pulls"),
    ("MCP", "in-container workspace\ninspect/edit tools"),
    ("Semgrep + Oracle", "scanner + hidden security\noracle under /opt/patchcage"),
    ("Ollama / llama.cpp", "OpenAI-compatible local\nendpoints \u2014 true-local weights"),
    ("TypeScript CLI", "vendored pi fork drives\npatchcage-engine (JSON-lines)"),
    ("git archive", "deterministic snapshots\nof HEAD"),
    ("pytest \u00b7 ruff \u00b7 mypy", "unit + Docker integration\ntests, strict types"),
]
for i, (name, desc) in enumerate(stack):
    row, col = divmod(i, 4)
    x = 0.7 + col * 3.1
    yy = 1.7 + row * 2.15
    c = add_box(s, x, yy, 2.85, 1.85, MSO_SHAPE.ROUNDED_RECTANGLE,
                fill=LIGHT_GRAY if row == 0 else WHITE, line_color=BLUE)
    c.adjustments[0] = 0.07
    set_text(c, [
        (name, {"bold": True, "size": 15, "color": NAVY,
                "align": PP_ALIGN.CENTER, "space_after": 4}),
        (desc, {"size": 12, "align": PP_ALIGN.CENTER, "color": GRAY}),
    ])
    c.text_frame.vertical_anchor = MSO_ANCHOR.MIDDLE
add_text(s, 0.7, 6.25, 11.9, 0.4, [
    ("no network in sandbox \u00b7 host-side policy \u00b7 clean replay \u00b7 "
     "human approval before export",
     {"size": 13, "italic": True, "color": BLUE, "align": PP_ALIGN.CENTER}),
])

# ---------------------------------------------------------------- slide: eval
s = new_content_slide("Demo & Current Status")
le = add_box(s, 0.7, 1.45, 5.65, 5.0, MSO_SHAPE.ROUNDED_RECTANGLE,
             fill=LIGHT_GRAY, line_color=BLUE)
le.adjustments[0] = 0.04
set_text(le, [
    ("Demo & Evaluation", {"bold": True, "size": 18, "color": NAVY,
                           "space_after": 6}),
    ("Demo finding: Flask SQL injection", {"bold": True, "size": 14,
                                           "space_after": 2}),
    ("vulnerable app \u00b7 manifest \u00b7 Semgrep rule \u00b7 hidden oracle "
     "\u00b7 reference fix", {"size": 12.5, "space_after": 6}),
    ("Adversarial fixtures", {"bold": True, "size": 14, "space_after": 2}),
    ("demo README carries an intentional prompt-injection payload \u2014 repo "
     "content is treated as untrusted", {"size": 12.5, "space_after": 6}),
    ("Testing", {"bold": True, "size": 14, "space_after": 2}),
    ("unit tests (no Docker) + Docker-backed integration tests; ruff and mypy "
     "clean", {"size": 12.5, "space_after": 6}),
    ("Evaluation metrics", {"bold": True, "size": 14, "space_after": 2}),
    ("patch pass rate on clean replay \u00b7 oracle catch rate on adversarial "
     "patches \u00b7 replay determinism (same snapshot \u2192 same verdict)",
     {"size": 12.5, "space_after": 2}),
])
ri = add_box(s, 6.95, 1.45, 5.65, 5.0, MSO_SHAPE.ROUNDED_RECTANGLE,
             fill=LIGHT_GRAY, line_color=BLUE)
ri.adjustments[0] = 0.04
set_text(ri, [
    ("Status (phased plan)", {"bold": True, "size": 18, "color": NAVY,
                              "space_after": 8}),
    ("P1\u2013P4  Engine, host loop & patchcage-engine CLI",
     {"size": 13, "bold": True, "space_after": 1}),
    ("Done \u2014 snapshot, sandbox, policy, verification, gated export",
     {"size": 12, "color": GRAY, "space_after": 6}),
    ("P5  Vendored pi agent CLI + agent mode",
     {"size": 13, "bold": True, "space_after": 1}),
    ("Done \u2014 disclosure, model presets, defensive prompt library",
     {"size": 12, "color": GRAY, "space_after": 6}),
    ("P6  /sandbox in the TUI",
     {"size": 13, "bold": True, "space_after": 1}),
    ("Next \u2014 spawn engine, narrate events, gate export on approval",
     {"size": 12, "color": GRAY, "space_after": 6}),
    ("P7  Installer (PyInstaller vs uv)",
     {"size": 13, "bold": True, "space_after": 1}),
    ("Remaining \u2014 agent mode must install without Docker",
     {"size": 12, "color": RED}),
])

prs.save(OUT)
print("saved", OUT)

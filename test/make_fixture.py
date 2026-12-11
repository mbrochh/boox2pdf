#!/usr/bin/env python3
"""Build a synthetic .ksync folder in the layout the BOOX Notes Sync plugin
reads (Couchbase Lite notes database + document/ + point/), to test boox2pdf
without a tablet. Background locations for templates and imported PDFs are
guesses (see src/backgrounds.ts); real data may differ.

Usage: make_fixture.py OUTDIR
"""
import json, math, os, random, shutil, sqlite3, struct, subprocess, sys, zipfile, io

out = sys.argv[1]
shutil.rmtree(out, ignore_errors=True)
K = os.path.join(out, ".ksync")
random.seed(7)

# ---------- Fleece encoder (just enough for flat records) ----------
def fleece(root):
    buf = bytearray()
    def pad():
        if len(buf) % 2: buf.append(0)
    def inline_or_pos(v):
        if v is None: return ("i", b"\x30\x00")
        if v is True: return ("i", b"\x38\x00")
        if v is False: return ("i", b"\x34\x00")
        if isinstance(v, int) and -2048 <= v <= 2047:
            u = v & 0xfff; return ("i", bytes([(u >> 8) & 0x0f, u & 0xff]))
        pad(); pos = len(buf)
        if isinstance(v, int):
            b = v.to_bytes(8, "little", signed=True); buf.extend(bytes([0x10 | 7]) + b)
        elif isinstance(v, float):
            buf.extend(b"\x28\x00" + struct.pack("<d", v))
        elif isinstance(v, str):
            b = v.encode()
            if len(b) < 15: buf.append(0x40 | len(b))
            else:
                buf.append(0x4f); n = len(b)
                while True:
                    c = n & 0x7f; n >>= 7
                    buf.append(c | (0x80 if n else 0))
                    if not n: break
            buf.extend(b)
        elif isinstance(v, (list, dict)):
            items = list(v.items()) if isinstance(v, dict) else [(None, x) for x in v]
            refs = []
            for k, x in items:
                if k is not None: refs.append(inline_or_pos(k))
                refs.append(inline_or_pos(x))
            pad(); pos = len(buf)
            tag = 0x70 if isinstance(v, dict) else 0x60
            buf.extend(bytes([tag | ((len(items) >> 8) & 7), len(items) & 0xff]))
            for r in refs:
                slot = len(buf)
                if r[0] == "i": buf.extend(r[1])
                else: buf.extend(struct.pack(">H", 0x8000 | ((slot - r[1]) // 2)))
            return ("p", pos)
        else: raise TypeError(v)
        pad(); return ("p", pos)
    r = inline_or_pos(root); pad()
    slot = len(buf); buf.extend(struct.pack(">H", 0x8000 | ((slot - r[1]) // 2)))
    return bytes(buf)

# ---------- protobuf helpers ----------
def varint(n):
    out = bytearray()
    while True:
        c = n & 0x7f; n >>= 7; out.append(c | (0x80 if n else 0))
        if not n: return bytes(out)
def pb_str(f, s): b = s.encode() if isinstance(s, str) else s; return varint(f << 3 | 2) + varint(len(b)) + b
def pb_int(f, n): return varint(f << 3) + varint(n)
def pb_f32(f, x): return varint(f << 3 | 5) + struct.pack("<f", x)

def uid(): return "%08x-%04x-%04x-%04x-%012x" % tuple(random.getrandbits(b) for b in (32, 16, 16, 16, 48))

# ---------- strokes ----------
def handwriting_line(x0, y, width, rng):
    """A line of 'words': loopy strokes with varying pressure."""
    strokes, x = [], x0
    while x < x0 + width - 120:
        wlen = rng.uniform(60, 220); pts = []
        n = int(wlen / 2.2)
        for i in range(n):
            t = i / n
            px = x + t * wlen + 9 * math.sin(t * 40)
            py = y - 18 * abs(math.sin(t * 20 + rng.random() * 0.3)) + 6 * math.cos(t * 13)
            pr = int(1200 + 2600 * math.sin(math.pi * t) ** 0.7 * rng.uniform(0.85, 1))
            pts.append((px, py, pr, 40 + int(8 * math.sin(t * 3)) & 255, 25))
        strokes.append(pts); x += wlen + rng.uniform(25, 45)
    return strokes

def write_page(nb, page, strokes):
    """strokes: list of (points, pen, thickness, argb)."""
    doc = uid()
    pdir = os.path.join(K, "point", nb, page); os.makedirs(pdir, exist_ok=True)
    body = bytearray(struct.pack(">I", 1) + page.encode().ljust(36) + doc.encode().ljust(36))
    index = bytearray(); shapes = bytearray(); ts = 1765000000000
    for i, (pts, pen, th, argb) in enumerate(strokes):
        sid = uid(); off = len(body)
        body += b"\0\0\0\0"
        for (x, y, p, tx, ty) in pts: body += struct.pack(">ffBBHI", x, y, tx & 255, ty & 255, p, 8)
        index += sid.encode().ljust(36) + struct.pack(">II", off, len(body) - off)
        shapes += pb_str(1, pb_str(1, sid) + pb_int(3, ts + i) + pb_int(4, argb) + pb_f32(5, th) + pb_int(12, pen))
    idx = len(body); body += index + struct.pack(">I", idx)
    open(os.path.join(pdir, f"{page}#{doc}#points"), "wb").write(body)
    sdir = os.path.join(K, "document", nb, "shape"); os.makedirs(sdir, exist_ok=True)
    z = io.BytesIO()
    with zipfile.ZipFile(z, "w") as zf: zf.writestr("shape.pb", bytes(shapes))
    open(os.path.join(sdir, f"{page}#{uid()}#{ts}.zip"), "wb").write(z.getvalue())

def write_page_model(nb, page, w=1860, h=2480):
    d = os.path.join(K, "document", nb, "pageModel", "pb"); os.makedirs(d, exist_ok=True)
    open(os.path.join(d, page), "wb").write(pb_str(1, page) + pb_str(7, json.dumps({"left": 0, "top": 0, "right": w, "bottom": h})))

def write_template(nb, page, name, spacing):
    d = os.path.join(K, "document", nb, "template", "json"); os.makedirs(d, exist_ok=True)
    json.dump({"layoutType": "LayoutResVector", "properties": {"resourceAttr": {"resName": f"template/{name}"}, "spacing": spacing,
               "shaderRect": {"left": 0, "right": 1860, "top": 0, "bottom": 2480}}}, open(os.path.join(d, f"{page}.template_json"), "w"))

BLACK, BLUE, RED, YELLOW = 0xff000000, 0xff1f4fd8, 0xffd02020, 0xffffe14d
rng = random.Random(3)
records = []
folder = uid()
records.append({"uniqueId": folder, "title": "School", "type": 0, "status": 1})

# Notebook 1: mixed pens, lined + grid templates
nb1, p1, p2 = uid(), uid(), uid()
s1 = []
for li, y in enumerate(range(200, 1400, 68)):
    pen, th, col = [(2, 3.0, BLACK), (5, 4.0, BLUE), (21, 3.0, BLACK)][li % 3]
    s1 += [(pts, pen, th, col) for pts in handwriting_line(120, y, 1600, rng)]
s1.append(([(150 + i * 6, 470, 3000, 0, 25) for i in range(200)], 15, 28.0, YELLOW))  # highlighter
cal = [(300 + i * 4, 1600 + 120 * math.sin(i / 25), 2500 + int(1200 * math.sin(i / 40)), (i // 3) & 255, 25) for i in range(300)]
s1.append((cal, 60, 14.0, BLACK)); s1.append(([(x, y + 250, p, tx, ty) for (x, y, p, tx, ty) in cal], 61, 14.0, RED))
write_page(nb1, p1, s1); write_page_model(nb1, p1); write_template(nb1, p1, "ic_horizontal_line_24", 68)
s2 = [(pts, 5, 4.0, BLACK) for y in range(300, 2300, 90) for pts in handwriting_line(150, y, 1500, rng)]
write_page(nb1, p2, s2); write_page_model(nb1, p2); write_template(nb1, p2, "ic_grid_24", 68)
records.append({"uniqueId": nb1, "title": "Lecture notes", "type": 1, "status": 1, "parentUniqueId": folder,
                "pageNameList": {"pageNameList": [p1, p2]}, "updatedAt": 1765300000000})

# Notebook 2: imported PDF stored as a resource, referenced by resId
nb2, q1, q2 = uid(), uid(), uid()
res = "res-" + uid()
rdir = os.path.join(K, "document", nb2, "resource", "pb"); os.makedirs(rdir)
pdf_path = os.path.join(rdir, f"{res}#1765000000000")
here = os.path.dirname(os.path.abspath(__file__))
subprocess.run(["node", os.path.join(here, "make_pdf.mjs"), pdf_path, "Imported slides"], check=True)
write_page(nb2, q1, [(pts, 2, 3.0, RED) for pts in handwriting_line(200, 900, 1000, rng)])
write_page_model(nb2, q1); write_page_model(nb2, q2)  # page 2: no ink at all
write_page(nb2, q2, [])
records.append({"uniqueId": nb2, "title": "Slides with notes", "type": 1, "status": 1, "pageNameList": {"pageNameList": [q1, q2]},
                "updatedAt": 1765200000000,
                "noteBackground": json.dumps({"useDocBKGround": True, "docBKGround": {"type": 1, "resId": res}, "pageBKGroundMap": {}})})

# Notebook 3: PDF only referenced by file name; found through --pdf-dir
nb3, r1 = uid(), uid()
os.makedirs(os.path.join(out, "pdfs"), exist_ok=True)
subprocess.run(["node", os.path.join(here, "make_pdf.mjs"), os.path.join(out, "pdfs", "Smith 2024.pdf"), "Smith 2024"], check=True)
write_page(nb3, r1, [(pts, 5, 3.0, BLUE) for pts in handwriting_line(200, 600, 900, rng)]); write_page_model(nb3, r1)
records.append({"uniqueId": nb3, "title": "Smith 2024 annotations", "type": 1, "status": 1, "pageNameList": {"pageNameList": [r1]},
                "updatedAt": 1765100000000, "docPath": "/storage/emulated/0/Books/Smith 2024.pdf"})

# Notebook 4: dense page for speed and size, dot template
nb4, d1 = uid(), uid()
dense = [(pts, 5, 3.5, BLACK) for y in range(120, 2440, 34) for pts in handwriting_line(60, y, 1760, rng)]
write_page(nb4, d1, dense); write_page_model(nb4, d1); write_template(nb4, d1, "new_scribble_back_ground_grid_point", 68)
records.append({"uniqueId": nb4, "title": "Dense page", "type": 1, "status": 1, "pageNameList": {"pageNameList": [d1]}, "updatedAt": 1765000000000})

# Couchbase Lite database (signed-out naming: share_user)
ddir = os.path.join(K, "couch", "share_user-NOTE_TREE.cblite2"); os.makedirs(ddir)
db = sqlite3.connect(os.path.join(ddir, "db.sqlite3"))
db.execute("CREATE TABLE kv_default (key TEXT, sequence INTEGER, flags INTEGER, version BLOB, body BLOB)")
for i, r in enumerate(records):
    db.execute("INSERT INTO kv_default VALUES (?,?,?,?,?)", (r["uniqueId"], i + 1, 0, b"", fleece(r)))
db.commit(); db.close()
print(f"fixture: {len(records) - 1} notebooks, {sum(len(x) for x in (s1, s2, dense))} strokes in {K}")

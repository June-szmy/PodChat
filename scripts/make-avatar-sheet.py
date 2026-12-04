# 把 9 张缩略图拼成一张 3x3 对照图，检查裁剪质量
#
# Created by Zhili
# Executive Produced by June
import json
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
DST = ROOT / "assets" / "avatars"
OUT = ROOT / "tmp" / "avatar-sheet.png"

files = sorted(DST.glob("preset-*.thumb.webp"))
CELL = 200
COLS = 3
ROWS = (len(files) + COLS - 1) // COLS
sheet = Image.new("RGB", (COLS * CELL, ROWS * CELL), "white")
for i, f in enumerate(files):
    im = Image.open(f).convert("RGB")
    sheet.paste(im, ((i % COLS) * CELL, (i // COLS) * CELL))
sheet.save(OUT, "PNG")
print(f"{OUT}  {sheet.size}  {len(files)} 张")
print(", ".join(f.stem.replace("preset-", "").replace(".thumb", "") for f in files))

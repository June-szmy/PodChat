# 把 avatar/ 里的原图压成 200x200 WebP 缩略图，落到 assets/avatars/
# 原图 1254x1254 PNG（每张 ~1.9MB，共 16MB）不进分发；缩略图每张 ~8KB
#
# Created by Zhili
# Executive Produced by June
import os
import json
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "avatar"
DST = ROOT / "assets" / "avatars"
SIZE = 200

DST.mkdir(parents=True, exist_ok=True)

manifest = []
for f in sorted(SRC.glob("*.png")):
    slug = f.stem.lower()
    img = Image.open(f).convert("RGBA")
    w, h = img.size
    side = min(w, h)
    left = (w - side) // 2
    top = int((h - side) * 0.28)  # 稍微偏上，脸在中间偏上
    img = img.crop((left, top, left + side, top + side))
    img = img.resize((SIZE, SIZE), Image.LANCZOS)
    out = DST / f"preset-{slug}.thumb.webp"
    img.save(out, "WEBP", quality=88, method=6)
    # 再存一张 64x64 给群成员列表用（省带宽）
    small = img.resize((64, 64), Image.LANCZOS)
    small.save(DST / f"preset-{slug}.sm.webp", "WEBP", quality=85, method=6)
    manifest.append({"slug": slug, "label": f.stem, "file": out.name, "bytes": out.stat().st_size})
    print(f"{f.name:16s} {w}x{h} -> {out.name}  {out.stat().st_size/1024:.1f}KB")

(DST / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
total = sum(m["bytes"] for m in manifest)
print(f"\n共 {len(manifest)} 张，缩略图合计 {total/1024:.1f}KB")

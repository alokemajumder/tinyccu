# /// script
# requires-python = ">=3.11"
# dependencies = ["rasterio>=1.3", "pyproj>=3.6", "numpy>=1.26", "pillow>=10"]
# ///
"""
Ground texture for the realistic map: a Copernicus Sentinel-2 true-colour image of the airport and
its surroundings, resampled onto the map's own metre grid (same projection as build_airport.py).

Source: Sentinel-2 L2A "visual" (TCI) COG from the Earth Search open catalogue (AWS open data).
Licence: Copernicus Sentinel data, free and open; attribution "Contains modified Copernicus
Sentinel data 2026". Reads only the small window it needs, over HTTP range requests.

    uv run scripts/build_ground.py
"""

import json
import math
import sys
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image, ImageEnhance, ImageFilter
from pyproj import Transformer
from rasterio.windows import from_bounds

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = (22.65389, 88.44667)  # must match build_airport.py
M_PER_DEG_LAT = 110_574.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(ORIGIN[0]))

# 28 Jan 2026, tile 45QXF, cloud cover ~0%. Dry season: crisp, little haze.
SCENE = "https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/45/Q/XF/2026/1/S2C_45QXF_20260128_0_L2A/TCI.tif"
YEAR = 2026

# Map extent in metres (x east, y south) around the ARP, with room for the clouds' edge.
X0, X1 = -3400, 2800
Y0, Y1 = -3700, 3300
MPP = 2.5  # output metres per pixel (the source is 10 m; the client smooths further)


def main():
    w = round((X1 - X0) / MPP)
    h = round((Y1 - Y0) / MPP)
    xs = X0 + (np.arange(w) + 0.5) * MPP
    ys = Y0 + (np.arange(h) + 0.5) * MPP
    gx, gy = np.meshgrid(xs, ys)
    lon = ORIGIN[1] + gx / M_PER_DEG_LON
    lat = ORIGIN[0] - gy / M_PER_DEG_LAT

    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif"):
        with rasterio.open(SCENE) as src:
            to_utm = Transformer.from_crs("EPSG:4326", src.crs, always_xy=True)
            ex, ey = to_utm.transform(lon, lat)
            pad = 40
            win = from_bounds(ex.min() - pad, ey.min() - pad, ex.max() + pad, ey.max() + pad, src.transform)
            win = win.round_offsets().round_lengths()
            data = src.read(window=win).astype(np.float32)  # (3, rows, cols)
            wt = src.window_transform(win)
    print(f"read window {data.shape[2]}x{data.shape[1]} px", file=sys.stderr)

    # Map pixel → fractional source pixel, then bilinear sample.
    inv = ~wt
    col, row = inv * (ex, ey)
    col -= 0.5
    row -= 0.5
    c0 = np.clip(np.floor(col).astype(int), 0, data.shape[2] - 2)
    r0 = np.clip(np.floor(row).astype(int), 0, data.shape[1] - 2)
    fc = np.clip(col - c0, 0, 1)[None]
    fr = np.clip(row - r0, 0, 1)[None]
    a = data[:, r0, c0]
    b = data[:, r0, c0 + 1]
    c = data[:, r0 + 1, c0]
    d = data[:, r0 + 1, c0 + 1]
    out = (a * (1 - fc) + b * fc) * (1 - fr) + (c * (1 - fc) + d * fc) * fr

    # Grade: stretch each channel between its 0.5th and 99.5th percentiles, then a gentle gamma.
    for i in range(3):
        lo, hi = np.percentile(out[i], [0.5, 99.5])
        out[i] = np.clip((out[i] - lo) / max(1, hi - lo), 0, 1) ** 0.95 * 255
    img = Image.fromarray(np.moveaxis(out, 0, -1).astype(np.uint8), "RGB")
    img = ImageEnhance.Color(img).enhance(0.9)
    img = img.filter(ImageFilter.GaussianBlur(0.6))

    dst = ROOT / "public/data/ground.webp"
    img.save(dst, "WEBP", quality=78, method=6)
    meta = {"x0": X0, "y0": Y0, "x1": X1, "y1": Y1, "w": w, "h": h,
            "attribution": f"Contains modified Copernicus Sentinel data {YEAR}"}
    (ROOT / "public/data/ground.json").write_text(json.dumps(meta))
    print(dst, f"{w}x{h}", f"{dst.stat().st_size / 1e6:.2f} MB", file=sys.stderr)


if __name__ == "__main__":
    main()

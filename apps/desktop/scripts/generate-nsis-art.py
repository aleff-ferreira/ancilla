#!/usr/bin/env python3
"""Generates high-craft AMAZONIA WORKS 24-bit BMP artwork for the Windows NSIS installer and uninstaller."""

from pathlib import Path
import math
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
NSIS_DIR = ROOT / "src-tauri" / "nsis"

FONT_BOLD = "/usr/share/fonts/truetype/noto/NotoSansDisplay-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf"


def load_font(path: str, size: int) -> ImageFont.FreeTypeFont:
    try:
        return ImageFont.truetype(path, size)
    except OSError:
        return ImageFont.load_default()


def draw_ancilla_mark(canvas: Image.Image, cx: int, cy: int, size: int) -> None:
    """Draws the crisp Ancilla rounded-square emerald mark centered at (cx, cy)."""
    r_box = size // 2
    radius = round(size * 0.235)
    box = [cx - r_box, cy - r_box, cx + r_box, cy + r_box]

    shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle(
        [box[0], box[1] + round(size * 0.06), box[2], box[3] + round(size * 0.08)],
        radius=radius,
        fill=(2, 8, 6, 175),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(round(size * 0.14)))
    canvas.alpha_composite(shadow)

    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle(box, radius=radius, fill=(11, 31, 24, 255))
    d.rounded_rectangle(box, radius=radius, outline=(52, 211, 153, 88), width=max(2, round(size * 0.032)))

    # Lambda chevron (scaled from Logo viewBox 0..32)
    scale = size / 32.0
    x0 = cx - size / 2.0
    y0 = cy - size / 2.0
    pts = [
        (x0 + 8.25 * scale, y0 + 22.5 * scale),
        (x0 + 16.0 * scale, y0 + 8.5 * scale),
        (x0 + 23.75 * scale, y0 + 22.5 * scale),
    ]
    sw = max(3, round(3.5 * scale))
    d.line(pts, fill=(238, 245, 238, 255), width=sw, joint="curve")
    for px, py in pts:
        rr = sw / 2.0
        d.ellipse([px - rr, py - rr, px + rr, py + rr], fill=(238, 245, 238, 255))

    dot_x = x0 + 16.0 * scale
    dot_y = y0 + 18.75 * scale
    dot_r = 2.05 * scale
    d.ellipse([dot_x - dot_r, dot_y - dot_r, dot_x + dot_r, dot_y + dot_r], fill=(52, 211, 153, 255))
    canvas.alpha_composite(layer)


def generate_sidebar() -> None:
    scale = 4
    w, h = 164 * scale, 314 * scale
    img = Image.new("RGBA", (w, h), (7, 20, 16, 255))

    # Vertical deep forest gradient
    grad = Image.new("RGBA", (1, h))
    for y in range(h):
        t = y / (h - 1)
        curve = math.sin(t * math.pi)
        r = round(7 + 8 * curve)
        g = round(19 + 18 * curve)
        b = round(15 + 13 * curve)
        grad.putpixel((0, y), (r, g, b, 255))
    img = grad.resize((w, h), Image.Resampling.BILINEAR)

    # Atmospheric emerald aurora glow around upper-center emblem
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gx, gy = w // 2, round(h * 0.34)
    gd.ellipse([gx - 190 * scale, gy - 130 * scale, gx + 190 * scale, gy + 130 * scale], fill=(20, 118, 86, 95))
    gd.ellipse([gx - 110 * scale, gy - 85 * scale, gx + 110 * scale, gy + 85 * scale], fill=(52, 211, 153, 62))
    glow = glow.filter(ImageFilter.GaussianBlur(36 * scale))
    img.alpha_composite(glow)

    # Crisp subtle contour rings
    arcs = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ad = ImageDraw.Draw(arcs)
    for mult, alpha in [(52, 34), (82, 22), (118, 12)]:
        rad = mult * scale
        ad.ellipse([gx - rad, gy - rad, gx + rad, gy + rad], outline=(110, 231, 183, alpha), width=scale)
    # Right edge divider hairline matching NSIS wizard pane edge
    ad.line([(w - scale, 0), (w - scale, h)], fill=(52, 211, 153, 40), width=scale)
    img.alpha_composite(arcs)

    # Ancilla emblem
    draw_ancilla_mark(img, gx, gy, 56 * scale)

    # Crisp typography
    d = ImageDraw.Draw(img)
    font_title = load_font(FONT_BOLD, 16 * scale)
    font_sub = load_font(FONT_REG, 9 * scale)
    font_brand = load_font(FONT_BOLD, 7 * scale)

    title = "Ancilla"
    tb = d.textbbox((0, 0), title, font=font_title)
    d.text(((w - (tb[2] - tb[0])) / 2, gy + 44 * scale), title, font=font_title, fill=(238, 245, 238, 255))

    subtitle = "Agent Workspace"
    sb = d.textbbox((0, 0), subtitle, font=font_sub)
    d.text(((w - (sb[2] - sb[0])) / 2, gy + 66 * scale), subtitle, font=font_sub, fill=(154, 194, 174, 225))

    # Bottom emerald accent divider + maker wordmark
    rule_w = 28 * scale
    rule_y = h - 38 * scale
    d.rounded_rectangle(
        [(w - rule_w) // 2, rule_y, (w + rule_w) // 2, rule_y + 2 * scale],
        radius=scale,
        fill=(52, 211, 153, 180),
    )
    maker = "AMAZONIA WORKS"
    mb = d.textbbox((0, 0), maker, font=font_brand)
    d.text(((w - (mb[2] - mb[0])) / 2, h - 27 * scale), maker, font=font_brand, fill=(134, 178, 158, 210))

    final_img = img.resize((164, 314), Image.Resampling.LANCZOS).convert("RGB")
    final_img.save(NSIS_DIR / "sidebar.bmp", format="BMP")


def generate_header() -> None:
    scale = 4
    w, h = 150 * scale, 57 * scale
    # Clean crisp white background seamlessly blending into Windows MUI2 white header pane
    img = Image.new("RGBA", (w, h), (255, 255, 255, 255))

    # Subtle right-aligned forest-emerald emblem + brand title inside the 150x57 header box
    d = ImageDraw.Draw(img)
    badge_w, badge_h = 122 * scale, 41 * scale
    bx1 = w - 12 * scale
    bx0 = bx1 - badge_w
    by0 = (h - badge_h) // 2
    by1 = by0 + badge_h

    d.rounded_rectangle([bx0, by0, bx1, by1], radius=9 * scale, fill=(11, 31, 24, 255))
    d.rounded_rectangle([bx0, by0, bx1, by1], radius=9 * scale, outline=(52, 211, 153, 110), width=scale)

    mark_cx = bx0 + 20 * scale
    mark_cy = h // 2
    draw_ancilla_mark(img, mark_cx, mark_cy, 25 * scale)

    font_title = load_font(FONT_BOLD, 12 * scale)
    font_sub = load_font(FONT_REG, 7 * scale)
    d = ImageDraw.Draw(img)
    d.text((bx0 + 38 * scale, by0 + 7 * scale), "Ancilla", font=font_title, fill=(238, 245, 238, 255))
    d.text((bx0 + 38 * scale, by0 + 25 * scale), "AMAZONIA WORKS", font=font_sub, fill=(52, 211, 153, 235))

    final_img = img.resize((150, 57), Image.Resampling.LANCZOS).convert("RGB")
    final_img.save(NSIS_DIR / "header.bmp", format="BMP")


def main() -> None:
    NSIS_DIR.mkdir(parents=True, exist_ok=True)
    generate_sidebar()
    generate_header()
    print("Generated sidebar.bmp (164x314) and header.bmp (150x57) in", NSIS_DIR)


if __name__ == "__main__":
    main()

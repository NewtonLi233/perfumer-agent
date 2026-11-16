"""Draw the installer sidebar and header bitmaps from the Perfumer flower mark.

The bitmaps are stored at twice the Modern UI control size so a DPI-aware
installer scales them down instead of up. Run after changing the mark:
    python desktop/scripts/generate-installer-art.py
"""
import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

BUILD = Path(__file__).resolve().parents[1] / "build"
STORE = 2   # stored pixels per Modern UI pixel
SUPER = 3   # supersampling used while drawing
INK = (29, 29, 31)


def flower_outline(cx, cy, scale):
    """The six-petal outline of build/icon.svg, centred on (cx, cy)."""
    def point(angle, radius):
        radians = math.radians(angle)
        return (cx + scale * radius * math.cos(radians), cy + scale * radius * math.sin(radians))

    start = point(-120, 38)
    outline = [start]
    for petal in range(6):
        angle = -90 + 60 * petal
        a, b, end = point(angle - 28, 112), point(angle + 28, 112), point(angle + 30, 38)
        for step in range(1, 49):
            t = step / 48
            outline.append(tuple(
                (1 - t) ** 3 * start[d] + 3 * (1 - t) ** 2 * t * a[d] + 3 * (1 - t) * t * t * b[d] + t ** 3 * end[d]
                for d in (0, 1)))
        start = end
    return outline


def draw_flower(draw, cx, cy, scale, colour):
    width = max(1, round(11 * scale))
    draw.line(flower_outline(cx, cy, scale), fill=colour, width=width, joint="curve")
    radius = 18 * scale + width / 2
    draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), outline=colour, width=width)


def canvas(width, height, top, bottom):
    """A vertical gradient at drawing resolution."""
    k = STORE * SUPER
    image = Image.new("RGB", (width * k, height * k), top)
    pixels = image.load()
    for y in range(height * k):
        t = y / (height * k - 1)
        row = tuple(round(top[c] + (bottom[c] - top[c]) * t) for c in range(3))
        for x in range(width * k):
            pixels[x, y] = row
    return image, k


def icon_tile(image, k, x, y, size):
    """The white application tile with a soft shadow and the mark inside."""
    shadow = Image.new("RGBA", image.size, (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        (x * k, (y + size * 0.07) * k, (x + size) * k, (y + size * 1.05) * k), size * 0.23 * k, fill=(0, 0, 0, 46))
    shadow = shadow.filter(ImageFilter.GaussianBlur(size * 0.11 * k))
    image.paste(shadow, (0, 0), shadow)
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((x * k, y * k, (x + size) * k, (y + size) * k), size * 0.23 * k,
                           fill="white", outline=(222, 222, 227), width=max(1, round(k * 0.35)))
    draw_flower(draw, (x + size / 2) * k, (y + size / 2) * k, size / 256 * k, INK)


def font(size, k):
    for name in ("seguisb.ttf", "segoeuib.ttf", "arialbd.ttf"):
        try:
            return ImageFont.truetype(name, round(size * k))
        except OSError:
            continue
    return ImageFont.load_default()


def save(image, width, height, name):
    image = image.resize((width * STORE, height * STORE), Image.Resampling.LANCZOS)
    image.save(BUILD / name, "BMP")
    return name


def sidebar():
    image, k = canvas(164, 314, (252, 252, 253), (236, 236, 241))
    draw = ImageDraw.Draw(image)
    # A large, quiet watermark of the mark, cropped by the lower edge.
    draw_flower(draw, 150 * k, 262 * k, 1.42 * k, (229, 229, 235))
    icon_tile(image, k, 20, 28, 52)
    ImageDraw.Draw(image).text((20 * k, 92 * k), "Perfumer", font=font(21, k), fill=INK)
    return save(image, 164, 314, "installerSidebar.bmp")


def header():
    image, k = canvas(150, 57, (255, 255, 255), (255, 255, 255))
    icon_tile(image, k, 150 - 34 - 12, 10, 34)
    return save(image, 150, 57, "installerHeader.bmp")


if __name__ == "__main__":
    print("Generated", sidebar(), "and", header())

"""Draw the original six-petal Perfumer flower as SVG, PNG and Windows ICO."""
import math
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SCALE = 4


def point(angle, radius):
    radians = math.radians(angle)
    return (128 + radius * math.cos(radians), 128 + radius * math.sin(radians))


def pair(value):
    return f"{value[0]:.3f} {value[1]:.3f}"


start = point(-120, 38)
commands = ["M" + pair(start)]
outline = [start]
for petal in range(6):
    angle = -90 + 60 * petal
    control_a = point(angle - 28, 112)
    control_b = point(angle + 28, 112)
    end = point(angle + 30, 38)
    commands.append("C" + " ".join(map(pair, (control_a, control_b, end))))
    for step in range(1, 65):
        t = step / 64
        outline.append(tuple(
            (1-t)**3 * start[d] + 3*(1-t)**2*t * control_a[d]
            + 3*(1-t)*t*t * control_b[d] + t**3 * end[d]
            for d in (0, 1)
        ))
    start = end
commands.append("Z")
flower = " ".join(commands)
svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect x="4" y="4" width="248" height="248" rx="54" fill="#fff" stroke="#e3e3e3" stroke-width="2"/>
  <g fill="none" stroke="#202020" stroke-width="11" stroke-linecap="round" stroke-linejoin="round">
    <path d="{flower}"/>
    <circle cx="128" cy="128" r="18"/>
  </g>
</svg>
'''
build = ROOT / "build"
(build / "icon.svg").write_text(svg, encoding="utf-8")

image = Image.new("RGBA", (256*SCALE, 256*SCALE), (0, 0, 0, 0))
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((4*SCALE, 4*SCALE, 252*SCALE, 252*SCALE), 54*SCALE,
                       fill="white", outline="#e3e3e3", width=2*SCALE)
draw.line([(round(x*SCALE), round(y*SCALE)) for x, y in outline],
          fill="#202020", width=11*SCALE, joint="curve")
draw.ellipse((104.5*SCALE, 104.5*SCALE, 151.5*SCALE, 151.5*SCALE), outline="#202020", width=11*SCALE)
image = image.resize((256, 256), Image.Resampling.LANCZOS)
image.save(build / "icon.png")
image.save(build / "icon.ico", sizes=[(n, n) for n in (16, 20, 24, 32, 40, 48, 64, 128, 256)])

# The preload cannot load local files in the HTTP workspace renderer. Embed the
# same vector in its trusted native title bar, without the rounded-square tile.
preload = ROOT / "preload.cjs"
text = preload.read_text(encoding="utf-8")
begin = text.index("  brand.innerHTML=")
end = text.index("\n", begin)
mark = f'<svg viewBox="0 0 256 256" aria-hidden="true"><path d="{flower}"/><circle cx="128" cy="128" r="18"/></svg><span>Perfumer</span>'
text = text[:begin] + "  brand.innerHTML='" + mark + "';" + text[end:]
preload.write_text(text, encoding="utf-8")
print("Generated matching flower icons and title-bar mark.")

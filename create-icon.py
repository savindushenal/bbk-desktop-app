"""Generate resources/icon.ico (16-256 px) and resources/icon.png (512 px) for the BBK app."""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

RESOURCES = Path(__file__).resolve().parent / "resources"
SIZE = 1024
BG_TOP = (30, 41, 59)
BG_BOTTOM = (15, 23, 42)
ACCENT = (249, 115, 22)
TEXT = (255, 255, 255)
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\seguibl.ttf",
    r"C:\Windows\Fonts\arialbd.ttf",
]


def load_font(px: int) -> ImageFont.FreeTypeFont:
    for candidate in FONT_CANDIDATES:
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, px)
    return ImageFont.load_default(px)


def draw_icon() -> Image.Image:
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

    gradient = Image.new("RGBA", (SIZE, SIZE))
    gdraw = ImageDraw.Draw(gradient)
    for y in range(SIZE):
        t = y / (SIZE - 1)
        color = tuple(round(a + (b - a) * t) for a, b in zip(BG_TOP, BG_BOTTOM))
        gdraw.line([(0, y), (SIZE, y)], fill=color + (255,))

    margin = 40
    radius = 200
    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [margin, margin, SIZE - margin, SIZE - margin], radius=radius, fill=255
    )
    img.paste(gradient, (0, 0), mask)

    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(
        [margin, margin, SIZE - margin, SIZE - margin],
        radius=radius,
        outline=ACCENT,
        width=36,
    )

    font = load_font(400)
    text = "BBK"
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    tw, th = right - left, bottom - top
    tx = (SIZE - tw) / 2 - left
    ty = (SIZE - th) / 2 - top - 60
    draw.text((tx, ty), text, font=font, fill=TEXT)

    bar_w, bar_h = 420, 56
    bar_y = ty + top + th + 90
    draw.rounded_rectangle(
        [(SIZE - bar_w) / 2, bar_y, (SIZE + bar_w) / 2, bar_y + bar_h],
        radius=bar_h / 2,
        fill=ACCENT,
    )
    return img


def main() -> None:
    RESOURCES.mkdir(exist_ok=True)
    icon = draw_icon()
    icon.resize((512, 512), Image.LANCZOS).save(RESOURCES / "icon.png")
    icon.resize((256, 256), Image.LANCZOS).save(
        RESOURCES / "icon.ico",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print(f"Wrote {RESOURCES / 'icon.ico'} and {RESOURCES / 'icon.png'}")


if __name__ == "__main__":
    main()

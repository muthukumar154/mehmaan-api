"""Altered copies of product photos, the way customers send them.

    python tools/make_eval_set.py <photos-dir> <out-dir>

Each `<CODE>__<n>.jpg` in <photos-dir> becomes several files in
<out-dir>/altered, named `<CODE>__<n>__<how>.jpg`: a crop, a small copy,
a heavily recompressed one, a slight turn, a screenshot (phone frame and
caption bars), and a mirrored one. Deterministic: the same input gives
the same output.
"""

import io
import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps


def crop(image: Image.Image, rng: random.Random) -> Image.Image:
    w, h = image.size
    keep = rng.uniform(0.7, 0.85)
    cw, ch = int(w * keep), int(h * keep)
    x, y = rng.randint(0, w - cw), rng.randint(0, h - ch)
    return image.crop((x, y, x + cw, y + ch))


def small(image: Image.Image, _rng: random.Random) -> Image.Image:
    image = image.copy()
    image.thumbnail((240, 240))
    return image


def recompress(image: Image.Image, _rng: random.Random) -> Image.Image:
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=18)
    return Image.open(io.BytesIO(buffer.getvalue())).convert("RGB")


def turn(image: Image.Image, rng: random.Random) -> Image.Image:
    angle = rng.choice([-1, 1]) * rng.uniform(5, 10)
    return image.rotate(angle, expand=True, fillcolor=(255, 255, 255))


def screenshot(image: Image.Image, _rng: random.Random) -> Image.Image:
    """A phone screenshot of the post: dark bars above and below, text lines."""
    w, h = image.size
    width = 720
    shown = image.resize((width, int(h * width / w)))
    frame = Image.new("RGB", (width, shown.height + 420), (18, 18, 18))
    frame.paste(shown, (0, 180))
    draw = ImageDraw.Draw(frame)
    draw.ellipse((24, 60, 104, 140), fill=(90, 90, 90))
    draw.rectangle((124, 80, 420, 104), fill=(200, 200, 200))
    for row in range(3):
        top = shown.height + 220 + row * 50
        draw.rectangle((24, top, 24 + 600 - row * 140, top + 22), fill=(170, 170, 170))
    return frame


def mirror(image: Image.Image, _rng: random.Random) -> Image.Image:
    return ImageOps.mirror(image)


CHANGES = {
    "crop": crop,
    "small": small,
    "recompress": recompress,
    "turn": turn,
    "screenshot": screenshot,
    "mirror": mirror,
}


def main(source: Path, out: Path) -> None:
    altered = out / "altered"
    altered.mkdir(parents=True, exist_ok=True)
    count = 0
    for path in sorted(source.iterdir()):
        if path.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
            continue
        rng = random.Random(path.name)
        image = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
        for name, change in CHANGES.items():
            change(image, rng).save(altered / f"{path.stem}__{name}.jpg", "JPEG", quality=85)
            count += 1
    print(f"{count} altered photos in {altered}")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))

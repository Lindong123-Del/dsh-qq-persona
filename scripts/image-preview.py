"""Bounded local previews for still images and animated reaction images."""

import io
import warnings
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps, ImageSequence


def build_preview(path: Path) -> tuple[dict, bytes]:
    """Validate an image and build a small PNG preview without changing it.

    Args:
        path: Local path to the original inbound image.

    Returns:
        Image metadata and encoded PNG bytes. Animation uses up to three frames
        from the first sixty decoded frames; the original remains untouched.

    Raises:
        ValueError: The image format, file size or dimensions exceed limits.
    """
    if path.stat().st_size > 5 * 1024 * 1024:
        raise ValueError("image-too-large")
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(path) as source:
            if source.format not in {"PNG", "JPEG", "GIF", "WEBP"}:
                raise ValueError("unsupported-image")
            width, height = source.size
            if width * height > 16_000_000 or max(width, height) > 16_384:
                raise ValueError("image-dimensions")
            animated = bool(getattr(source, "is_animated", False))
            metadata = {
                "format": source.format,
                "width": width,
                "height": height,
                "animated": animated,
            }
            if animated:
                frames = []
                frame_limit = min(60, max(3, 64_000_000 // (width * height)))
                for index, frame in enumerate(ImageSequence.Iterator(source)):
                    if index >= frame_limit:
                        break
                    image = frame.convert("RGBA")
                    image.thumbnail((320, 320))
                    background = Image.new("RGB", (320, 344), "white")
                    background.paste(
                        image,
                        ((320 - image.width) // 2, (320 - image.height) // 2),
                        image,
                    )
                    ImageDraw.Draw(background).text(
                        (8, 326), f"frame {index + 1}", fill="black"
                    )
                    frames.append(background)
                selected = sorted({0, len(frames) // 2, len(frames) - 1})
                preview = Image.new("RGB", (320 * len(selected), 344), "white")
                for column, index in enumerate(selected):
                    preview.paste(frames[index], (320 * column, 0))
                metadata.update(
                    framesSampled=len(selected),
                    frameWindowLimited=len(frames) == frame_limit,
                )
            else:
                preview = ImageOps.exif_transpose(source).convert("RGBA")
                preview.thumbnail((1280, 1280))
                metadata.update(framesSampled=1, frameWindowLimited=False)
            buffer = io.BytesIO()
            preview.save(buffer, format="PNG", optimize=True)
            if buffer.tell() > 5 * 1024 * 1024:
                raise ValueError("preview-too-large")
            return metadata, buffer.getvalue()


if __name__ == "__main__":
    import json
    import sys

    if len(sys.argv) < 3:
        sys.exit(2)
    meta, png_bytes = build_preview(Path(sys.argv[1]))
    Path(sys.argv[2]).write_bytes(png_bytes)
    print(json.dumps({
        "width": meta["width"],
        "height": meta["height"],
        "animated": meta["animated"],
        "frames_sampled": meta["framesSampled"],
    }))

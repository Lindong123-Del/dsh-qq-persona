import importlib.util
import tempfile
import unittest
from pathlib import Path

from PIL import Image, UnidentifiedImageError

source = Path(__file__).parents[1] / "scripts" / "image-preview.py"
spec = importlib.util.spec_from_file_location("dsh_vision_test", source)
vision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vision)


class VisionTests(unittest.TestCase):
    def test_animation_preview_keeps_original(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "reaction.gif"
            frames = [
                Image.new("RGB", (40, 30), color) for color in ("red", "green", "blue")
            ]
            frames[0].save(
                path, save_all=True, append_images=frames[1:], duration=100, loop=0
            )
            original = path.read_bytes()
            metadata, preview = vision.build_preview(path)
            self.assertTrue(metadata["animated"])
            self.assertEqual(metadata["framesSampled"], 3)
            self.assertTrue(preview.startswith(b"\x89PNG"))
            self.assertEqual(original, path.read_bytes())

    def test_static_preview_is_bounded(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "large.png"
            Image.new("RGB", (2000, 1500), "white").save(path)
            metadata, preview = vision.build_preview(path)
            self.assertFalse(metadata["animated"])
            import io

            with Image.open(io.BytesIO(preview)) as image:
                self.assertLessEqual(max(image.size), 1280)

    def test_invalid_image_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fake.png"
            path.write_text("not-an-image", encoding="utf-8")
            with self.assertRaises(UnidentifiedImageError):
                vision.build_preview(path)


if __name__ == "__main__":
    unittest.main()

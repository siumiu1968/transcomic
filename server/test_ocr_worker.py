"""Focused tests for short lettering on tall strips. Uses the OCR environment."""
import unittest
from unittest.mock import Mock

import cv2
import numpy as np

from ocr_worker import _short_words


def strip(count=1):
    image = np.full((1400, 720, 3), 94, np.uint8)
    for i in range(count):
        y = 100 + i * 260
        cv2.ellipse(image, (320, y), (120, 82), 0, 0, 360, (255, 255, 255), -1)
        cv2.putText(image, "GO!", (287, y + 12), cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 0, 0), 2)
    return image


class ShortWords(unittest.TestCase):
    def test_maps_to_original_pixels_and_bounds_crop_attempts(self):
        engine = Mock(return_value=([([[84, 60], [156, 60], [156, 101], [84, 101]], "GO!", .98)], None))
        words = list(_short_words(engine, strip(5), []))
        self.assertEqual(len(words), 3)
        self.assertEqual(engine.call_count, 3)
        self.assertEqual(len({w["line"] for w in words}), 3)
        for index, word in enumerate(words):
            self.assertEqual(word["text"], "GO!")
            self.assertEqual(word["x"], 284)
            self.assertEqual(word["y"], 78 + 260 * index)

    def test_does_not_call_recognizer_on_blank_pages_or_existing_lines(self):
        engine = Mock(side_effect=AssertionError("unexpected crop"))
        for image in [np.full((1300, 720, 3), 255, np.uint8), strip(0), strip()[:900]]:
            self.assertEqual(list(_short_words(engine, image, [])), [])
        self.assertEqual(list(_short_words(engine, strip(), [dict(text="HELLO", confidence=94)])), [])

    def test_rejects_punctuation_watermarks_noise_and_peripheral_letters(self):
        for text, score, left in [("!!", .97, 84), ("READ.COM", .98, 84),
                                  ("OK", .54, 84), ("GO", .99, 3)]:
            engine = Mock(return_value=([([[left, 60], [left + 64, 100]], text, score)], None))
            self.assertEqual(list(_short_words(engine, strip(), [])), [])
            self.assertEqual(engine.call_count, 1)


if __name__ == "__main__":
    unittest.main()

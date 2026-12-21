#!/usr/bin/env python3
"""Persistent JSONL OCR worker. One request and one response per line."""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
from typing import Any, Iterable


def _load_engine(backend: str):
    if backend == "paddleocr":
        from paddleocr import PaddleOCR

        return PaddleOCR(use_angle_cls=True, lang="en", show_log=False)

    try:
        from rapidocr_onnxruntime import RapidOCR
    except ImportError:
        from rapidocr import RapidOCR
    return RapidOCR()


def _flatten_paddle(value: Any) -> Iterable[Any]:
    if not isinstance(value, list):
        return []
    if value and isinstance(value[0], list) and len(value[0]) == 2 and isinstance(value[0][1], (list, tuple)):
        return value
    return [item for group in value if isinstance(group, list) for item in _flatten_paddle(group)]


def _recognise(engine: Any, backend: str, image: Any) -> Iterable[Any]:
    if backend == "paddleocr":
        return _flatten_paddle(engine.ocr(image, cls=True))
    # Manga lettering is already oriented by the text detector. The optional
    # 180-degree classifier flips stylised Latin rows and produces plausible
    # but corrupt text (e.g. IS HE?!, JUST ASSUMED). Keep detected orientation.
    result = engine(image, use_cls=False)
    if hasattr(result, "boxes") and hasattr(result, "txts") and hasattr(result, "scores"):
        boxes = result.boxes if result.boxes is not None else []
        texts = result.txts if result.txts is not None else []
        scores = result.scores if result.scores is not None else []
        return zip(boxes, texts, scores)
    return result[0] or [] if isinstance(result, tuple) else result or []


def _word(item: Any, backend: str, index: int) -> dict[str, Any] | None:
    try:
        box, text, score = (item[0], item[1][0], item[1][1]) if backend == "paddleocr" else item[:3]
        points = [(float(point[0]), float(point[1])) for point in box]
        left = min(point[0] for point in points)
        top = min(point[1] for point in points)
        right = max(point[0] for point in points)
        bottom = max(point[1] for point in points)
        text = str(text).strip()
        if not text or right <= left or bottom <= top:
            return None
        return {
            "x": round(left),
            "y": round(top),
            "width": max(1, round(right - left)),
            "height": max(1, round(bottom - top)),
            "confidence": round(float(score) * 100, 2),
            "line": f"{backend}:{index}",
            "text": text,
            "engine": backend,
        }
    except (IndexError, TypeError, ValueError):
        return None


def _short_words(engine: Any, image: Any, words: list[dict[str, Any]]) -> Iterable[dict[str, Any]]:
    """Recover small centred lettering lost when a tall page was downscaled."""
    import cv2
    import numpy as np

    height, width = image.shape[:2]
    if width < 360 or height < max(1000, width * 1.45) or height * width > 8_500_000:
        return
    if any(w["confidence"] >= 48 and re.search(r"[^\W_]{2}", w["text"])
           and not re.search(r"\.(?:org|net|com|to|ws)\b", w["text"], re.I) for w in words):
        return

    # A white interior has a closed boundary, with holes for the ink. Exclude
    # gutters, panel edges and tiny marks before a bounded local OCR pass.
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    _, labels, stats, _ = cv2.connectedComponentsWithStats((gray > 224).astype(np.uint8), connectivity=4)
    candidates = np.flatnonzero((stats[:, 2] >= width * .075) & (stats[:, 3] >= width * .075))
    attempts = 0
    for i in candidates:
        if not i:
            continue
        x, y, w, h, area = stats[i].tolist()
        if (max(w, h) > min(width * .8, 1000)
                or min(w, h) < max(w, h) * .44 or area < w * h * .48
                or x < 5 or y < 5 or x + w >= width - 5 or y + h >= height - 5):
            continue
        inside = (labels[y:y+h, x:x+w] == i).astype(np.uint8)
        contour, _ = cv2.findContours(inside, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        paper = cv2.drawContours(np.zeros_like(inside), contour, -1, 1, -1)
        ink = paper * (gray[y:y+h, x:x+w] < 162)
        _, _, pieces, _ = cv2.connectedComponentsWithStats(ink)
        marks = pieces[1:]
        letters = np.count_nonzero((marks[:, 4] > 7) & (marks[:, 3] >= 8) & (marks[:, 2] >= 3))
        if not 2 <= letters <= 16:
            continue
        if attempts == 3:
            return
        attempts += 1
        for item in _recognise(engine, "rapidocr", image[y:y+h, x:x+w]):
            word = _word(item, "rapidocr", len(words))
            if not word or word["confidence"] < 90 or not re.fullmatch(
                    r"[A-Za-z]{2,12}[.!?…]*", word["text"]):
                continue
            cx, cy = word["x"] + word["width"] / 2, word["y"] + word["height"] / 2
            if (abs(cx / w - .5) > .18 or abs(cy / h - .5) > .20
                    or not .12 * w <= word["width"] <= .82 * w or word["height"] > .42 * h
                    or not paper[round(cy), round(cx)]):
                continue
            word.update(x=x + word["x"], y=y + word["y"], line=f"rapidocr:bubble:{i}")
            yield word
            break


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", choices=("rapidocr", "paddleocr"), default="rapidocr")
    args = parser.parse_args()

    import cv2
    import numpy as np

    engine = _load_engine(args.backend)
    for raw_line in sys.stdin:
        request_id: Any = None
        try:
            request = json.loads(raw_line)
            request_id = request.get("id")
            encoded = request.get("image_base64", "")
            image = cv2.imdecode(np.frombuffer(base64.b64decode(encoded, validate=True), dtype=np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError("invalid image")
            if request.get("effects_only") is True and args.backend == "rapidocr":
                from effects import detect
                response = {"id": request_id, "words": [], "effects": detect(image)}
            else:
                words = [word for index, item in enumerate(_recognise(engine, args.backend, image)) if (word := _word(item, args.backend, index))]
                if args.backend == "rapidocr":
                    words += list(_short_words(engine, image, words))
                response = {"id": request_id, "words": words}
        except Exception as error:
            response = {"id": request_id, "error": f"{type(error).__name__}: {error}", "words": []}
        sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()

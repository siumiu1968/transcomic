"""Optional manga lettering detector. This worker only returns coordinates."""
import hashlib
import os
from pathlib import Path

# chiqui7/yolo11-manga-seg, revision 7f5f5c0464f2eeb57282f16da760eb8828a8716a.
_SHA256 = "d87389af4350954143a216bcfe40fd2ad93312cb136534e6073c9c740d98b646"
_session = None


def _load():
    import onnxruntime as ort

    path = Path(os.environ["TRANSCOMIC_SFX_MODEL"])
    if not path.is_absolute() or not path.is_file() or path.stat().st_size != 41227478:
        raise ValueError("Unexpected manga detector")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != _SHA256:
        raise ValueError("Unexpected manga detector")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    return ort.InferenceSession(data, sess_options=options, providers=["CPUExecutionProvider"])


def _predict(grey, edge):
    import cv2
    import numpy as np

    global _session
    if _session is None:
        _session = _load()
    h, w = grey.shape
    scale = edge / max(w, h)
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    pw, ph = (nw + 31) // 32 * 32, (nh + 31) // 32 * 32
    dx, dy = (pw - nw) // 2, (ph - nh) // 2
    page = np.full((ph, pw), 114, dtype=np.uint8)
    page[dy:dy+nh, dx:dx+nw] = cv2.resize(grey, (nw, nh), interpolation=cv2.INTER_AREA)
    tensor = cv2.dnn.blobFromImage(cv2.cvtColor(page, cv2.COLOR_GRAY2RGB), 1/255.)
    rows = _session.run(["output0"], {"images": tensor})[0][0, :8].T
    # 4:8 are balloon, panel, sound effect and regular text probabilities.
    rows = rows[(rows[:, 6] >= .55) & (rows[:, 6] >= rows[:, 4:8].max(axis=1))]
    for x, y, bw, bh, _, _, score, _ in rows:
        x0 = max(0, round((x - bw/2 - dx) * 1000 / nw))
        y0 = max(0, round((y - bh/2 - dy) * 1000 / nh))
        x1 = min(1000, round((x + bw/2 - dx) * 1000 / nw))
        y1 = min(1000, round((y + bh/2 - dy) * 1000 / nh))
        if x1-x0 >= 30 and y1-y0 >= 17 and (x1-x0)*(y1-y0) < 640000:
            yield (x0, y0, x1-x0, y1-y0), float(score)


def detect(image):
    import cv2
    import numpy as np

    h, w = image.shape[:2]
    if min(h, w) < 96:
        return []
    grey = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    if int(grey.max()) - int(grey.min()) < 25:
        return []
    # Ink and screen tones differ most at different scales on webtoons and printed pages.
    boxes = list(_predict(grey, 736))
    if w / h > .58 and max(w, h) >= 900:
        # Dense print pages often have small distant lettering between panels.
        boxes.extend(_predict(grey, 1344))
    elif not boxes or max(rect[2] * rect[3] for rect, _ in boxes) < 120000:
        boxes.extend(_predict(grey, 1024))
    # Coloured brush strokes against speed lines can disappear in greyscale.
    if not boxes:
        hue, sat, val = cv2.split(cv2.cvtColor(image, cv2.COLOR_BGR2HSV))
        mask = ((hue < 12) | (hue > 166)) & (sat > 160) & (val > 96)
        if .002 < mask.mean() < .15:
            ink = np.full((h, w), 255, dtype=np.uint8)
            _, _, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8))
            for x, y, a, b, n in stats[1:]:
                if n > w*h*.0016 and a < w*.6 and b < h*.6 and min(a, b) > w*.018:
                    ink[y:y+b, x:x+a][mask[y:y+b, x:x+a]] = 0
            if np.any(ink == 0):
                boxes.extend(_predict(ink, 640))
    if not boxes:
        return []
    rects, scores = zip(*boxes)
    keep = cv2.dnn.NMSBoxes(rects, scores, .55, .42)
    return [dict(x=rects[i][0], y=rects[i][1], width=rects[i][2], height=rects[i][3],
                 confidence=round(scores[i]*100)) for i in keep[:8]]

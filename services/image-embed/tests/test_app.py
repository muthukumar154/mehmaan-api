import io
import math
import os

os.environ.setdefault("IMAGE_EMBED_KEY", "test-key")
os.environ["IMAGE_EMBED_LAZY"] = "1"

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

import app as service  # noqa: E402

client = TestClient(service.app)
AUTH = {"Authorization": "Bearer test-key"}


def photo(colour=(30, 60, 140), size=(320, 480), fmt="JPEG") -> bytes:
    image = Image.new("RGB", size, colour)
    for x in range(size[0] // 4, size[0] * 3 // 4):
        for y in range(size[1] // 5, size[1] * 4 // 5, 7):
            image.putpixel((x, y), (220, 200, 90))
    buffer = io.BytesIO()
    image.save(buffer, fmt)
    return buffer.getvalue()


def embed(data: bytes, name="p.jpg"):
    return client.post("/embed", headers=AUTH, files={"file": (name, data)})


def test_health():
    assert client.get("/health").json()["ok"] is True


def test_key_is_required():
    assert client.post("/embed", files={"file": ("p.jpg", photo())}).status_code == 401
    wrong = {"Authorization": "Bearer nope"}
    assert client.post("/embed", headers=wrong, files={"file": ("p.jpg", photo())}).status_code == 401


def test_vector_is_unit_length_and_stable():
    first = embed(photo()).json()
    assert first["model"] == service.MODEL_ID
    vector = first["vector"]
    assert len(vector) == 768
    assert math.isclose(math.sqrt(sum(v * v for v in vector)), 1.0, abs_tol=1e-3)
    again = embed(photo(fmt="PNG"), "p.png").json()["vector"]
    assert sum(a * b for a, b in zip(vector, again)) > 0.98


def test_not_a_photo():
    assert embed(b"%PDF-1.4 not an image", "x.pdf").status_code == 415


def test_batch():
    files = [("files", ("a.jpg", photo())), ("files", ("b.jpg", photo((150, 20, 20))))]
    body = client.post("/embed/batch", headers=AUTH, files=files).json()
    assert len(body["vectors"]) == 2

"""
Photo vectors for shop image search.

One model, loaded once: Marqo-FashionSigLIP, a CLIP model tuned on fashion
photos. A photo in, a unit-length vector out; photos of the same product
land close together, so the API finds a customer's photo among the shop's.

Nothing is stored. Every request needs `Authorization: Bearer $IMAGE_EMBED_KEY`.
"""

from __future__ import annotations

import hmac
import io
import os
import threading
from contextlib import asynccontextmanager
from typing import Annotated

import open_clip
import torch
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from PIL import Image, ImageOps, UnidentifiedImageError

MODEL_NAME = os.environ.get("IMAGE_EMBED_MODEL", "hf-hub:Marqo/marqo-fashionSigLIP")
# The id the API stores next to each vector: a vector from another model is never compared.
MODEL_ID = os.environ.get("IMAGE_EMBED_MODEL_ID", "marqo-fashionSigLIP")
MAX_BYTES = 8 * 1024 * 1024
MAX_BATCH = 16
FORMATS = {"JPEG", "PNG", "WEBP", "MPO"}

torch.set_num_threads(int(os.environ.get("IMAGE_EMBED_THREADS", str(os.cpu_count() or 2))))

_model = None
_preprocess = None
_lock = threading.Lock()


def load() -> None:
    """Loads the model once; later calls do nothing."""
    global _model, _preprocess
    with _lock:
        if _model is None:
            model, _, preprocess = open_clip.create_model_and_transforms(MODEL_NAME)
            model.eval()
            _model, _preprocess = model, preprocess


def read_image(data: bytes) -> Image.Image:
    if not data:
        raise HTTPException(400, "Empty file.")
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "Photo is over 8 MB.")
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except (UnidentifiedImageError, OSError) as error:
        raise HTTPException(415, "Not a JPEG, PNG or WebP photo.") from error
    if image.format not in FORMATS:
        raise HTTPException(415, "Not a JPEG, PNG or WebP photo.")
    # Phone photos carry their rotation as EXIF; transparent PNGs go on white.
    image = ImageOps.exif_transpose(image)
    if image.mode in ("RGBA", "LA", "P"):
        image = image.convert("RGBA")
        background = Image.new("RGBA", image.size, (255, 255, 255, 255))
        image = Image.alpha_composite(background, image)
    return image.convert("RGB")


def embed(images: list[Image.Image]) -> list[list[float]]:
    load()
    batch = torch.stack([_preprocess(image) for image in images])
    with torch.inference_mode():
        vectors = _model.encode_image(batch, normalize=True)
    return [[round(float(value), 6) for value in row] for row in vectors]


def check_key(authorization: Annotated[str | None, Header()] = None) -> None:
    key = os.environ.get("IMAGE_EMBED_KEY", "")
    if not key:
        raise HTTPException(503, "IMAGE_EMBED_KEY is not set on the server.")
    given = (authorization or "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given.encode(), key.encode()):
        raise HTTPException(401, "Wrong key.")


@asynccontextmanager
async def lifespan(_: FastAPI):
    # Load before the first request, so a cold start is not a customer's wait.
    if os.environ.get("IMAGE_EMBED_LAZY") != "1":
        load()
    yield


app = FastAPI(
    title="image-embed", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan
)


@app.get("/health")
def health() -> dict:
    return {"ok": True, "model": MODEL_ID, "loaded": _model is not None}


@app.post("/embed", dependencies=[Depends(check_key)])
async def embed_one(file: UploadFile = File(...)) -> dict:
    image = read_image(await file.read(MAX_BYTES + 1))
    return {"model": MODEL_ID, "vector": embed([image])[0]}


@app.post("/embed/batch", dependencies=[Depends(check_key)])
async def embed_batch(files: list[UploadFile] = File(...)) -> dict:
    if len(files) > MAX_BATCH:
        raise HTTPException(400, f"At most {MAX_BATCH} photos at once.")
    images = [read_image(await file.read(MAX_BYTES + 1)) for file in files]
    return {"model": MODEL_ID, "vectors": embed(images)}

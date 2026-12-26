# Photo vectors for shop image search (Marqo-FashionSigLIP on CPU).
#
#   docker build -t image-embed .
#   docker run -p 8080:8080 -e IMAGE_EMBED_KEY=... image-embed

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/models \
    PIP_NO_CACHE_DIR=1

WORKDIR /app
COPY requirements.txt .
# torch and torchvision come as a matched pair from the CPU index. Left to
# open_clip, torchvision comes from PyPI built for a newer torch, and import
# fails with "operator torchvision::nms does not exist".
RUN pip install --index-url https://download.pytorch.org/whl/cpu \
      torch==2.16.0 torchvision==0.29.2 \
 && pip install -r requirements.txt

# Download the model at build time: start-up never needs the internet.
COPY app.py .
RUN IMAGE_EMBED_LAZY=1 python -c "import app; app.load()"

RUN useradd --uid 10001 --no-create-home embed && chown -R embed /models
USER embed

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health')"
# One worker: the model is loaded once and torch uses every core.
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1"]

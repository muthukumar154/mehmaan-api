# image-embed

Photo vectors for shop image search. A photo in, a 768-number unit vector out,
from [Marqo-FashionSigLIP](https://huggingface.co/Marqo/marqo-fashionSigLIP), a
CLIP model tuned on fashion photos. The API stores one vector per product photo
and compares a customer's photo with them. No photo is stored here.

| Endpoint | |
|---|---|
| `GET /health` | `{ ok, model, loaded }`, no key |
| `POST /embed` | form field `file` (JPEG, PNG or WebP, up to 8 MB) → `{ model, vector }` |
| `POST /embed/batch` | form fields `files` (up to 16) → `{ model, vectors }` |

Every `POST` needs `Authorization: Bearer $IMAGE_EMBED_KEY`.

## Run locally

```bash
python3 -m venv .venv
.venv/bin/pip install --index-url https://download.pytorch.org/whl/cpu torch
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q           # downloads the model the first time
IMAGE_EMBED_KEY=dev .venv/bin/uvicorn app:app --port 8090
```

In the API's `.env`: `IMAGE_EMBED_URL=http://127.0.0.1:8090` and `IMAGE_EMBED_KEY=dev`.

## Run on the VPS

Needs Docker, about 3 GB of memory, and a domain pointed at the server
(ports 80 and 443 open).

```bash
cp .env.example .env      # set IMAGE_EMBED_KEY (e.g. openssl rand -hex 32) and IMAGE_EMBED_DOMAIN
docker compose up -d --build
curl https://$IMAGE_EMBED_DOMAIN/health
```

Then on the API: `IMAGE_EMBED_URL=https://<domain>` and the same
`IMAGE_EMBED_KEY`, and run `pnpm images:backfill --hotel <slug>` once per shop.

A photo takes about 0.1 to 0.3 s on 4 CPU cores.

## Point the API at it

In the API's `.env`:

```
IMAGE_EMBED_URL=https://<your domain>
IMAGE_EMBED_KEY=<the same key as the service>
```

Then, once per database: `pnpm db:indexes` (adds the index for
`product_image_vectors`) and `pnpm images:backfill` (every shop, or
`pnpm images:backfill <slug>`). After that, saving a product keeps its photos
up to date by itself. Without `IMAGE_EMBED_URL` the API works as before:
customers who send a photo are asked for the product code.

## Check how well it finds products

The `shop-photos` eval measures it on a shop's own photos:

```
# A folder with products/<CODE>__<n>.jpg (the shop's photos) and
# unrelated/*.jpg (things the shop does not sell). Then:
.venv/bin/python -I tools/make_eval_set.py <folder>/products <folder>
# From the API folder:
IMAGE_EMBED_URL=... IMAGE_EMBED_KEY=... PHOTO_EVAL_DIR=<folder> pnpm eval shop-photos
```

It prints how often the right product comes first, what happens to photos of
products the shop lacks, and the best thresholds for this model.
`PHOTO_THRESHOLDS` in `src/retail/image-search.ts` comes from such a run.

# syntax=docker/dockerfile:1.7
# The statcan2.ca server. Build from the repo root: the API reads api/ and data/ref/.
# The data (Clean builds, normalized series, code sets) is mounted at /data at run time; see api/README.md.

# Search v2 query embedder: quantized bge-small-en-v1.5 (Qdrant ONNX export), pinned to one revision and verified
# by sha256 at build time. The running server never downloads a model.
FROM scratch AS model
ARG BGE_REV=aa8f8b060edb00e03bfdd08813a2949946c8ba55
ADD --chmod=0444 --checksum=sha256:51f1bd0addd6e859e42c2c8021a5e5461385bb676a649f4b269aa445449f2431 \
    https://huggingface.co/Qdrant/bge-small-en-v1.5-onnx-Q/resolve/${BGE_REV}/model_optimized.onnx /bge/model_optimized.onnx
ADD --chmod=0444 --checksum=sha256:d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66 \
    https://huggingface.co/Qdrant/bge-small-en-v1.5-onnx-Q/resolve/${BGE_REV}/tokenizer.json /bge/tokenizer.json

# Search v2 build: git keeps the cards and coord index gzipped (data/ref/search-*.gz). Gunzip them here, so the image
# holds only the plain files and the server reads them at start with no gunzip step. A corrupt .gz fails the build.
FROM node:26.12.1-slim AS ref
COPY data/ref /ref
RUN gunzip /ref/search-cards.jsonl.gz /ref/search-coords.tsv.gz

FROM node:26.12.1-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/api
COPY api/package.json api/package-lock.json ./
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm ci --omit=dev && npx playwright install --with-deps --only-shell chromium && chmod -R a+rX /ms-playwright
COPY --from=model /bge /app/models/bge-small-en-v1.5
COPY api/src ./src
COPY api/public ./public
COPY --from=ref /ref /app/data/ref
ENV NODE_ENV=production HOST=:: PORT=3000 \
    STATCAN_BUILD=/data/wds-full-1 \
    STATCAN_NORMALIZED=/data/wds-full-1/normalized/n8 \
    STATCAN_CODESETS=/data/codesets/codeSets.json \
    STATCAN_EMBEDDINGS=/app/data/ref/table-embeddings.parquet \
    STATCAN_EMBED_MODEL_DIR=/app/models/bge-small-en-v1.5 \
    STATCAN_EMBED_THREADS=2
# Search v2 build: one generation of tools/search_build/update.py is bundled in data/ref (gunzipped in the ref stage),
# so the image needs no extra mount. To serve a newer generation, override these four env vars (for example with a
# read-only mount of the update.py --live DIR at /search and /search/current/... paths; live/current is a relative
# symlink that update.py swaps atomically, and the server opens the generation it finds at start).
ENV STATCAN_ENRICH=/app/data/ref/search-cards.jsonl \
    STATCAN_MEMBER_INDEX=/app/data/ref/search-coords.tsv \
    STATCAN_ACRONYMS=/app/data/ref/search-acronyms.json \
    STATCAN_VECTOR_INDEX=/app/data/ref/table-vectors-bge-small.f16
EXPOSE 3000
USER node
CMD ["node", "src/index.ts"]

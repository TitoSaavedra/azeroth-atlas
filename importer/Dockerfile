# Importer image: reads the WoW client read-only and writes terrain tiles and the maps row.
# Mount points: /wow (read-only client), /tiles (tile volume), /cache (listfile cache).
FROM python:3.12-slim

COPY --from=ghcr.io/astral-sh/uv:0.12.1 /uv /uvx /bin/

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_NO_DEV=1 \
    UV_PYTHON_DOWNLOADS=0 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH" \
    WOW_ROOT=/wow \
    WOW_PRODUCT=wowf \
    TILES_DIR=/tiles \
    CACHE_DIR=/cache

WORKDIR /app

# Dependencies first, so they stay cached while the source changes.
COPY pyproject.toml uv.lock README.md ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-install-project

COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked \
    && mkdir -p /wow /tiles /cache

ENTRYPOINT ["wowmap-import"]
CMD ["terrain", "--map-id", "0"]

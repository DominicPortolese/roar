FROM ghcr.io/astral-sh/uv:0.13.13@sha256:9e1c389e8f3a953f5ae331d9ff0bc33740f897ac790c7333a3dc2326606b16fe AS uv

FROM python:3.13.18-slim-trixie@sha256:e123d49d13f666b842ae2b925bf30703910481c67c89edc0a6b42e09d2b2168d AS dependencies
WORKDIR /app
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-default-groups --no-install-project --python /usr/local/bin/python3

FROM dependencies AS ai-dependencies
RUN uv sync --locked --no-default-groups --group yamnet --no-install-project --python /usr/local/bin/python3
COPY model-cache/yamnet-tf2-v1.tar.gz /tmp/yamnet.tar.gz
RUN echo 'b80da2a1a56926fb0767205051a200dd7b3beaf3ea1ea126c42a53943996e5e0  /tmp/yamnet.tar.gz' | sha256sum -c - \
    && mkdir /model \
    && tar --extract --gzip --file /tmp/yamnet.tar.gz --directory /model --no-same-owner --no-same-permissions \
    && chmod -R a+rX /model

FROM python:3.13.18-slim-trixie@sha256:e123d49d13f666b842ae2b925bf30703910481c67c89edc0a6b42e09d2b2168d AS runtime
WORKDIR /app
ENV PATH="/app/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    ROAR_DEPLOYED=1 \
    ROAR_MODE=baseline \
    ROAR_ROUNDS=10
COPY backend/audio.py backend/game.py backend/main.py backend/usage.py backend/voice.py ./backend/
COPY audio/manifest.json audio/edited-manifest.json ./audio/
COPY audio/references/*.wav ./audio/references/
USER 10001:10001
EXPOSE 8000
CMD ["uvicorn", "backend.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-access-log"]

FROM runtime AS yamnet-contrast
ENV ROAR_MODE=yamnet-contrast \
    TF_NUM_INTRAOP_THREADS=1 \
    TF_NUM_INTEROP_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    TF_CPP_MIN_LOG_LEVEL=2
COPY --from=ai-dependencies /app/.venv /app/.venv
COPY --from=ai-dependencies /model /app/model-cache/yamnet-tf2-v1
COPY backend/yamnet.py ./backend/
COPY audio/model-manifest.json ./audio/

FROM runtime AS baseline
COPY --from=dependencies /app/.venv /app/.venv
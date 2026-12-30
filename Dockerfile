FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ARG KASMVNC_VERSION=1.5.2

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    procps \
    tini \
    tzdata \
    xvfb \
    openbox \
    fonts-liberation \
    fonts-noto-color-emoji \
  && curl -fsSL -o /tmp/google-chrome-stable.deb "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" \
  && apt-get install -y --no-install-recommends /tmp/google-chrome-stable.deb \
  && rm -f /tmp/google-chrome-stable.deb \
  && curl -fsSL -o /tmp/kasmvncserver.deb "https://github.com/kasmtech/KasmVNC/releases/download/v${KASMVNC_VERSION}/kasmvncserver_debian_bookworm_${KASMVNC_VERSION}_amd64.deb" \
  && apt-get install -y --no-install-recommends /tmp/kasmvncserver.deb \
  && rm -f /tmp/kasmvncserver.deb \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json vite.config.ts ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
RUN npm run build:server && npm run build:web

ARG VESPERA_REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/JhinxDev/vespera"
LABEL org.opencontainers.image.description="Self-hosted social media publishing workbench, direct video uploader, and AI/MCP creator studio"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.revision="${VESPERA_REVISION}"

ENV NODE_ENV=production
ENV VESPERA_DOCKER=1
ENV VESPERA_HOST=0.0.0.0
ENV VESPERA_PORT=4660
ENV VESPERA_DATA_DIR=/data
ENV VESPERA_BROWSER_PATH=/usr/bin/google-chrome-stable
ENV VESPERA_REVISION="${VESPERA_REVISION}"

VOLUME ["/data"]
EXPOSE 4660

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD curl -fsS http://127.0.0.1:4660/api/health || exit 1

# Chrome leaves processes behind when it exits. Node as process 1 never collects them, tini does.
# It also passes SIGTERM on to Node, so the shutdown stays the same.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server/cli.js", "serve"]

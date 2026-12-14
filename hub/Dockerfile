# Antigravity Fleet Hub — Portable Debian Node 24 Image (amd64 / arm64)
FROM node:24-bookworm-slim

# Install minimal runtime tools (git + GitHub CLI for optional repo compliance scanning)
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git gnupg \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
     -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
     > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy only the engine files required by the Hub (zero external npm dependencies)
COPY --chown=node:node package.json ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node hub ./hub
COPY --chown=node:node examples ./examples

RUN mkdir -p /data /config && chown -R node:node /data /config

USER node

ENV NODE_ENV=production \
    AGY_ENGINE_ROOT=/app \
    AGY_CONFIG_ROOT=/config \
    AGY_HUB_DATA_DIR=/data \
    AGY_HUB_HOST=127.0.0.1 \
    AGY_HUB_PORT=8787

EXPOSE 8787

VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.AGY_HUB_PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "hub/server.mjs"]
CMD []

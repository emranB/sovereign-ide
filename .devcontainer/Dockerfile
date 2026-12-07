FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git procps ripgrep gcc libc6-dev python-is-python3 chromium \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @kilocode/cli@7.8.40 playwright-core@1.64.1 \
    && install -d -o node -g node /home/node/.local /home/node/.local/share \
        /home/node/.local/share/kilo /home/node/.local/state

RUN npm install --global @lancedb/lancedb@0.26.2

ENV KILO_LANCEDB_PATH=/usr/local/lib/node_modules/@lancedb/lancedb/dist/index.js \
    SOVEREIGN_PLAYWRIGHT_PATH=/usr/local/lib/node_modules/playwright-core \
    SOVEREIGN_BROWSER_EXECUTABLE=/usr/bin/chromium

USER node
WORKDIR /workspace

FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git procps ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @kilocode/cli@7.8.40 \
    && install -d -o node -g node /home/node/.local /home/node/.local/share \
        /home/node/.local/share/kilo /home/node/.local/state

USER node
WORKDIR /workspace

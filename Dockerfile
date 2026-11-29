# External Integration Studio — small image: node:22-alpine, non-root user, one
# runtime dependency (libsodium-wrappers, added with the GitHub launch steps).
FROM node:22-alpine

# TZ: the times written by the server (« réessayez après 21:58 »…) are in this
# time zone; set TZ in .env for another one (e.g. Europe/Brussels, America/Montreal).
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    TZ=Europe/Paris \
    EIS_DOCKER=1

WORKDIR /app

# util-linux `script`: a pseudo-terminal for « Générer mon jeton » (the
# official `claude setup-token` needs one). Claude Code itself is NOT in the
# image: it is downloaded only during a generation, then deleted.
RUN apk add --no-cache util-linux-misc

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; fi \
    && npm cache clean --force

COPY src ./src
COPY public ./public
COPY config ./config

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# Heap: about 45 MB at rest with a big tracker; 48 MB was too tight (the
# imports crashed the app: « heap out of memory »). 192 MB stays well under
# the 512 MB of docker-compose.yml.
CMD ["node", "--max-old-space-size=192", "--max-semi-space-size=1", "--optimize-for-size", "src/index.js"]

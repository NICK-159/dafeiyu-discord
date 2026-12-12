FROM docker.io/library/node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM docker.io/library/node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
RUN node node_modules/playwright/cli.js install --with-deps --no-shell chromium \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /app/data /home/node/.dafeiyu/threads
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg novnc websockify x11vnc xauth \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/ ./scripts/
RUN sed -i 's/\r$//' scripts/threads-login.sh
USER node
RUN npm run threads:setup
COPY --from=build /app/dist ./dist
COPY personas/ ./personas/
COPY skills/threads/SKILL.md ./skills/threads/SKILL.md
VOLUME ["/app/data", "/home/node/.dafeiyu/threads"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]

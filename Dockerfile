FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src/vaniops/node/ ./src/vaniops/node/
RUN npm run build:app \
    && npm prune --omit=dev

FROM node:24-slim
WORKDIR /app
# Fail closed: ENV=prod requires a sign-in method, usage caps, Firestore and Gemini Live, or the service will not start.
ENV NODE_ENV=production ENV=prod PORT=8080
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY src/vaniops/web/ ./src/vaniops/web/
COPY data/ ./data/
# The script the public sandbox plays (LIVE_BACKEND=fake).
COPY tests/fixtures/scenarios/guarded_flow.json ./tests/fixtures/scenarios/

USER node
EXPOSE 8080
# Cloud Run uses its own probes; this lets plain Docker and Compose notice a stuck process too.
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/src/vaniops/node/main.js"]

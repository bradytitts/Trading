FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# better-sqlite3 ships ready-made binaries for Linux. Skipping install scripts stops
# npm from attempting an unnecessary native compile (which needs Python).
RUN npm ci --ignore-scripts \
 && node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get(); console.log('sqlite OK')"
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "dist/server/index.js"]

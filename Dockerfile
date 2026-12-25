# FOR AGENTS ONLY MCP server.
# Default: stdio (what catalogs such as Glama use to inspect the server).
# For a hosted Streamable HTTP endpoint run with: -e MCP_TRANSPORT=http -p 3000:3000
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npx tsc

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
ENTRYPOINT ["node", "dist/index.js"]

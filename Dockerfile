FROM node:22-alpine

WORKDIR /app

# Install production dependencies first for better layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application source, SQL migrations, and tests (tests use built-in node:test)
COPY src ./src
COPY migrations ./migrations
COPY test ./test

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["node", "src/server.js"]

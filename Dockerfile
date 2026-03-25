# syntax=docker/dockerfile:1

# ─────────────────────────────────────────────────────────────────────────────
# Base: Node 20 Alpine (minimal attack surface)
# ─────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine

# Install ffmpeg and apply pending security patches
RUN apk add --no-cache ffmpeg \
    && apk upgrade --no-cache

# ─────────────────────────────────────────────────────────────────────────────
# Non-root user — never run media tools as root
# ─────────────────────────────────────────────────────────────────────────────
RUN addgroup -S videogroup && adduser -S videouser -G videogroup

WORKDIR /app

# ─────────────────────────────────────────────────────────────────────────────
# Dependencies — separate layer for Docker cache efficiency
# ─────────────────────────────────────────────────────────────────────────────
COPY package*.json ./

# Install only production dependencies and clear npm cache
RUN npm install --omit=dev && npm cache clean --force

# ─────────────────────────────────────────────────────────────────────────────
# Application files
# ─────────────────────────────────────────────────────────────────────────────
COPY gulpfile.js ./

# Create I/O directories with restricted ownership
RUN mkdir -p input output \
    && chown -R videouser:videogroup /app

# Drop to non-root user
USER videouser

# ─────────────────────────────────────────────────────────────────────────────
# Runtime
# ─────────────────────────────────────────────────────────────────────────────
ENTRYPOINT ["npx", "gulp"]
CMD ["optimize"]

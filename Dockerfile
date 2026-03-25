# syntax=docker/dockerfile:1

FROM node:20-alpine

# Install ffmpeg + apply pending security patches
RUN apk add --no-cache ffmpeg \
    && apk upgrade --no-cache

# Non-root user
RUN addgroup -S videogroup && adduser -S videouser -G videogroup

WORKDIR /app

# Dependencies in a separate layer for cache efficiency
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY gulpfile.js ./

RUN mkdir -p input output \
    && chown -R videouser:videogroup /app

USER videouser

ENTRYPOINT ["npx", "gulp"]
CMD ["optimize"]

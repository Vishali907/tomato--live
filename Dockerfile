FROM node:22-alpine

WORKDIR /app

# The repository stores the complete application in tomato-live.zip.
COPY tomato-live.zip ./
RUN apk add --no-cache unzip \
    && unzip -q tomato-live.zip \
    && cp -a tomato-live/. . \
    && rm -rf tomato-live tomato-live.zip \
    && apk del unzip

ENV NODE_ENV=production

RUN npm ci --omit=dev

USER node
EXPOSE 3000

CMD ["node", "src/server.js"]

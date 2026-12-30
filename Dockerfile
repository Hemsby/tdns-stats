FROM node:26-alpine

RUN apk add --no-cache docker-cli-compose git

WORKDIR /app

ENV NODE_ENV=production

COPY package.json ./
RUN npm install --omit=dev

COPY backend/src ./backend/src
COPY frontend/index.html frontend/manifest.webmanifest ./frontend/
COPY frontend/icons       ./frontend/icons
COPY frontend/js          ./frontend/js
COPY frontend/css         ./frontend/css
COPY CHANGELOG.md ./

EXPOSE 3000

# The updater finds old builds of this image by CMD and WORKDIR (updater.js IMAGE_FINGERPRINT).
CMD ["node", "backend/src/server.js"]

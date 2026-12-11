FROM node:26-alpine

RUN apk add --no-cache docker-cli-compose git

WORKDIR /app

COPY backend/package.json ./backend/
RUN cd backend && npm install --omit=dev

COPY backend/src ./backend/src
COPY frontend    ./frontend
COPY CHANGELOG.md ./

EXPOSE 3000

# The updater finds old builds of this image by CMD and WORKDIR (updater.js IMAGE_FINGERPRINT).
CMD ["node", "backend/src/server.js"]

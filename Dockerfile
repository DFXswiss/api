FROM arm64v8/node:24.24.0-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY packages/core ./packages/core
RUN npm ci
COPY src ./src
RUN npm run build

# Runtime stage: only production dependencies and the compiled dist/ of the first (build) stage.
FROM arm64v8/node:24.24.0-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/package.json
RUN npm ci --omit=dev
COPY --from=0 /app/packages/core/dist ./packages/core/dist
COPY --from=0 /app/dist ./dist
COPY config/features ./config/features
# The commit the image is built from (the image workflows pass github.sha):
# /version reports it, and the label lets the deployment environment read it.
ARG GIT_COMMIT=""
ENV GIT_COMMIT=${GIT_COMMIT}
LABEL org.opencontainers.image.revision=${GIT_COMMIT}
ENV PORT=3000
EXPOSE 3000
CMD ["node", "dist/main.js"]

FROM node:22.16.0-bookworm-slim@sha256:048ed02c5fd52e86fda6fbd2f6a76cf0d4492fd6c6fee9e2c463ed5108da0e34

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY compiler ./compiler
COPY examples ./examples
COPY generation ./generation
COPY protocol ./protocol
COPY reference/compiler ./reference/compiler
COPY server ./server
COPY tsconfig.json ./

ENV GENUI_COMPILE_HOST=0.0.0.0
ENV GENUI_COMPILE_PORT=4192

USER node
EXPOSE 4192

HEALTHCHECK --interval=10s --timeout=3s --retries=12 \
  CMD node -e "fetch('http://127.0.0.1:4192/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--import", "tsx", "server/index.ts"]

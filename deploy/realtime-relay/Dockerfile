FROM node:22-alpine
WORKDIR /app
COPY src/realtime ./src/realtime
COPY scripts/realtime-relay.mjs ./scripts/realtime-relay.mjs
RUN printf '{"type":"module"}\n' > package.json && mkdir -p /config/state && chown -R node:node /config
USER node
ENV RELAY_HOST=0.0.0.0
EXPOSE 8787
CMD ["node", "scripts/realtime-relay.mjs", "serve", "/config"]

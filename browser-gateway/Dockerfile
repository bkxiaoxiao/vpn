FROM ghcr.io/sagernet/sing-box:v1.13.21 AS core
FROM node:24-alpine
RUN apk add --no-cache ca-certificates tini
WORKDIR /app
COPY --from=core /usr/local/bin/sing-box /usr/local/bin/sing-box
COPY browser-gateway/package.json browser-gateway/server.mjs ./
COPY browser-gateway/lib ./lib
COPY mac-client/Resources/sing-box-LICENSE.txt ./sing-box-LICENSE.txt
USER node
EXPOSE 1443
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.mjs"]

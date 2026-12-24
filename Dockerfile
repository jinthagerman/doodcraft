FROM node:22-alpine
WORKDIR /app
RUN mkdir /data /config && chown node:node /data
COPY package.json ./
COPY src src
COPY public public
ENV DATABASE=/data/doodcraft.db PORT=8080
USER node
HEALTHCHECK --interval=30s --start-period=20s CMD wget -qO /dev/null http://localhost:8080/ || exit 1
# Settings from compose.yaml win over the ones setup wrote.
CMD ["node", "--disable-warning=ExperimentalWarning", "--env-file=/config/doodcraft.env", "src/main.ts"]

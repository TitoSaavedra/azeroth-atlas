FROM node:26-alpine

WORKDIR /app
COPY tools/log-viewer/ /app/

EXPOSE 5175
CMD ["node", "server.mjs", "--dir", "/logs", "--host", "0.0.0.0", "--port", "5175"]

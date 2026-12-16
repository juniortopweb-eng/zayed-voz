# Site do Zayed Voz (painel, contas, tokens, Pix). Os motores de voz rodam à parte, na Modal (pasta engine/).
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
ENV NODE_ENV=production DATA_DIR=/data PORT=3100
EXPOSE 3100
CMD ["node", "server/index.js"]

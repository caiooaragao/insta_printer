FROM mcr.microsoft.com/playwright:v1.65.1-jammy

WORKDIR /app
COPY package.json package-lock.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev --ignore-scripts
COPY . .

ENV HOST=0.0.0.0
ENV PORT=4173
ENV HEADLESS=1
ENV NO_OPEN=1

EXPOSE 4173
CMD ["node", "server.mjs"]

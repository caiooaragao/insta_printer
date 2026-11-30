FROM mcr.microsoft.com/playwright:v1.65.1-jammy

LABEL project=alice-helper

WORKDIR /app
COPY package.json package-lock.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev --ignore-scripts && npm rebuild sharp
COPY . .

ENV HOST=0.0.0.0
ENV PORT=2020
ENV HEADLESS=1
ENV NO_OPEN=1

EXPOSE 2020
CMD ["node", "server.mjs"]

# Pinned by digest; Dependabot moves it (.github/dependabot.yml).
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

LABEL org.opencontainers.image.title="Outlook Assistant"
LABEL org.opencontainers.image.description="MCP server for Microsoft Outlook — 22 tools for email, calendar, contacts, and settings via Graph API"
LABEL org.opencontainers.image.source="https://github.com/littlebearapps/outlook-assistant"
LABEL org.opencontainers.image.licenses="MIT"

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts

COPY index.js config.js request-handler.js server.js tools.js outlook-auth-server.js llms.txt ./
COPY auth/ auth/
COPY calendar/ calendar/
COPY categories/ categories/
COPY contacts/ contacts/
COPY email/ email/
COPY folder/ folder/
COPY rules/ rules/
COPY settings/ settings/
COPY advanced/ advanced/
COPY utils/ utils/

# Sign-in files go to this user's home, /home/node.
USER node

ENTRYPOINT ["node", "index.js"]

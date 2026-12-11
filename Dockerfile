FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY apps/api/requirements.txt apps/api/requirements.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir -r apps/api/requirements.txt
COPY apps/bot/package.json apps/bot/package-lock.json apps/bot/
RUN npm ci --prefix apps/bot
COPY apps/bot/src apps/bot/src
COPY apps/api/*.py apps/api/
COPY apps/api/data apps/api/data
COPY run-container.sh ./
ENV PYTHON_BIN=/opt/venv/bin/python \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    P1_DATA_DIR=/app/data \
    P1_API_URL=http://127.0.0.1:8765 \
    P1_ENV_FILE=/app/.env \
    P1_MCP_SERVER=/app/apps/api/mcp_server.py \
    P1_KB_PATH=/app/apps/api/data/codegenius_kb.json \
    P1_DEFAULT_SOURCES=/app/apps/api/data/default_sources.json \
    PYTHONPATH=/app/apps/api
EXPOSE 3000
CMD ["./run-container.sh"]

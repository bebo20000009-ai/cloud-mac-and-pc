# MCP host: one HTTP endpoint in front of a catalog of stdio MCP servers.
# Lean on purpose: the free tiers this is built for give 512 MB of RAM, so the image
# carries the runtimes and a warm package cache, and nothing else.
#
#   docker build -t mcp-host .
#   docker run -p 8765:8765 -e MCP_TOKEN=... -e MCP_AUTOSTART=filesystem,everything mcp-host
#
# Build with --build-arg WITH_BROWSER=1 to add Chromium for the playwright server.
FROM node:22-bookworm-slim

ARG WITH_BROWSER=0

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_NO_WARNINGS=1 \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    MCP_CONFIG=/app/servers.json \
    MCP_WORKSPACE=/work \
    MCP_LOG=/tmp/mcp-host.log

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv curl ca-certificates git ripgrep sqlite3 \
      libglib2.0-0 libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 \
      libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
      libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 \
    && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf https://astral.sh/uv/install.sh | sh \
    && cp /root/.local/bin/uv /root/.local/bin/uvx /usr/local/bin/ \
    && uv --version && uvx --version

WORKDIR /app
COPY host.js servers.json ./
RUN mkdir -p /work && echo "shared workspace for the file tools" > /work/README.txt \
    && git init -q /work \
    && git -C /work -c user.email=host@local -c user.name=host commit -q --allow-empty -m "init"

# Warm the caches once at build: a cold start (or a free tier waking up) then starts
# servers without waiting on npm or PyPI.
RUN for p in \
      @modelcontextprotocol/server-filesystem \
      @modelcontextprotocol/server-everything \
      @modelcontextprotocol/server-memory \
      @modelcontextprotocol/server-sequential-thinking \
      @modelcontextprotocol/server-github \
      @modelcontextprotocol/server-slack \
      @modelcontextprotocol/server-postgres \
      @modelcontextprotocol/server-redis \
      @modelcontextprotocol/server-brave-search \
      @modelcontextprotocol/server-google-maps \
      @modelcontextprotocol/server-gitlab \
      @notionhq/notion-mcp-server \
      @sentry/mcp-server \
      @stripe/mcp \
      @supabase/mcp-server-supabase \
      @cloudflare/mcp-server-cloudflare \
      @elastic/mcp-server-elasticsearch \
      @browserbasehq/mcp \
      exa-mcp-server tavily-mcp firecrawl-mcp \
      @upstash/context7-mcp figma-developer-mcp @21st-dev/magic \
      @wonderwhy-er/desktop-commander mcp-server-sqlite-npx ; do \
      npm cache add "$p" >/dev/null 2>&1 || echo "warm miss: $p"; \
    done

RUN for p in mcp-server-git mcp-server-fetch mcp-server-time mcp-server-sqlite ; do \
      uvx "$p" --help >/dev/null 2>&1 || echo "uv warm miss: $p"; \
    done

RUN if [ "$WITH_BROWSER" = "1" ]; then \
      npm cache add @playwright/mcp @modelcontextprotocol/server-puppeteer >/dev/null 2>&1; \
      npx -y playwright@latest install --with-deps chromium >/dev/null 2>&1 || echo "chromium install skipped"; \
    fi

EXPOSE 8765
CMD ["node", "/app/host.js", "/app/servers.json"]

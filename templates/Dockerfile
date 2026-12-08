FROM node:24-bookworm

# Base tooling. Add the repo's build dependencies below (Rust, Python, DB
# clients, ...) so the agent never spends iterations installing them.
RUN apt-get update && apt-get install -y \
  git \
  curl \
  jq \
  build-essential \
  && rm -rf /var/lib/apt/lists/*

# GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
  | tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
  && apt-get update && apt-get install -y gh \
  && rm -rf /var/lib/apt/lists/*

# UID/GID alignment with the host user (sandcastle docker build-image defaults).
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN groupmod -o -g $AGENT_GID node && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node

# Agent CLI.
RUN npm install -g @anthropic-ai/claude-code@latest

USER ${AGENT_UID}:${AGENT_GID}
WORKDIR /home/agent

# Sandcastle bind-mounts the git worktree at ${SANDBOX_REPO_DIR} and overrides
# the working directory at container start.
ENTRYPOINT ["sleep", "infinity"]

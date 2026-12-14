# syntax=docker/dockerfile:1
# Isolated Antigravity Agent Container Image (Split Engine + Private Config)
#
# IMPORTANT: Must use Debian (glibc 2.36 >= 2.26), NEVER Alpine/musl.
# Antigravity Connect over SSH and the Antigravity CLI (`agy`) require glibc >= 2.26.
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# Install core dev tooling, ripgrep, OpenSSH server (non-root mode), and official GitHub CLI (`gh`).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       curl \
       git \
       gnupg \
       openssh-server \
       ripgrep \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
       -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# Create dedicated non-root `agent` user (UID 1001 avoids colliding with base image's `node` UID 1000),
# unlock shadow marker (`*`, unmatchable hash) for key-only SSH with `UsePAM no`, and create `/run/sshd`
# privilege-separation directory required by Debian Bookworm OpenSSH 9.x in containers without systemd.
RUN useradd --create-home --shell /bin/bash --uid 1001 agent \
    && usermod -p '*' agent \
    && mkdir -p -m 0755 /run/sshd \
    && mkdir -p /home/agent/.gemini /home/agent/memory /home/agent/.ssh /workspace /opt/antigravity-fleet /opt/antigravity-config \
    && chmod 700 /home/agent/.ssh \
    && chown -R agent:agent /home/agent /workspace /opt/antigravity-fleet /opt/antigravity-config

# Configure non-root sshd (runs on port 2222 as user `agent` with cap_drop: [ALL]):
# - Key-only authentication (passwords & root login disabled)
# - AllowTcpForwarding yes (required by Antigravity Connect over SSH)
RUN cat <<'EOF' > /etc/ssh/sshd_config.agent
Port 2222
ListenAddress 0.0.0.0
HostKey /home/agent/.ssh/ssh_host_ed25519_key
PidFile /tmp/sshd.pid
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthorizedKeysFile /home/agent/.ssh/authorized_keys
AllowTcpForwarding yes
GatewayPorts no
X11Forwarding no
UsePAM no
StrictModes no
PrintMotd no
Subsystem sftp /usr/lib/openssh/sftp-server
EOF
RUN chmod 644 /etc/ssh/sshd_config.agent

# Optional build-time hook to install the Antigravity CLI (`agy`) inside the image.
# Example:
#   docker build --build-arg AGY_CLI_INSTALL_CMD="curl -fsSL <installer-url> | sh" -f containers/Dockerfile .
# Alternatively, bind-mount the host Linux `agy` binary into /usr/local/bin/agy:ro or install post-start.
ARG AGY_CLI_INSTALL_CMD=""
RUN if [ -n "$AGY_CLI_INSTALL_CMD" ]; then \
      sh -c "$AGY_CLI_INSTALL_CMD"; \
    fi

# Copy public antigravity-fleet engine scripts, shared libs, templates, examples, and MCP App plugin.
# Mount your private antigravity-config repository read-only at /opt/antigravity-config:ro at runtime.
COPY --chown=agent:agent package.json /opt/antigravity-fleet/
COPY --chown=agent:agent lib /opt/antigravity-fleet/lib
COPY --chown=agent:agent scripts /opt/antigravity-fleet/scripts
COPY --chown=agent:agent templates /opt/antigravity-fleet/templates
COPY --chown=agent:agent examples /opt/antigravity-fleet/examples
COPY --chown=agent:agent plugins /opt/antigravity-fleet/plugins
COPY --chown=agent:agent containers/entrypoint.mjs /opt/antigravity-fleet/containers/entrypoint.mjs

# Pre-install clean Linux fleet-dashboard production dependencies so offline container startup has zero npm latency.
RUN if [ -f /opt/antigravity-fleet/plugins/fleet-dashboard/package.json ]; then \
      cd /opt/antigravity-fleet/plugins/fleet-dashboard \
      && rm -rf node_modules \
      && npm ci --omit=dev --no-audit --no-fund \
      && chown -R agent:agent /opt/antigravity-fleet/plugins/fleet-dashboard/node_modules; \
    fi

ENV HOME=/home/agent \
    AGY_ENGINE_ROOT=/opt/antigravity-fleet \
    AGY_CONFIG_ROOT=/opt/antigravity-config \
    AGY_ISOLATION=container \
    AGY_PROFILE=dev \
    AGY_ENABLE_SSH=1 \
    AGY_SSH_PORT=2222 \
    AGY_ENABLE_RC=1

USER agent
WORKDIR /workspace

EXPOSE 2222

ENTRYPOINT ["node", "/opt/antigravity-fleet/containers/entrypoint.mjs"]

FROM node:22-bookworm
RUN apt-get update -qq && apt-get install -y -qq iproute2 python3 >/dev/null \
    && npm install -g pm2@6.0.14 >/dev/null \
    && rm -rf /var/lib/apt/lists/*
ENV PM2_HOME=/home/illoc/.pm2
WORKDIR /workspace

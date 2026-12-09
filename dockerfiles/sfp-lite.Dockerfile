ARG NODE_MAJOR=24
FROM node:${NODE_MAJOR}-bookworm-slim AS node-runtime
FROM ubuntu:24.04



ARG GIT_COMMIT

LABEL org.opencontainers.image.description="sfp is a build system for modular development in Salesforce."
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.url="https://github.com/gethrok/sfp"
LABEL org.opencontainers.image.documentation="https://github.com/gethrok/sfp#readme"
LABEL org.opencontainers.image.revision=$GIT_COMMIT
LABEL org.opencontainers.image.source="https://github.com/gethrok/sfp"
LABEL org.opencontainers.image.title="sfp Community Edition Lite"


ENV DEBIAN_FRONTEND=noninteractive


RUN ln -sf bash /bin/sh


RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get -y install --no-install-recommends \
      git \
      curl \
      sudo \
      jq \
      zip \
      unzip \
      make \
      python3 \
      g++ \
      tzdata \
      ca-certificates \
    && apt-get autoremove --assume-yes \
    && apt-get clean --assume-yes \
    && rm -rf /var/lib/apt/lists/*

# Set timezone to UTC
ENV TZ=UTC
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

# Copy the official Node.js distribution for the target architecture.
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s node /usr/local/bin/nodejs \
    && ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version \
    && npm --version

COPY dist/*.tgz /tmp/sfp-release/
RUN mkdir -p /opt/sfp \
    && tar -xzf /tmp/sfp-release/*.tgz --strip-components=1 -C /opt/sfp \
    && npm --prefix /opt/sfp ci --omit=dev --no-audit \
    && ln -s /opt/sfp/bin/run /usr/local/bin/sfp \
    && ln -s /opt/sfp/bin/run /usr/local/bin/sfpowerscripts \
    && rm -rf /tmp/sfp-release \
    && npm cache clean --force

WORKDIR /root



# clear the entrypoint for azure
ENTRYPOINT []
CMD ["/bin/sh"]

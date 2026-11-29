ARG BUN_VERSION=1.4.4
FROM oven/bun:${BUN_VERSION}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates curl unzip xz-utils ffmpeg fontconfig fonts-dejavu-core \
    fonts-noto-cjk libvips42t64 libatomic1 libstdc++6 tzdata \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENTRYPOINT []
CMD ["bun", "run", "start"]

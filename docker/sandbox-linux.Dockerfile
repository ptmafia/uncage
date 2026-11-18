# Linux sandbox test image: Node 22, bubblewrap, landrun and python3 (Landlock ABI query, from the base image).
# Built and run by scripts/sandbox-linux.sh [bwrap|landlock|weak|all], which copies the repository in
# (the host checkout's node_modules is never written) and runs the gated real-sandbox tests
# (UNCAGE_SANDBOX_TESTS=1, UNCAGE_SANDBOX_KIND=<kind>).
# landrun's release binaries need glibc 2.38 (bookworm has 2.36): build it static from the tag.
FROM golang:1.24-bookworm AS landrun
ARG LANDRUN_VERSION=v0.1.17
RUN git clone --depth 1 --branch "${LANDRUN_VERSION}" https://github.com/Zouuup/landrun /src \
  && cd /src && CGO_ENABLED=0 go build -o /landrun ./cmd/landrun

FROM node:22-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl rsync \
  && rm -rf /var/lib/apt/lists/*

COPY --from=landrun /landrun /usr/local/bin/landrun

RUN npm install -g pnpm@10.33.0

# Tests run as the unprivileged `node` user (uid 1000), as a real agent does.
WORKDIR /work
RUN chown node:node /work

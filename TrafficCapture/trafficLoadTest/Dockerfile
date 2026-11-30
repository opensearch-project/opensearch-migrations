# Load-test-only k6 runner. xk6 extensions are compiled into the k6 executable; they cannot be
# loaded from JavaScript at runtime. Keep both versions pinned so rebuilding this image is the only
# way its executable changes.
# Pinned by version tag and digest; keep in sync with buildImages/build.gradle.
ARG BUILDER_IMAGE=docker.io/grafana/xk6:1.5.1@sha256:d1a2b492dd587d3d6e16bae37ec13ee7cbe2d6de89a700965ec4f453ee4d8c4f
ARG RUNTIME_IMAGE=docker.io/grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276

FROM ${BUILDER_IMAGE} AS builder

# Unset (and empty) means the Go default, https://proxy.golang.org,direct. Networks that block the
# public Go module proxy supply their own mirror, so no mirror is named here: `docker build
# --build-arg GOPROXY` with no value passes the builder's own GOPROXY through, keeping the value in
# the environment that needs it rather than in this repository.
#
# GOPROXY=direct is not a substitute for a mirror. Transitive dependencies whose upstream
# repositories have disappeared (github.com/Soontao/goHttpDigestClient) survive only as module-proxy
# caches, so a direct fetch fails. Whatever proxy serves the modules, GONOSUMDB stays unset and
# sum.golang.org still verifies their checksums.
ARG GOPROXY

# The k6 version must match the RUNTIME_IMAGE tag.
RUN xk6 build v2.4.0 \
      --with github.com/grafana/xk6-redis@v0.4.1 \
      --output /tmp/k6

# Exercise the repository-owned signer and the index-preparation rules before packaging. Both run
# inside the build and perform no network requests. lib/ and k6-config/ are copied whole because
# index-setup reaches config.js, which open()s every preset by literal relative path.
COPY lib/       /tmp/selftest/lib/
COPY tests/     /tmp/selftest/tests/
COPY k6-config/ /tmp/selftest/k6-config/
RUN /tmp/k6 run --quiet /tmp/selftest/tests/sigv4.js \
 && /tmp/k6 run --quiet /tmp/selftest/tests/index-setup.js

# The operator archives scripts without ambient system credentials. Verify that importing the
# SigV4 client remains credential-free and credentials are required only when a request is signed.
COPY lib/ /tmp/http-client/lib/
COPY k6-config/ /tmp/http-client/k6-config/
COPY tests/http-client.js /tmp/http-client/tests/http-client.js
RUN /tmp/k6 archive /tmp/http-client/tests/http-client.js \
      -e K6_AUTH_MODE=sigv4 \
      -e AWS_REGION=us-east-2 \
      -e SIGV4_SIGNING_ENDPOINT=https://source.example.com \
      -O /tmp/http-client.tar \
    && /tmp/k6 run --quiet \
      -e K6_AUTH_MODE=sigv4 \
      -e AWS_REGION=us-east-2 \
      -e SIGV4_SIGNING_ENDPOINT=https://source.example.com \
      /tmp/http-client/tests/http-client.js

COPY lib/ /tmp/sequences/lib/
COPY k6-config/ /tmp/sequences/k6-config/
COPY tests/sequences.js /tmp/sequences/tests/sequences.js
RUN /tmp/k6 run --quiet /tmp/sequences/tests/sequences.js

FROM ${RUNTIME_IMAGE}

COPY --from=builder /tmp/k6 /usr/bin/k6

# Automatic extension resolution would download a different k6 executable when an imported
# extension is absent. This image is intentionally complete and must fail instead of reaching out.
ENV K6_AUTO_EXTENSION_RESOLUTION=false

# Copy scripts after the compiled executable so ordinary scenario edits retain the expensive xk6
# build layers.
COPY scenarios/ /scripts/scenarios/
COPY lib/       /scripts/lib/
COPY k6-config/ /scripts/k6-config/

# ============================================================
# Dockerfile — All ES versions (1.x–8.x) on Amazon Corretto
# Corretto 8: Alpine base (small, no JavaFX/GTK bloat)
# Corretto 11+: AL2023 headless base
# Multi-arch: uses TARGETARCH to download the correct tarball
# ============================================================
ARG CORRETTO_VERSION=8
ARG BASE_IMAGE=amazoncorretto:8-alpine@sha256:46dceb44197567d43d7e2df5563ebfce658a7053e8540a46a6e625ef0276845c
ARG ES_VERSION
ARG TARBALL_URL
ARG DOWNLOADER_IMAGE=amazonlinux:2023@sha256:420626b3a88df1e5f87b9edb925aabe5ba35d1637b7ada340221f84895b61586
ARG CONFIG_BUILDER_IMAGE=amazonlinux:2023@sha256:420626b3a88df1e5f87b9edb925aabe5ba35d1637b7ada340221f84895b61586

# --- Stage 1: Download and extract tarball (AL2023) ---
FROM ${DOWNLOADER_IMAGE} AS downloader
ARG ES_VERSION
ARG TARBALL_URL
ARG TARGETARCH

RUN dnf install -y --allowerasing tar gzip findutils curl && dnf clean all && \
    # Map Docker TARGETARCH (amd64/arm64) to ES arch names (x86_64/aarch64)
    case "${TARGETARCH}" in \
      arm64) ES_ARCH="aarch64" ;; \
      *) ES_ARCH="x86_64" ;; \
    esac && \
    RESOLVED_URL=$(echo "${TARBALL_URL}" | sed "s/ARCH/${ES_ARCH}/g") && \
    # Fallback: if aarch64 tarball doesn't exist (ES 7.0-7.6), use no-jdk variant
    if [ "${ES_ARCH}" = "aarch64" ]; then \
      HTTP_CODE=$(curl -sI -o /dev/null -w "%{http_code}" "${RESOLVED_URL}") && \
      if [ "${HTTP_CODE}" = "404" ]; then \
        RESOLVED_URL=$(echo "${TARBALL_URL}" | sed "s/-linux-ARCH/-no-jdk-linux-x86_64/g"); \
      fi; \
    fi && \
    mkdir -p /opt/elasticsearch && \
    # --http1.1 avoids intermittent "HTTP/2 stream was not closed cleanly: INTERNAL_ERROR"
    # responses from artifacts.elastic.co that left half-written tarballs behind.
    # --retry-delay 0 selects curl's exponential backoff (1s, 2s, 4s, ...) capped by
    # --retry-max-time, so flaky upstreams aren't hammered every 5s.
    curl -fSL --http1.1 \
         --retry 10 --retry-delay 0 --retry-max-time 600 \
         --retry-all-errors --retry-connrefused \
         -o /tmp/es.tar.gz "${RESOLVED_URL}" && \
    tar -xzf /tmp/es.tar.gz --strip-components=1 -C /opt/elasticsearch && \
    rm /tmp/es.tar.gz && \
    cd /opt/elasticsearch && \
    # Remove bundled JDK (we use Corretto)
    rm -rf jdk && \
    # Remove Windows files
    rm -f bin/*.bat bin/*.exe && \
    # Remove docs/legal files
    rm -f NOTICE.txt LICENSE.txt README.textile README.asciidoc README.md && \
    # Remove ML native binaries (~200-400MB in 7.x+/8.x)
    rm -rf modules/x-pack-ml/platform && \
    # Also handle ES 6.x layout where ML is under modules/x-pack/
    rm -rf modules/x-pack/x-pack-ml/platform && \
    # Remove unnecessary native code in other modules
    rm -rf modules/x-pack-sql/platform && \
    rm -rf modules/x-pack/x-pack-sql/platform && \
    # Remove ingest-geoip data only for 8.x+ (where it's downloaded on demand)
    MAJOR=$(echo "${ES_VERSION}" | cut -d. -f1) && \
    if [ "$MAJOR" -ge 8 ]; then rm -rf modules/ingest-geoip/*.mmdb 2>/dev/null; fi && \
    # Remove Sigar native libs (ES 1.x-2.x)
    rm -rf lib/sigar 2>/dev/null; \
    # Remove x86-only UseAVX JVM option (breaks on ARM64/aarch64)
    sed -i '/UseAVX/d' config/jvm.options 2>/dev/null; true; \
    # Verify the tarball actually contained a runnable ES binary. Without this,
    # a silently-truncated download (e.g. curl HTTP/2 INTERNAL_ERROR mid-stream)
    # produces a tagged image whose entrypoint dies with exit 127 at runtime.
    test -x /opt/elasticsearch/bin/elasticsearch || { \
      echo "FATAL: /opt/elasticsearch/bin/elasticsearch missing or not executable after extracting ${TARBALL_URL}" >&2; \
      ls -la /opt/elasticsearch /opt/elasticsearch/bin >&2 2>&1 || true; \
      exit 1; \
    }

# --- Stage 2: Build cgroups v2 fix for ES 5.1-5.2 ---
FROM ${BASE_IMAGE} AS cgroup-fixer
ARG ES_VERSION
COPY cgroup_fix.c /tmp/fix.c

RUN MAJOR=$(echo "${ES_VERSION}" | cut -d. -f1) && \
    MINOR=$(echo "${ES_VERSION}" | cut -d. -f2) && \
    mkdir -p /opt/fix && \
    if [ "$MAJOR" -eq 5 ] && [ "$MINOR" -ge 1 ] && [ "$MINOR" -le 2 ]; then \
      # Detect Alpine (apk) vs AL2023 (dnf) for compiler installation
      if command -v apk >/dev/null 2>&1; then \
        apk add --no-cache gcc musl-dev; \
      else \
        dnf install -y gcc glibc-devel && dnf clean all; \
      fi && \
      gcc -shared -fPIC -o /opt/fix/libcgroup_fix.so /tmp/fix.c -ldl; \
    else \
      touch /opt/fix/.skip; \
    fi

# --- Stage 3: Prepare version-specific config and entrypoint (AL2023) ---
FROM ${CONFIG_BUILDER_IMAGE} AS config-builder
ARG ES_VERSION

RUN MAJOR=$(echo "${ES_VERSION}" | cut -d. -f1) && \
    MINOR=$(echo "${ES_VERSION}" | cut -d. -f2) && \
    mkdir -p /tmp/config /tmp/scripts && \
    # Base config
    printf 'cluster.name: docker-cluster\nnode.name: es-node\npath.repo: /tmp/snapshots\n' > /tmp/config/elasticsearch.yml && \
    # Disable disk-based allocation decisions entirely for CI/test
    printf 'cluster.routing.allocation.disk.threshold_enabled: false\n' >> /tmp/config/elasticsearch.yml && \
    # Network and discovery
    if [ "$MAJOR" -le 2 ]; then \
      printf 'network.host: 0.0.0.0\ndiscovery.zen.minimum_master_nodes: 1\n' >> /tmp/config/elasticsearch.yml; \
    elif [ "$MAJOR" -eq 5 ] && [ "$MINOR" -lt 4 ]; then \
      printf 'http.host: 0.0.0.0\ntransport.host: _local_\ndiscovery.zen.minimum_master_nodes: 1\n' >> /tmp/config/elasticsearch.yml; \
    else \
      printf 'network.host: 0.0.0.0\ndiscovery.type: single-node\n' >> /tmp/config/elasticsearch.yml; \
    fi && \
    # Security settings (X-Pack bundled from 6.3+)
    if [ "$MAJOR" -ge 8 ]; then \
      printf 'xpack.security.enabled: false\nxpack.security.enrollment.enabled: false\nxpack.security.http.ssl.enabled: false\nxpack.security.transport.ssl.enabled: false\n' >> /tmp/config/elasticsearch.yml; \
    elif [ "$MAJOR" -eq 7 ] || { [ "$MAJOR" -eq 6 ] && [ "$MINOR" -ge 3 ]; }; then \
      printf 'xpack.security.enabled: false\n' >> /tmp/config/elasticsearch.yml; \
    fi && \
    # Disable ML native code (stripped from image to save ~200-400MB per 7.x+/8.x image)
    if [ "$MAJOR" -ge 7 ] || { [ "$MAJOR" -eq 6 ] && [ "$MINOR" -ge 3 ]; }; then \
      printf 'xpack.ml.enabled: false\n' >> /tmp/config/elasticsearch.yml; \
    fi && \
    # Entrypoint script
    if [ "$MAJOR" -eq 5 ] && [ "$MINOR" -ge 1 ] && [ "$MINOR" -le 2 ]; then \
      printf '#!/bin/bash\ngrep -v "^0::" /proc/self/cgroup > /tmp/cgroup_filtered\nexport LD_PRELOAD=/usr/local/lib/libcgroup_fix.so\nexport ES_JAVA_OPTS="${ES_JAVA_OPTS} -XX:-UseContainerSupport"\nexec /usr/share/elasticsearch/bin/elasticsearch "$@"\n' > /tmp/scripts/entrypoint.sh; \
    else \
      printf '#!/bin/bash\nexec /usr/share/elasticsearch/bin/elasticsearch "$@"\n' > /tmp/scripts/entrypoint.sh; \
    fi && \
    chmod +x /tmp/scripts/entrypoint.sh

# --- Stage 4: Runtime ---
FROM ${BASE_IMAGE}

ARG ES_VERSION
ARG CORRETTO_VERSION
ARG JAVA_HOME_PATH
LABEL org.opencontainers.image.title="custom-elasticsearch" \
      org.opencontainers.image.version="${ES_VERSION}" \
      org.opencontainers.image.description="Custom Elasticsearch ${ES_VERSION} on Amazon Corretto"

ENV ES_HOME=/usr/share/elasticsearch \
    ES_VERSION=${ES_VERSION}

# Install minimal runtime deps — bash for ES scripts, curl for healthcheck
# Alpine (Corretto 8): apk, AL2023 (Corretto 11+): dnf
RUN if command -v apk >/dev/null 2>&1; then \
      apk add --no-cache bash coreutils curl shadow which; \
    else \
      dnf install -y --allowerasing bash coreutils curl hostname shadow-utils which util-linux && \
      dnf clean all && rm -rf /var/cache/dnf; \
    fi && \
    groupadd -g 1000 elasticsearch && \
    useradd -u 1000 -g elasticsearch -d ${ES_HOME} -M elasticsearch && \
    mkdir -p /tmp/snapshots && chown 1000:1000 /tmp/snapshots

COPY --from=downloader --chown=1000:1000 /opt/elasticsearch ${ES_HOME}
COPY --from=cgroup-fixer /opt/fix/libcgroup_fix.so* /usr/local/lib/
COPY --from=config-builder /tmp/scripts/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --from=config-builder /tmp/config/elasticsearch.yml ${ES_HOME}/config/elasticsearch.yml

# Set JAVA_HOME explicitly
ENV JAVA_HOME=${JAVA_HOME_PATH}
ENV ES_JAVA_HOME=${JAVA_HOME_PATH}
ENV PATH="${JAVA_HOME_PATH}/bin:${JAVA_HOME_PATH}/jre/bin:${PATH}"

RUN mkdir -p ${ES_HOME}/data ${ES_HOME}/logs

# Install repository-gcs plugin (ES 5.0+; not available for 1.x/2.x)
# --batch suppresses the security warning prompt (available from ES 5.6+; earlier
# versions ignore the flag so it is safe to pass unconditionally for 5.x+).
# Run before the final chown so all plugin files are owned by the elasticsearch user.
RUN MAJOR=$(echo "${ES_VERSION}" | cut -d. -f1) && \
    if [ "$MAJOR" -ge 5 ]; then \
      ${ES_HOME}/bin/elasticsearch-plugin install --batch repository-gcs; \
    fi

# Install repository-azure plugin (ES 7.0+)
RUN MAJOR=$(echo "${ES_VERSION}" | cut -d. -f1) && \
    if [ "$MAJOR" -ge 7 ]; then \
      ${ES_HOME}/bin/elasticsearch-plugin install --batch repository-azure; \
    fi

RUN chown -R 1000:1000 ${ES_HOME}

WORKDIR ${ES_HOME}
USER 1000

EXPOSE 9200 9300

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=12 \
  CMD curl -sf http://localhost:9200/_cluster/health || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

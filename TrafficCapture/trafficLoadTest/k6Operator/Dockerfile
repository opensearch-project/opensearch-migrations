# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# This build deliberately downloads one immutable upstream source archive and applies the small
# repository-owned patch beside this Dockerfile. It avoids vendoring the k6-operator source tree
# while keeping the exact source and patch independently reviewable.
ARG BUILDER_IMAGE=golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa
ARG RUNTIME_IMAGE=gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

FROM ${BUILDER_IMAGE} AS builder

ARG K6_OPERATOR_COMMIT=3f43f7a5915587851f27063b8e28694a29a53f43
ARG K6_OPERATOR_SOURCE_SHA256=87808985b4c5519b13673d1c1227250e6d215a710f04d5fe7c65c370105c7c0e

# Unset (and empty) means the Go default. Networks that block proxy.golang.org pass their own
# mirror through, as for the k6 runner image (see ../Dockerfile).
ARG GOPROXY

RUN apk add --no-cache curl patch
WORKDIR /workspace

RUN curl -fsSL \
      "https://codeload.github.com/grafana/k6-operator/tar.gz/${K6_OPERATOR_COMMIT}" \
      -o /tmp/k6-operator.tar.gz \
    && echo "${K6_OPERATOR_SOURCE_SHA256}  /tmp/k6-operator.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/k6-operator.tar.gz --strip-components=1

COPY patches/termination-message-local-inspect.patch /tmp/
RUN patch -p1 < /tmp/termination-message-local-inspect.patch

# The patch carries focused tests for both local termination-message transport and retained Cloud
# log transport. Running them in the image build prevents publishing an unverified controller.
RUN go test ./internal/controller ./pkg/resources/jobs
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /manager ./cmd/main.go

FROM ${RUNTIME_IMAGE}
WORKDIR /
COPY --from=builder /manager /manager
USER 65532:65532
ENTRYPOINT ["/manager"]

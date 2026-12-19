ARG BASE_IMAGE=public.ecr.aws/aws-observability/aws-otel-collector:v0.51.0@sha256:955e240b27d7fd3c7995fd937db4b963975948eb553f656d8c37a564e5b5e07d
FROM ${BASE_IMAGE}

COPY otel-config*.yaml /etc/
CMD ["--config", "/etc/otel-config-debug-only.yaml"]
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=2 CMD [ "/healthcheck" ]

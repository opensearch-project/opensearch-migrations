ARG BASE_IMAGE=public.ecr.aws/aws-observability/aws-otel-collector:v0.52.0@sha256:3e59ab30359e7593c4d43e990284a18641b0ffdc6eda557142014e3739c66923
FROM ${BASE_IMAGE}

COPY otel-config*.yaml /etc/
CMD ["--config", "/etc/otel-config-debug-only.yaml"]
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=2 CMD [ "/healthcheck" ]

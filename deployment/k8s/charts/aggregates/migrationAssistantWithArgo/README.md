# Migration Assistant Helm Chart

See the [Kafka observability guide](../../../dashboards/KAFKA_OBSERVABILITY.md)
for managed Kafka storage dashboards, opt-in alerts, CloudWatch dimensions,
and broker JMX health.

A Helm chart for deploying the OpenSearch Migration Assistant with Argo Workflows orchestration.

## Overview

This chart deploys the Migration Assistant along with its supporting infrastructure components including:
- Argo Workflows for migration orchestration
- Kafka (via Strimzi operator) for capture and replay
- OpenTelemetry for observability
- Prometheus stack for metrics
- Fluent Bit for log aggregation

During pod startup, the migration console runs a `workflow-schema-generator`
init container. It waits for the Strimzi OpenAPI endpoint to become available,
builds the unified migration workflow schema from the live Strimzi CRDs, and
writes both `workflowMigration.schema.json` and `sample.yaml` into a shared
volume mounted by the main console container. The console validates user
workflow configs against that live-cluster-derived schema instead of relying on
a schema baked into the container image.

With `conditionalPackageInstalls.strimzi-kafka-operator: false`, the init
container doesn't wait. It still uses the Strimzi schema if the cluster already
serves `kafka.strimzi.io/v1`. Otherwise, it builds the schema without Strimzi:
Kafka clusters must then be `existing`, and `autoCreate` is rejected. If you
install Strimzi separately later, restart the `migration-console-0` pod to
rebuild the schema.

## Prerequisites

- Kubernetes 1.19+
- Helm 3.0+

## Installation

From the repository root, build the chart and install it:

```bash
ma_chart=$(./deployment/k8s/stageHelmChart.sh)
helm install migration-assistant "$ma_chart"
```

## Upgrading from Strimzi 0.5x releases

- `helm upgrade` doesn't update CRDs, so the dependency installer migrates the
  existing Strimzi CRDs from `v1beta2` to `v1` storage and applies the new
  chart's CRDs before it upgrades the operator
  ([`_strimziCrdUpgrade.tpl`](./templates/helpers/_strimziCrdUpgrade.tpl)).
  CRDs older than Strimzi 0.49 stop the installer. Rolling back to a 0.5x
  release afterwards isn't supported.
- Running Kafka 4.0.0 clusters keep serving traffic, but Strimzi 1.3 no longer
  reconciles them. Reset (`workflow reset`) capture-and-replay migrations
  before you upgrade. Alternatively, re-submit the workflow and approve the
  gated `KafkaCluster` version change, which rolls the brokers to 4.2.2 and
  keeps their data.

## Configuration

See `values.yaml` for the full list of configurable parameters.

### Kyverno Configuration Options

| Parameter | Description | Default |
|-----------|-------------|---------|
| `conditionalPackageInstalls.kyverno` | Enable Kyverno installation | `false` |
| `kyvernoPolicies.mountLocalAwsCreds` | Enable AWS credentials mounting policy (local dev only) | `false` |
| `kyvernoPolicies.mountLocalAwsCredsPath` | Host path to AWS credentials | `~/.aws` |
| `kyvernoPolicies.zeroResourceRequests` | Enable zero resource requests policy | `false` |

## Kyverno Policies

This chart includes optional Kyverno policies for local development environments. Kyverno must be enabled first:

```yaml
conditionalPackageInstalls:
  kyverno: true
```

### Available Policies

**Mount Local AWS Credentials** (`kyvernoPolicies.mountLocalAwsCreds`)
- Automatically mounts host AWS credentials (`~/.aws`) to pods using the `migration-console-access-role` service account
- **⚠️ LOCAL DEVELOPMENT ONLY** - Never enable in production or shared clusters

**Zero Resource Requests** (`kyvernoPolicies.zeroResourceRequests`)
- Sets resource requests to zero for pods
- Useful for local development with limited resources
- Not recommended for production use

### Enabling Policies (Local Development)

```yaml
conditionalPackageInstalls:
  kyverno: true

kyvernoPolicies:
  mountLocalAwsCreds: true
  zeroResourceRequests: true
```

### Production Alternatives

For production environments, use proper Kubernetes-native cloud authentication
instead of mounting credentials:

**AWS / EKS:**
- **IAM Roles for Service Accounts (IRSA)** - EKS native IAM integration
- **EKS Pod Identity** - Simplified IAM for pods
- **AWS Secrets Manager** - Store credentials securely with CSI driver
- **EC2 Instance Profiles** - Node-level credentials

**GCP / GKE:**
- **Workload Identity** - GKE-native binding of a Kubernetes ServiceAccount to a
  Google Service Account; the chart's GKE overlay
  ([`valuesGke.yaml`](./valuesGke.yaml)) annotates the migration console and
  Argo workflow-executor ServiceAccounts with
  `iam.gke.io/gcp-service-account` so RFS / metadata / snapshot pods can read
  and write GCS without static credentials. Set `gcp.project=<your-gcp-project>`
  when installing with this overlay (see
  [deployment/terraform/gcp/README.md](../../../../terraform/gcp/README.md) for the
  full walkthrough that provisions the required GSA and IAM bindings).

## Additional Documentation

- [Developer Guide](./DEVELOPER_GUIDE.md) - Development and debugging guidance

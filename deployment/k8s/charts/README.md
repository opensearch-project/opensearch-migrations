# Helm Charts

This directory contains four repository-owned charts. The `aggregates/` charts assemble deployment environments;
the `components/` charts provide separately installed build or load-test tooling.

For cluster setup and deployment steps, see the [Kubernetes deployment guide](../README.md).
Its [scripts reference](../README.md#scripts) describes the wrapper scripts used below.

## Chart reference

| Chart | What it installs | When to use it |
|-------|------------------|----------------|
| [`aggregates/migrationAssistantWithArgo`](aggregates/migrationAssistantWithArgo) | The migration console, workflow resources, and configured supporting charts such as Argo Workflows, Strimzi, and observability services. | The main migration environment. Use `kindTesting.sh` for local development, or stage the chart before installing it with Helm on an existing cluster. |
| [`aggregates/testClusters`](aggregates/testClusters) | An Elasticsearch source and OpenSearch target by default, with optional Solr source support. | Disposable development and integration-test clusters. The local kind flow installs it; use Helm directly when managing test clusters separately. |
| [`components/buildImages`](components/buildImages) | Image-build RBAC, an optional build Job, optional BuildKit pods, and an optional EKS Auto Mode build NodePool. | In-cluster image-build infrastructure, normally configured by the cloud BuildKit backend. Use Helm directly only when managing that infrastructure yourself. |
| [`components/k6LoadTest`](components/k6LoadTest) | The k6 operator, Argo load-test WorkflowTemplates, and supporting resources. | Opt-in load testing. Use `installK6Chart.sh` or a caller such as `deployCdcLoadTestConfig.sh`; direct Helm installation is also documented in the load-test guide. |

## Installation notes

### Migration Assistant

The source chart contains [`Chart.yaml.in`](aggregates/migrationAssistantWithArgo/Chart.yaml.in), not an installable
`Chart.yaml`. [`stageHelmChart.sh`](../stageHelmChart.sh) stages the chart and generated dashboards, then prints the
installable chart path. From the repository root:

```bash
ma_chart=$(./deployment/k8s/stageHelmChart.sh)
helm install --create-namespace -n ma ma "$ma_chart"
```

Supporting third-party charts are installed as separate releases by the chart's installer Job, rather than as
standard Helm dependencies. See the [chart README](aggregates/migrationAssistantWithArgo/README.md) and
[`values.yaml`](aggregates/migrationAssistantWithArgo/values.yaml) for configuration. Migration-specific resources
are managed by workflows; see [what Helm manages](../README.md#what-helm-manages-and-what-it-doesnt-manage).

### Test clusters

This chart is for testing, not production deployments. [`kindTesting.sh`](../kindTesting.sh) uses
[`localTestingCommon.sh`](../localTestingCommon.sh) to install it alongside Migration Assistant, with the local
`valuesOss.yaml` overlay. Install it directly when you need to create or change source/target test clusters without
redeploying the migration environment. Run `helm dependency update` against the chart directory before a direct
install. The [test-cluster README](aggregates/testClusters/README.md) describes the available values overlays,
including EKS, Solr, and no-auth configurations.

### Image builds

The [cloud BuildKit backend](../../../buildImages/backends/eksKubernetesBuildkit.sh), used by
[`aws-bootstrap.sh --build`](../aws/aws-bootstrap.sh), installs this chart with `skipBuildJob=true` and
`deployBuildkitPods=false`: Gradle drives the build from the host, and Docker Buildx manages the BuildKit pods.
The chart also supports a build Job and chart-managed BuildKit pods through its
[`values.yaml`](components/buildImages/values.yaml). Review those values before a direct Helm install, including
`namespace`, `registryEndpoint`, and the EKS-specific settings.

See the [cloud image-build guide](../../../buildImages/README-K8s.md) for the backend's prerequisites and usage.
Normal local kind builds use the [Docker-hosted build backend](../../../buildImages/README.md), not this chart.

### k6 load tests

This chart is **not a dependency of either aggregate**. A normal Migration Assistant installation does not install
k6. [`installK6Chart.sh`](../installK6Chart.sh) handles installation and removal, resolves runner/operator images,
and downloads the k6-operator chart dependency. The CDC load-test script and load-test automation use this wrapper.

The runtime and scenarios are packaged in the `migrations/k6_runner` image; the chart configures the workflow
profiles and Kubernetes resources. See the [load-test guide](../../../TrafficCapture/trafficLoadTest/README.md)
for image-build prerequisites, wrapper usage, and direct Helm installation instructions.

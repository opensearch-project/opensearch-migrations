# Kubernetes Deployment

Audience: This document is meant for **DEVELOPERS** looking to build/maintain a Kubernetes deployment of the Migration
Assistant tools from this (opensearch-migrations) repository to support customers that want to Migrate their
configurations and data from a source cluster to a target cluster. End-users should consult
the [Migration Assistant documentation](https://docs.opensearch.org/latest/migration-assistant/) for detailed instructions to
deploy and operate a production environment.

This README focuses on the helm installation of the [Migration Assistant](charts/aggregates/migrationAssistantWithArgo)
chart, which will install the migration console and resources required for it to perform migrations (e.g. Argo
Workflows, metrics collectors, etc).

For a map of the available deployment tools, see the [Helm chart reference](charts/README.md) and the
[scripts reference](#scripts) below.

**Notice**: The user is responsible for the cost of any underlying infrastructure required to operate the solution. We
welcome feedback and contributions to optimize costs.

## Deployment Architecture

See the [multi-cloud Kubernetes deployment architecture](multiCloudKubernetesDeployment.md) for the responsibility
boundary between cloud infrastructure and Helm, provider identity and snapshot flows, and connectivity to managed or
self-managed OpenSearch endpoints.

## Scripts

| Script                            | Purpose                                                                                         |
|-----------------------------------|-------------------------------------------------------------------------------------------------|
| buildSolr6Image.sh                | Builds a custom solr image and deploys it to the local image registry                           |
| deployCdcLoadTestConfig.sh        | Brings up a capture-and-replay (CDC) load-test pipeline by submitting a migration config        |
| fillLocalRegistry.sh              | Sets up local registry, builds and pushes images to that local registry                         |
| forwardAllServicePorts.sh         | Port-forwards all services to localhost to make them accessible from the host machine           |
| generateWorkflowSchemaArtifact.sh | Generates the workflow schema artifact                                                          |
| scripts/capture-replay-gameday.sh | Captures replay lag, key metrics, and bounded operational events for gameday diagnosis             |
| installK6Chart.sh                 | Installs or uninstalls the standalone k6 load-test chart (operator + scenarios + RBAC)          |
| kindCleanup.sh                    | Cleanups the loal kind deployment                                                               |
| kindTesting.sh                    | (Re)deploys a local kind cluster and installs the migration assistant with a source and target  |
| localTestingCommon.sh             | Contains shared code for kindTesting.sh and kindCleanup.sh                                      |
| package-transforms.sh             | Builds and pushes an OCI image containing user transform files                                  |
| update_deps.sh                    | Updates dependencies of helm charts                                                             |
| updateArgoWorkflowTemplate.sh     | Updates `clusterWorkflows.yaml` in case changes were made to it and need update in running argo |
| workflowWeb.sh                    | Starts and port-forwards the packaged Workflow Web UI from the migration console                 |

See the [kind instructions](#install-kind) below for more details about specific scripts.

`deployCdcLoadTestConfig.sh` is the one to reach for when you want a running capture proxy and
replayer locally, with k6 ready to drive traffic through them.

The installed Grafana and optional CloudWatch dashboards provide the capture/replay
operator views. This repository installs no alerts or notifications. The metric
catalog, log queries, decision trees, and gameday procedure are documented in
[Capture and replay observability operations](../../docs/captureAndReplay/observabilityOperations.md).
Use `scripts/capture-replay-gameday.sh baseline` to collect broker-derived consumer
lag, key metrics, and bounded operational events. For a tuple-sink outage, inspect
the pending-write and retrying-object populations together with
`replayOldestContextAgeByActivity{activity="comparingResults"}`; the latter is the
age of the oldest tuple whose durability result is still pending.

What it submits is a migration **config** (`configs/cdcLoadTest.yaml`, or your own with `-f`), not a
workflow: it feeds the config to `workflow configure edit --stdin` + `workflow submit` in the
migration console, and the console's config processor generates the Argo workflow from it. The
script then waits on the resulting CRs and installs the k6 chart. It is a driver over the supported
path rather than an alternate deployment mechanism — the same two console commands you would run by
hand.

Because the topology lives entirely in the config, any CDC shape is expressible without changing the
script: more proxies, more replayers, an S3 traffic source, an external Kafka. Resource names are
read back from the cluster rather than predicted, since the config processor composes them
(`<proxy>-topic`, `<proxy>-<target>-<replayer>`).

Run `kindTesting.sh` first — it expects the control plane and clusters to exist.

```bash
./deployCdcLoadTestConfig.sh up --dry-run   # show the config that would be submitted
./deployCdcLoadTestConfig.sh up             # submit + wait for the CRs to report Ready + install k6
./deployCdcLoadTestConfig.sh up --no-auth   # ... against clusters deployed with valuesNoAuth.yaml
./deployCdcLoadTestConfig.sh status         # CR phases, workflow phase, proxy endpoint
./deployCdcLoadTestConfig.sh down           # delete the migration resources + the k6 chart
```

## Quick Start

Run the source-install examples below from `deployment/k8s`. Build the chart after changing a dashboard generator or chart source:

```bash
ma_chart=$(./stageHelmChart.sh)
```

This runs `:deployment:k8s:stageMigrationAssistantHelmChart` and prints the installable chart directory. Release users can pass the published `.tgz` directly to Helm.

### EKS

If you're looking to use EKS as your Kubernetes cluster, follow the
[AWS deployment instructions](aws/README.md). You can provision the underlying
EKS Auto Mode infrastructure with either the existing CloudFormation workflow or
the additive [AWS Terraform module](../terraform/aws/README.md).

For an end-to-end walkthrough on EKS, see
[Quick start: self-managed Elasticsearch to Amazon OpenSearch with capture and replay](aws/quickstarts/selfManagedEsToAmazonOpenSearch/README.md).
It covers creating the source and target, configuring the migration, and observing it.

### GKE

If you're looking to use Google Kubernetes Engine (GKE) as your Kubernetes cluster,
the [GCP Terraform module](../terraform/gcp/README.md) provisions a GKE cluster, a GCS bucket for snapshots, and the
Google Service Account / Workload Identity bindings required by the migration workflows.

Terraform installs the chart as part of `terraform apply`. For a direct Helm install on an existing GKE cluster, use the GKE overlay
[valuesGke.yaml](charts/aggregates/migrationAssistantWithArgo/valuesGke.yaml):

```bash
helm install --create-namespace -n ma ma \
  "$ma_chart" \
  --values "$ma_chart/valuesGke.yaml" \
  --set gcp.project=<your-gcp-project>
```

GCS snapshot repositories are configured per-workflow at workflow-submission time (via the `gcs` snapshot type in the
workflow config) rather than at Helm-install time, in the same way S3 repositories are configured for EKS deployments.

### AKS

On Azure Kubernetes Service (AKS), the [Azure Terraform module](../terraform/azure/README.md) provisions the
cluster, Blob Storage for snapshots, and the Workload ID federation, and can install the chart. To install it
yourself, use the AKS overlay
[valuesAks.yaml](charts/aggregates/migrationAssistantWithArgo/valuesAks.yaml), passing the client ID of the
managed identity that Microsoft Entra Workload ID federates to the chart's service accounts:

```bash
helm install --create-namespace -n ma ma \
  "$ma_chart" \
  --values "$ma_chart/valuesAks.yaml" \
  --set azure.workloadIdentityClientId=<managed-identity-client-id> \
  --set azureStorageConfiguration.accountName=<storage-account>
```

To ship workload logs to Azure Monitor Logs instead of the shared logs volume, add
[valuesAksMonitor.yaml](charts/aggregates/migrationAssistantWithArgo/valuesAksMonitor.yaml). Fluent Bit's
`azure_logs_ingestion` output authenticates only with a Microsoft Entra application's client secret, so create that
application, give it the Monitoring Metrics Publisher role on the data collection rule, and store its secret in the
release namespace before installing. The file must not end with a newline:

```bash
kubectl create namespace ma
kubectl create secret generic azure-monitor-logs-credentials -n ma \
  --from-file=clientSecret=<path-to-client-secret-file>

helm install -n ma ma \
  "$ma_chart" \
  --values "$ma_chart/valuesAks.yaml" \
  --values "$ma_chart/valuesAksMonitor.yaml" \
  --set azure.workloadIdentityClientId=<managed-identity-client-id> \
  --set azureStorageConfiguration.accountName=<storage-account> \
  --set azure.monitor.tenantId=<tenant-id> \
  --set azure.monitor.clientId=<application-client-id> \
  --set azure.monitor.dceUrl=<ingestion-endpoint> \
  --set azure.monitor.dcrImmutableId=<dcr-immutable-id> \
  --set azure.monitor.tableName=<table-name>_CL
```

`dceUrl` takes either a data collection endpoint or the `logsIngestion` endpoint of a data collection rule created
with `"kind": "Direct"`, which needs no separate data collection endpoint unless you use private link. Each record
carries `TimeGenerated` and `log`, plus fields such as `level`, `namespace`, `pod`, and `container`. The data
collection rule's stream declaration decides which of them become table columns.

Fluent Bit reads the `azure.monitor` values when its pods start, so after changing them with `helm upgrade`, run
`kubectl rollout restart daemonset/fluent-bit -n ma`.

## Prerequisites

As a developer, you'll need to install

* Java Development Kit (JDK) 11-17
* [kubectl](https://kubernetes.io/docs/tasks/tools/)
* [helm](https://helm.sh/docs/intro/install/)

### Install docker (for kind)

Follow instructions [here](https://docs.docker.com/engine/install/) to set up Docker.

Docker images are built via the [:buildImages:buildImagesToRegistry](../../buildImages/README.md) project using Jib and
BuildKit (which requires docker's builders).

### Setup a Kubernetes cluster

We test our solution with kind and Amazon EKS. See [below](#install-kind) for more how to install kind
and [here](aws/README.md) for how to deploy an EKS cluster.

## Setup a Local Kubernetes Cluster

Creating a local Kubernetes cluster is useful for testing and developing a given deployment. There are a few different
tools for running a Kubernetes cluster locally. This documentation focuses on using [kind](https://kind.sigs.k8s.io/) to
run the local Kubernetes cluster.

### Install kind

Install `kind` from the upstream release or your package manager of choice. The `kindTesting.sh` script assumes the
cluster is created from
[kindClusterConfig.yaml](kindClusterConfig.yaml), which configures kind to pull project images from the local registry
mirror at `localhost:5001`.

The kind configs also label their nodes with `topology.kubernetes.io/zone`, as cloud providers do. The chart's
`workloadsNodePool.zoneSpread` setting (`preferred` by default, `required` in `valuesEks.yaml`) spreads RFS workers,
Kafka brokers, capture proxies and replayers across zones, and `required` cannot schedule onto nodes without that label. Under
`required`, `workloadsNodePool.zoneCount` (set by `aws-bootstrap.sh` from the cluster's subnets) becomes the spread's
`minDomains`, so a fleet that starts before every zone has a node waits for one instead of filling the zones that do. On minikube or
docker-desktop, label the nodes yourself before using `required`, e.g.
`kubectl label nodes --all topology.kubernetes.io/zone=local-a`.

Both local flows use the same docker-hosted backend:

* `kindTesting.sh` sources `buildImages/backends/dockerHostedBuildkit.sh`. It shares a single `docker-registry`
  container on the `local-migrations-network` Docker network. Host-side `docker buildx` pushes to `localhost:5001`;
  pods reference `docker-registry:5001`. Each kind node's containerd `hosts.toml` maps that name directly to the
  Docker host-gateway IP and permits plain HTTP. This avoids an extra Docker-network attachment and survives Docker
  restarts without relying on an appended `/etc/hosts` entry.
* EKS / GKE / AKS use `buildImages/backends/eksKubernetesBuildkit.sh`, which spins up amd64 + arm64 buildkit Pods
  directly via `docker buildx --driver=kubernetes` on the cluster's `build-nodepool`.

Those backend implementations live under [buildImages/backends](../../buildImages/backends), which keeps image-build
orchestration with the build tooling.

Because kind clusters share one `docker-registry` container, so image layers and the buildkit cache are reused across
them.

If you want the kind cluster to run on OrbStack instead of Docker Desktop, switch the active Docker context before
running the script so `docker` and
`kind` target the same backend.

Before running `kindTesting.sh` for the first time, check these requirements.

* Use kind v0.31.0 or later. The chart requires Kubernetes 1.35 or later, and older kind releases create clusters
  with an older Kubernetes version by default, so the chart install fails.
* Raise the host's inotify limits. kind nodes share the host kernel's limits, and Fluent Bit crashes with
  `Too many open files` when they are low.

  ```bash
  sudo sysctl -w fs.inotify.max_user_instances=512 fs.inotify.max_user_watches=524288
  ```

* Set up the migration console's Python environment. Building the migration console image generates the Workflow
  Web UI's OpenAPI document, which needs a Python environment that can import `console_link`.

  ```bash
  cd migrationConsole && PIPENV_VENV_IN_PROJECT=1 pipenv install --deploy
  ```

## Testing a Code Change in a Local kind Cluster

After `kindTesting.sh` has deployed the Migration Assistant, you don't need to rerun it for every change. Rebuild
only the image you changed, push it to the local registry, and restart the pods that use it.

`kindTesting.sh` installs every Migration Assistant image with the `latest` tag, or with `LOCAL_IMAGE_TAG` if you set
it, and with `pullPolicy: Always`. It passes the same policy to the pods that workflows create. A pod pulls the newest
image for its tag whenever it starts, so pods started after the push run your change. Pods that are already running
keep the old image until they restart.

### 1. Rebuild the image you changed

Run the Gradle task for the changed image from the repository root.

| Code you changed | Gradle task |
|------------------|-------------|
| Migration console (`migrationConsole`), the Workflow Web UI, or the workflow templates and config processor in `orchestrationSpecs` | `:buildKit_migrationConsole_amd64` |
| Reindex-from-Snapshot (`DocumentsFromSnapshotMigration` and the libraries it uses) | `:buildKit_reindexFromSnapshot_amd64` |
| Traffic replayer | `:TrafficCapture:trafficReplayer:jib_amd64` |
| Capture proxy | `:TrafficCapture:trafficCaptureProxyServer:jib_amd64` |

Pass the same builder and registry that `kindTesting.sh` uses. This example rebuilds the migration console.

```bash
./gradlew :buildKit_migrationConsole_amd64 -Pbuilder=builder-kind-ma -PregistryEndpoint=localhost:5001
```

On an arm64 machine, such as Apple Silicon, replace `_amd64` with `_arm64`. Without a suffix, the task builds the image
for both architectures, which takes longer and isn't needed for a local cluster.

If you set `KIND_CLUSTER_NAME`, the builder is `builder-kind-<cluster name>`, and the kube context in the commands below
is `kind-<cluster name>`. Always pass `-Pbuilder`, because without it Gradle derives the builder name from your current
kube context, which may point at a different cluster.

If you set `LOCAL_IMAGE_TAG` when you ran `kindTesting.sh`, pass the same tag to the build. Otherwise the build pushes
`latest`, and the cluster doesn't pick up your change.

```bash
./gradlew :buildKit_migrationConsole_amd64 -Pbuilder=builder-kind-ma -PregistryEndpoint=localhost:5001 \
  -PimageVersion=<your LOCAL_IMAGE_TAG> -PimageVersionOnly=true
```

Each task rebuilds the image and the base images it depends on, then pushes the image to the local registry. A
migration console rebuild takes about a minute when nothing else has changed.

### 2. Run the new image

* **Migration console.** Restart the console so it pulls the new image.

  ```bash
  kubectl --context kind-ma -n ma rollout restart statefulset/migration-console
  kubectl --context kind-ma -n ma rollout status statefulset/migration-console
  ```

* **Workflow templates.** The workflow templates are built into the migration console image, but a Helm hook
  applies them to the cluster, so restarting the console does not update them. Build the chart and run a Helm
  upgrade to apply them. `--reuse-values` keeps the image settings that `kindTesting.sh` passed on its command line.

  ```bash
  cd deployment/k8s
  ma_chart=$(./stageHelmChart.sh)
  helm --kube-context kind-ma -n ma upgrade ma "$ma_chart" --reuse-values --wait --timeout 10m
  ```

* **Reindex-from-Snapshot, traffic replayer and capture proxy.** Workflows create these pods, and new pods use the
  new image. Submit a new workflow, or delete the running pods so their Deployments recreate them with the new
  image.

* **Helm chart changes.** Rerun `kindTesting.sh`. It reuses the existing cluster, rebuilds and pushes the images,
  skipping build steps that are up to date, and upgrades both Helm releases with the right values. It doesn't
  restart pods whose specification is unchanged, so if you also changed the migration console, restart it as
  shown above.

To confirm that a pod runs the new image, check that its image digest changes after the restart.

```bash
kubectl --context kind-ma -n ma get pod migration-console-0 -o jsonpath='{.status.containerStatuses[0].imageID}'
```

## Deploying

### What Helm Manages (and what it doesn't manage)

The Migration Assistant is a solution that utilizes a number of different tools at different points in a migration -
taking snapshots, migrating metadata, documents, and orchestrating live capture replays - all of which are done by
various containers that are orchestrated together with the help of Argo Workflows. Migrations are performed by running
argo workflows via the migration console. Argo workflows manages deploying the resources for each of the phases of a
migration. Helm manages bootstrapping the Argo Workflows environment into the K8s cluster and configuring the other
resources that are used by those workflows (configmaps, RBAC policies, and the migration console).

Helm installations are unaware of the source and target environments. Those are workflow configurations
that are used dynamically every time that a workflow is executed. Configuration
options for Helm include features like metrics & log management, test/diagnostic features (localstack, jaeger, etc.),
and low-level configurations for Argo Workflows and other critical resources.

Helm allows users to upgrade their charts - which means updating deployed resources - by supplying new values to
override the old ones. Helm provides a number of tools (optional flags) to understand how values affect the final
resources. However, this solution attempts to minimize what needs to be configured a priori, making volatile
configurations to be managed dynamically by argo rather than by Helm.

Lastly, to minimize the user-involvement in Helm even more, the migrationAssistantWithArgo chart itself has no direct
dependencies, which can be burdensome to update and manage. Instead, the top-level ("umbrella") chart installs dependent
chart itself spins up a job to separately install each of the configured helm charts, followed by configuring its own
resources (workflow templates, configmaps, stateful sets, etc).

### Migration Assistant environment

The [Migration Assistant](charts/aggregates/migrationAssistantWithArgo) helm chart consists of:

* The Migration Console stateful set (a shell for users to run workflow commands to perform migration tasks)
* Argo Workflows (used by the workflow commands to dynamically provision and manage resources that perform a migration)
* Strimzi (to create Kafka clusters)
* Observability services - Prometheus, Jaeger, and Grafana

During startup, the migration console pod runs a `workflow-schema-generator`
init container after the Strimzi operator is available. That init container reads the live Strimzi OpenAPI schema from
the cluster, builds the unified migration workflow schema, and writes the resulting
`workflowMigration.schema.json` and `sample.yaml` into a shared in-pod volume. The main migration console container then
uses those generated files for workflow-config validation.

Run this to install this chart to a new K8s namespace named 'ma'

```bash
ma_chart=$(./stageHelmChart.sh)
helm install --create-namespace -n ma ma "$ma_chart"
```

To see what has been installed, run

```bash
kubectl get all -n ma
```

There's also a utility chart to install source and target test clusters that can be deployed with

```shell
helm install tc -n ma charts/aggregates/testClusters
```

Notice that all resources are deployed within the same namespace as that makes the authorization models easier to
manage.

### Workflow Web UI

The migration-console image packages the FastAPI server and compiled React application
together. For a local kind deployment, start the server inside the console pod and
forward its single browser-facing port:

```shell
./workflowWeb.sh start --kubectl-context kind-ma --namespace ma
```

Open `http://127.0.0.1:8000`. The frontend, REST API, API documentation at
`/api/docs`, and server-sent event stream all use that origin. FastAPI accesses Argo
and Kubernetes from inside the pod, so developers do not need to forward either one
to the host.

The port-forward remains in the foreground and is restarted when `kubectl` exits
unexpectedly. In another terminal, inspect or stop the in-pod process with:

```shell
./workflowWeb.sh status --kubectl-context kind-ma --namespace ma
./workflowWeb.sh logs --kubectl-context kind-ma --namespace ma
./workflowWeb.sh logs --kubectl-context kind-ma --namespace ma --follow
./workflowWeb.sh stop --kubectl-context kind-ma --namespace ma
```

Pass `--local-port` to use a local port other than 8000. This helper is a developer
convenience and currently starts the server with `kubectl exec`; the Helm chart does
not run it automatically.

### Configuration

Helm charts are configured by substituting values into yaml templates to produce K8s manifests (such as pods,
configmaps, etc.). Charts include default values in the chart's values.yaml file. The migrationAssistantWithArgo chart
provides an alternate set of values
([valuesEks.yaml](../k8s/charts/aggregates/migrationAssistantWithArgo/valuesEks.yaml))
that can be specified with files that can be specified with the -f flag to change how resources will be rendered. Check
the helm [documentation](https://helm.sh/docs/intro/using_helm#customizing-the-chart-before-installing) for more details
about configuring charts.

## Uninstalling

To show all helm deployments

```shell
helm list
```

To uninstall a particular helm deployment

```shell
helm uninstall <deployment_name>
```

## Manual AWS Add-ons Setup

The [CloudFormation](#eks) generated and deployed will configure all the interfaces that the Migration Assistant needs.
Here are some examples of how to configure K8s drivers/providers manually.

#### Setting up EBS driver to dynamically provision PVs

```shell
# To check if any IAM OIDC provider is configured:
aws iam list-open-id-connect-providers
# If none exist, create one:
eksctl utils associate-iam-oidc-provider --cluster <cluster_name> --approve
# Create IAM role for service account in order to use EBS CSI driver in EKS
# This currently creates a CFN stack and may 
eksctl create iamserviceaccount \
    --name ebs-csi-controller-sa \
    --namespace kube-system \
    --cluster <cluster_name> \
    --role-name AmazonEKS_EBS_CSI_DriverRole \
    --role-only \
    --attach-policy-arn arn:aws:iam::aws:policy/service-role/AmazonEBSCSIDriverPolicy \
    --approve
# Install add-on to EKS cluster using the created IAM role for the service account
eksctl create addon --cluster <cluster_name> --name aws-ebs-csi-driver --version latest --service-account-role-arn <role_arn> --force
# Create StorageClass to dynamically provision persistent volumes (PV)
kubectl apply -f aws/storage-class-ebs.yml
```

#### Setting up EFS driver to dynamically provision PVs

```shell
export cluster_name=<cluster_name>
export role_name=AmazonEKS_EFS_CSI_DriverRole
eksctl create iamserviceaccount \
    --name efs-csi-controller-sa \
    --namespace kube-system \
    --cluster $cluster_name \
    --role-name $role_name \
    --role-only \
    --attach-policy-arn arn:aws:iam::aws:policy/service-role/AmazonEFSCSIDriverPolicy \
    --approve
TRUST_POLICY=$(aws iam get-role --role-name $role_name --query 'Role.AssumeRolePolicyDocument' | \
    sed -e 's/efs-csi-controller-sa/efs-csi-*/' -e 's/StringEquals/StringLike/')
aws iam update-assume-role-policy --role-name $role_name --policy-document "$TRUST_POLICY"
eksctl create addon --cluster $cluster_name --name aws-efs-csi-driver --version latest --service-account-role-arn <role_arn> --force
kubectl apply -f aws/storage-class-efs.yml
```

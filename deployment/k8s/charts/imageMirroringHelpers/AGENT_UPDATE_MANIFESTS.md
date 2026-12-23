# Agent Prompt: Update ECR Mirror Manifests After Chart Changes

## Context

The Migration Assistant deploys on air-gapped EKS clusters by mirroring all
public container images and helm charts to a private ECR registry. The image
and chart lists are maintained in version-locked manifest files.

## Files You'll Be Working With

```
deployment/k8s/charts/aggregates/migrationAssistantWithArgo/
  infra/mirror/
    private-ecr-manifest.yaml      # Production images + charts
  scripts/
    generatePrivateEcrValues.sh    # Helm values overrides for ECR
    mirrorToEcr.sh                 # Copies everything to ECR
deployment/k8s/charts/aggregates/testClusters/
  testClustersEcrManifest.sh       # Test cluster images + charts
deployment/k8s/charts/imageMirroringHelpers/
  verifyNoPublicImages.sh          # Validates no public refs remain
  updateEcrManifest.sh             # Discovery script (helper)
  values.yaml                     # Chart defaults (images section)
  templates/resources/
    imageConfigmap.yaml            # Configmap for workflow images
```

## When To Run This

After ANY of these changes:
- Chart version bumped in `values.yaml` (e.g., cert-manager 1.17.2 → 1.18.0)
- New chart added or removed from `conditionalPackageInstalls`
- Image tag changed in any template or values file
- New template added that references a container image

## Step-by-Step Process

### 1. Discover all images from helm charts

For each chart in `values.yaml` under `charts:`, pull it and extract images:

```bash
helm pull <chart> --repo <repo> --version <version> --untar
helm template test <chart>/ 2>/dev/null | grep 'image:' | sed 's/.*image:\s*//' | tr -d '"' | sort -u
rm -rf <chart>/
```

Do this for ALL charts, not just production ones. Check `conditionalPackageInstalls`
in both `values.yaml` and `valuesEks.yaml` to see the entire range of what can be enabled.

### 2. Check for runtime images not in helm template output

These operators pull images at runtime that don't appear in `helm template`:

| Operator | Runtime images | How to find |
|----------|---------------|-------------|
| strimzi | kafka, kafka-bridge, maven-builder, buildah | `helm template` → grep `STRIMZI_` env vars |
| prometheus-operator | thanos sidecar | Check `thanosRuler` in kube-prometheus-stack values |
| prometheus-operator | config-reloader, thanos | `--prometheus-config-reloader=` / `--thanos-default-base-image=` operator args |
| kube-prometheus-stack | grafana sidecar (`kiwigrid/k8s-sidecar`) | In grafana sub-chart values |
| kube-prometheus-stack | CRD upgrade job (`busybox`, `kubectl`) | `crds.upgradeJob` in kube-prometheus-stack values |

### 3. Check orchestrationSpecs for images

```bash
grep -rn 'image:' orchestrationSpecs/packages/migration-workflow-templates/src/ | grep -v test
```

Any hardcoded image should be made configurable via the `migration-image-config`
configmap (see `imageConfigmap.yaml` and `imageDefinitions.ts`).

### 4. Check the top-level chart templates

```bash
ma_chart=$(./deployment/k8s/stageHelmChart.sh)
helm template test "$ma_chart" --kube-version 1.35.0 \
  -f .../values.yaml -f .../valuesEks.yaml \
  --set stageName=x --set aws.region=x --set aws.account=x \
  2>/dev/null | grep 'image:' | sort -u
```

### 5. Update the manifest files

**`infra/mirror/private-ecr-manifest.yaml`**: All production images + charts. Format:
```yaml
charts:
  # Format: "name|version|repository"
  - "cert-manager|1.17.2|https://charts.jetstack.io"
images:
  # component
  - "registry/path:tag"
```

**`testClustersEcrManifest.sh`**: Only test cluster images (elasticsearch, opensearch).

### 6. Update `generatePrivateEcrValues.sh`

For each chart, add image overrides that point to `${M}/<original-registry>/<path>`.
Follow the existing patterns in the file — each chart has a different values schema
for image configuration. Pull the chart and check its `values.yaml` to find the
correct keys.

### 7. Verify

```bash
./scripts/verifyNoPublicImages.sh <any-ecr-host>
```

This renders the helm template with the ECR values and checks that no `image:`
fields reference public registries (docker.io, quay.io, registry.k8s.io, etc.).

If it reports violations, add the missing overrides to `generatePrivateEcrValues.sh`.

### 8. Test on isolated cluster

Deploy to an isolated subnet (no NAT/IGW) with:
```bash
./aws-bootstrap.sh \
  --deploy-import-vpc-cfn --build \
  --create-vpc-endpoints --stack-name ... --stage ... \
  --vpc-id ... --subnet-ids ... --region ...
```

Watch for `ImagePullBackOff` pods — each one means a missing image in the manifest.
Add it, re-mirror, and retry until all pods are Running.

## Common Mistakes

1. Forgetting runtime images (strimzi kafka, thanos sidecar)
2. Using full URL in `repository` when chart expects `registry` + `repository` split
3. Writing a chart version in `values.yaml` that differs from the published form (e.g. dropping cert-manager's `v` prefix) — OCI mirrors pull charts by exact tag
4. Missing the `docker.io/` prefix — images like `busybox:latest` are actually `docker.io/library/busybox:latest`
5. Not checking the `testClusters` and `buildImages` manifests separately

---

# Agent Prompt: Convert Helm Chart DockerHub Images to mirror.gcr.io

When pulling images referenced by helm charts, convert DockerHub images to use
Google's `mirror.gcr.io` to avoid Docker Hub rate limits.

## How to convert

Replace the `docker.io` registry with `mirror.gcr.io`:
- `docker.io/library/<image>:<tag>` → `mirror.gcr.io/library/<image>:<tag>`
- `docker.io/<namespace>/<image>:<tag>` → `mirror.gcr.io/<namespace>/<image>:<tag>`
- Bare names like `busybox:latest` → `mirror.gcr.io/library/busybox:latest`

## Verify locally

Before committing, confirm the image exists on the mirror:

```bash
docker pull mirror.gcr.io/library/<image>:<tag>
# or for namespaced images:
docker pull mirror.gcr.io/<namespace>/<image>:<tag>
```

If the pull fails, the image is not mirrored — leave it as-is.

### Deployment
This directory is aimed at housing deployment/distribution methods for various migration related images and infrastructure. It is not specific to any given platform and should be expanded to more platforms as needed. 

**Notice**: The user is responsible for the cost of any underlying infrastructure required to operate the solution. We welcome feedback and contributions to optimize costs.

### Deploying the Migration Assistant (EKS) Solution

Current and future development of the Migration Assistant is built upon Kubernetes (K8s).  
See the [user guide](https://docs.opensearch.org/latest/migration-assistant/migration-phases/deploy/deploy-on-amazon-eks/) for instructions 
to install Migration Assistant into EKS.  
Use the additive [AWS Terraform module](./terraform/aws/README.md) to provision
the EKS infrastructure without CloudFormation, or see the existing
[AWS Kubernetes deployment](./k8s/aws/README.md) for the CloudFormation/bootstrap
workflow.

### Deploying the Migration Assistant (GKE) Solution

The Migration Assistant can also be deployed to Google Kubernetes Engine (GKE) using
the GCP Terraform module, which provisions a GKE cluster, GCS snapshot bucket, and
the Google Service Account / Workload Identity bindings required by the migration
workflows. The Helm chart is installed with the GKE-specific overlay
[`valuesGke.yaml`](./k8s/charts/aggregates/migrationAssistantWithArgo/valuesGke.yaml).

See [deployment/terraform/gcp/README.md](./terraform/gcp/README.md) for the full
walkthrough, and [deployment/k8s/README.md](./k8s/README.md#gke) for the GKE
Kubernetes quick start.

### Deploying the Migration Assistant (AKS) Solution

The Migration Assistant can also be deployed to Azure Kubernetes Service (AKS) using
the Azure Terraform module, which provisions an AKS cluster, a Blob Storage account for
snapshots, and the Microsoft Entra Workload ID federation required by the migration
workflows. The Helm chart is installed with the AKS-specific overlay
[`valuesAks.yaml`](./k8s/charts/aggregates/migrationAssistantWithArgo/valuesAks.yaml).

See [deployment/terraform/azure/README.md](./terraform/azure/README.md) for the full
walkthrough, and [deployment/k8s/README.md](./k8s/README.md#aks) for the AKS
Kubernetes quick start.

### Deploying Migration solution with Docker

A containerized end-to-end solution (including a source and target cluster as well as the migration services) can be deployed locally using the
[Docker Solution](../TrafficCapture/dockerSolution/README.md).

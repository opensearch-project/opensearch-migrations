variable "subscription_id" {
  description = "Azure subscription in which to create the Migration Assistant infrastructure. Default null uses ARM_SUBSCRIPTION_ID or the Azure CLI's current subscription."
  type        = string
  default     = null
}

variable "location" {
  description = "Azure region in which to create the Migration Assistant infrastructure."
  type        = string
  default     = "eastus"
}

variable "stage" {
  description = "Short identifier used in resource names. Use a unique value for each deployment in a region."
  type        = string
  default     = "dev"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,15}$", var.stage))
    error_message = "stage must start with a lowercase letter, contain only lowercase letters, numbers, or hyphens, and be at most 16 characters."
  }
}

variable "resource_group_name" {
  description = "Name of the resource group the module creates. Default null uses ma-<stage>-<location>."
  type        = string
  default     = null
}

variable "kubernetes_version" {
  description = "AKS Kubernetes version. The chart requires 1.35 or later."
  type        = string
  default     = "1.35"
}

variable "vnet_cidr" {
  description = "Address space of the virtual network the module creates."
  type        = string
  default     = "10.212.0.0/16"

  validation {
    condition     = can(cidrhost(var.vnet_cidr, 0))
    error_message = "vnet_cidr must be a valid CIDR block."
  }
}

variable "aks_subnet_cidr" {
  description = "Address range of the AKS node subnet. It must be inside vnet_cidr. Pods use Azure CNI overlay addresses, not this range."
  type        = string
  default     = "10.212.0.0/20"

  validation {
    condition     = can(cidrhost(var.aks_subnet_cidr, 0))
    error_message = "aks_subnet_cidr must be a valid CIDR block."
  }
}

variable "pod_cidr" {
  description = "Pod address range for Azure CNI overlay. Default null uses the AKS default, 10.244.0.0/16. It must not overlap a peered network; changing it replaces the cluster."
  type        = string
  default     = null

  validation {
    condition     = var.pod_cidr == null || can(cidrhost(var.pod_cidr, 0))
    error_message = "pod_cidr must be a valid CIDR block."
  }
}

variable "private_endpoint_subnet_cidr" {
  description = "Address range of the subnet for private endpoints, inside vnet_cidr; change it with vnet_cidr. The subnet is created only when a private endpoint is configured."
  type        = string
  default     = "10.212.16.0/27"

  validation {
    condition     = can(cidrhost(var.private_endpoint_subnet_cidr, 0))
    error_message = "private_endpoint_subnet_cidr must be a valid CIDR block."
  }
}

variable "source_connectivity" {
  description = <<-EOT
    Private connectivity for the source-read leg. mode = none (default) | private_endpoint | vnet_peering.
    private_endpoint connects to the provider's Private Link Service by private_link_service_id or
    private_link_service_alias (a connection by alias waits for the provider's approval and sends
    request_message, by default "Migration Assistant source connection"), with an optional dns_name resolved
    through a private DNS zone named for it (or dns_zone_domain). vnet_peering creates our side of a peering to
    remote_virtual_network_id; the remote owner creates the other side.
  EOT
  type = object({
    mode = optional(string, "none")
    # private_endpoint:
    private_link_service_id    = optional(string)
    private_link_service_alias = optional(string)
    request_message            = optional(string)
    dns_name                   = optional(string)
    dns_zone_domain            = optional(string)
    # vnet_peering:
    remote_virtual_network_id = optional(string)
  })
  default = { mode = "none" }

  validation {
    condition     = contains(["none", "private_endpoint", "vnet_peering"], var.source_connectivity.mode)
    error_message = "source_connectivity.mode must be one of: none, private_endpoint, vnet_peering."
  }

  validation {
    condition     = var.source_connectivity.mode != "private_endpoint" || (try(var.source_connectivity.private_link_service_id, null) == null) != (try(var.source_connectivity.private_link_service_alias, null) == null)
    error_message = "source_connectivity requires exactly one of private_link_service_id or private_link_service_alias when mode = private_endpoint."
  }

  validation {
    condition     = var.source_connectivity.mode != "vnet_peering" || try(var.source_connectivity.remote_virtual_network_id, null) != null
    error_message = "source_connectivity.remote_virtual_network_id is required when mode = vnet_peering."
  }
}

variable "target_connectivity" {
  description = "Private connectivity for the target-write leg; same fields as source_connectivity. A target already inside the migration virtual network needs neither: leave mode = none."
  type = object({
    mode = optional(string, "none")
    # private_endpoint:
    private_link_service_id    = optional(string)
    private_link_service_alias = optional(string)
    request_message            = optional(string)
    dns_name                   = optional(string)
    dns_zone_domain            = optional(string)
    # vnet_peering:
    remote_virtual_network_id = optional(string)
  })
  default = { mode = "none" }

  validation {
    condition     = contains(["none", "private_endpoint", "vnet_peering"], var.target_connectivity.mode)
    error_message = "target_connectivity.mode must be one of: none, private_endpoint, vnet_peering."
  }

  validation {
    condition     = var.target_connectivity.mode != "private_endpoint" || (try(var.target_connectivity.private_link_service_id, null) == null) != (try(var.target_connectivity.private_link_service_alias, null) == null)
    error_message = "target_connectivity requires exactly one of private_link_service_id or private_link_service_alias when mode = private_endpoint."
  }

  validation {
    condition     = var.target_connectivity.mode != "vnet_peering" || try(var.target_connectivity.remote_virtual_network_id, null) != null
    error_message = "target_connectivity.remote_virtual_network_id is required when mode = vnet_peering."
  }
}

variable "api_server_authorized_ip_ranges" {
  description = "CIDR ranges allowed to reach the public AKS API server. Default [] allows any address. Include the host that runs Terraform, kubectl, and the Helm install."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for cidr in var.api_server_authorized_ip_ranges : can(cidrhost(cidr, 0))])
    error_message = "api_server_authorized_ip_ranges must contain valid CIDR blocks."
  }
}

variable "private_cluster_enabled" {
  description = <<-EOT
    Give the AKS API server only a private endpoint in the migration virtual network. Default false preserves
    current behavior. When true, Terraform (including deploy_helm and enable_azure_monitor_logs, which use the
    Kubernetes API), kubectl, and Helm must run from a host that can reach the virtual network, such as a peered
    network, a VPN, or Azure Bastion; this module does not provision one. Changing it replaces the cluster.
  EOT
  type        = bool
  default     = false
}

variable "node_vm_size" {
  description = "VM size of the AKS node pool. Standard_D4ps_v5 (arm64) also works when the images are built for arm64."
  type        = string
  default     = "Standard_D4s_v5"
}

variable "node_min_count" {
  description = "Minimum number of nodes in the autoscaling node pool."
  type        = number
  default     = 3
}

variable "node_max_count" {
  description = "Maximum number of nodes in the autoscaling node pool."
  type        = number
  default     = 6
}

variable "create_storage_account" {
  description = "Create the storage account that holds snapshots and workflow artifacts. When false, existing_storage_account_name and existing_storage_account_resource_group_name are required."
  type        = bool
  default     = true
}

variable "existing_storage_account_name" {
  description = "Existing storage account to use when create_storage_account is false."
  type        = string
  default     = null
}

variable "existing_storage_account_resource_group_name" {
  description = "Resource group of existing_storage_account_name."
  type        = string
  default     = null
}

variable "storage_connectivity" {
  description = <<-EOT
    Private access to the storage account. mode = none (default) | private_endpoint. private_endpoint adds a
    Blob private endpoint in the migration virtual network with the privatelink.blob.core.windows.net private
    DNS zone, so pods reach the account over it. disable_public_access also turns off the account's public
    endpoint; only for an account this module creates, and clients outside the virtual network lose access.
  EOT
  type = object({
    mode                  = optional(string, "none")
    disable_public_access = optional(bool, false)
  })
  default = { mode = "none" }

  validation {
    condition     = contains(["none", "private_endpoint"], var.storage_connectivity.mode)
    error_message = "storage_connectivity.mode must be one of: none, private_endpoint."
  }

  validation {
    condition     = !var.storage_connectivity.disable_public_access || var.storage_connectivity.mode == "private_endpoint"
    error_message = "storage_connectivity.disable_public_access requires mode = private_endpoint, or pods cannot reach the account."
  }
}

variable "storage_container_name" {
  description = "Blob container for snapshots and workflow artifacts. Terraform creates it in a storage account it creates; in an existing account, the chart creates it if it is missing."
  type        = string
  default     = "migration-snapshots"
}

variable "namespace" {
  description = "Kubernetes namespace and Helm release name for the Migration Assistant."
  type        = string
  default     = "ma"
}

variable "workload_identity_service_accounts" {
  description = "Kubernetes service accounts in namespace that receive a federated credential for the workload identity."
  type        = set(string)
  default = [
    "migrations-service-account",
    "argo-workflow-executor",
    "argo-test-workflow-executor",
    "migration-console-access-role",
    "argo-server",
  ]
}

variable "enable_azure_monitor_logs" {
  description = <<-EOT
    Ship workload logs to Azure Monitor Logs through valuesAksMonitor.yaml. Creates a Log
    Analytics workspace, a custom table, a data collection rule, and a Microsoft Entra
    application whose client secret fluent-bit uses, stored in Terraform state. Default false
    keeps logs on the shared logs volume.
  EOT
  type        = bool
  default     = false
}

variable "azure_monitor_private_link" {
  description = <<-EOT
    Send workload logs to Azure Monitor over Private Link when enable_azure_monitor_logs is true. Adds a data
    collection endpoint with public access off, an Azure Monitor Private Link Scope with private-only ingestion,
    a private endpoint, and its private DNS zones. Queries stay open so the portal works from outside the virtual
    network. fluent-bit still authenticates with Microsoft Entra ID over the public endpoint.
  EOT
  type        = bool
  default     = false
}

variable "log_analytics_retention_in_days" {
  description = "Retention of the Log Analytics workspace when enable_azure_monitor_logs is true."
  type        = number
  default     = 30
}

variable "deploy_helm" {
  description = "Install the Migration Assistant Helm chart after the cluster is ready."
  type        = bool
  default     = false
}

variable "migration_assistant_version" {
  description = "Image tag used when deploy_helm is true. The tag must exist for all Migration Assistant images in the registry named by acr_name (<login server>/migrations/*), or without acr_name in public.ecr.aws/opensearchproject/*. A backfill on AKS needs a release later than 3.4.2."
  type        = string
  default     = null
}

variable "acr_name" {
  description = "Optional existing Azure Container Registry holding the Migration Assistant images; without it, deploy_helm uses the published images from public ECR. The cluster is granted AcrPull on it, also with deploy_helm = false, for a chart installed separately."
  type        = string
  default     = null
}

variable "acr_resource_group_name" {
  description = "Resource group of the registry named by acr_name."
  type        = string
  default     = null
}

variable "helm_timeout_seconds" {
  description = "How long Terraform waits for the Helm release to become ready."
  type        = number
  default     = 1500
}

variable "tags" {
  description = "Additional tags applied to every Azure resource the module creates."
  type        = map(string)
  default     = {}
}

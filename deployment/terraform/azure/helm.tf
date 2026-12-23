locals {
  chart_source_dir = "${path.module}/../../k8s/charts/aggregates/migrationAssistantWithArgo"
  image_registry   = var.acr_name != null ? "${data.azurerm_container_registry.images[0].login_server}/migrations" : null

  # Without a registry, the published images from public ECR.
  image_repositories = local.image_registry != null ? {
    capture_proxy         = "${local.image_registry}/capture_proxy"
    traffic_replayer      = "${local.image_registry}/traffic_replayer"
    reindex_from_snapshot = "${local.image_registry}/reindex_from_snapshot"
    migration_console     = "${local.image_registry}/migration_console"
    } : {
    capture_proxy         = "public.ecr.aws/opensearchproject/opensearch-migrations-traffic-capture-proxy"
    traffic_replayer      = "public.ecr.aws/opensearchproject/opensearch-migrations-traffic-replayer"
    reindex_from_snapshot = "public.ecr.aws/opensearchproject/opensearch-migrations-reindex-from-snapshot"
    migration_console     = "public.ecr.aws/opensearchproject/opensearch-migrations-console"
  }

  monitor_helm_values = var.enable_azure_monitor_logs ? [
    {
      name  = "azure.monitor.tenantId"
      value = data.azurerm_client_config.current.tenant_id
    },
    {
      name  = "azure.monitor.clientId"
      value = azuread_application_registration.monitor[0].client_id
    },
    {
      name  = "azure.monitor.dceUrl"
      value = local.monitor_logs_ingestion_endpoint
    },
    {
      name  = "azure.monitor.dcrImmutableId"
      value = azurerm_monitor_data_collection_rule.migration[0].immutable_id
    },
    {
      name  = "azure.monitor.tableName"
      value = local.monitor_table_name
    },
  ] : []
}

# Not tied to deploy_helm: a chart installed outside Terraform (for example on a private cluster) pulls from here too.
data "azurerm_container_registry" "images" {
  count = var.acr_name != null ? 1 : 0

  name                = var.acr_name
  resource_group_name = var.acr_resource_group_name

  lifecycle {
    precondition {
      condition     = var.acr_resource_group_name != null
      error_message = "acr_resource_group_name is required when acr_name is set."
    }
  }
}

# AKS creates the kubelet identity as <cluster>-agentpool in the node resource group.
data "azurerm_user_assigned_identity" "kubelet" {
  count = var.acr_name != null ? 1 : 0

  name                = "${azurerm_kubernetes_cluster.migration.name}-agentpool"
  resource_group_name = azurerm_kubernetes_cluster.migration.node_resource_group
}

resource "azurerm_role_assignment" "aks_acr_pull" {
  count = var.acr_name != null ? 1 : 0

  scope                = data.azurerm_container_registry.images[0].id
  role_definition_name = "AcrPull"
  principal_id         = data.azurerm_user_assigned_identity.kubelet[0].principal_id

  # Any change to the cluster defers the identity lookup to apply, which would replace this
  # assignment. Only a new cluster has a new kubelet identity, so replace it only then.
  lifecycle {
    ignore_changes       = [principal_id]
    replace_triggered_by = [azurerm_kubernetes_cluster.migration.id]
  }
}

resource "helm_release" "migration_assistant" {
  count = var.deploy_helm ? 1 : 0

  name             = var.namespace
  namespace        = var.namespace
  create_namespace = !var.enable_azure_monitor_logs
  chart            = "${path.module}/../../k8s/build/helm-staging/migrationAssistantWithArgo"
  timeout          = var.helm_timeout_seconds
  wait             = true
  cleanup_on_fail  = true

  values = concat(
    [file("${local.chart_source_dir}/valuesAks.yaml")],
    var.enable_azure_monitor_logs ? [file("${local.chart_source_dir}/valuesAksMonitor.yaml")] : [],
  )

  set = concat([
    {
      name  = "azure.workloadIdentityClientId"
      value = azurerm_user_assigned_identity.migration.client_id
    },
    {
      name  = "azureStorageConfiguration.accountName"
      value = local.storage_account_name
    },
    {
      name  = "azureStorageConfiguration.containerName"
      value = local.container_name
    },
    {
      # Terraform owns the container when it creates the account.
      name  = "azureStorageConfiguration.create"
      value = tostring(!var.create_storage_account)
    },
    {
      name  = "images.captureProxy.repository"
      value = local.image_repositories.capture_proxy
    },
    {
      name  = "images.captureProxy.tag"
      value = var.migration_assistant_version
    },
    {
      name  = "images.trafficReplayer.repository"
      value = local.image_repositories.traffic_replayer
    },
    {
      name  = "images.trafficReplayer.tag"
      value = var.migration_assistant_version
    },
    {
      name  = "images.reindexFromSnapshot.repository"
      value = local.image_repositories.reindex_from_snapshot
    },
    {
      name  = "images.reindexFromSnapshot.tag"
      value = var.migration_assistant_version
    },
    {
      name  = "images.migrationConsole.repository"
      value = local.image_repositories.migration_console
    },
    {
      name  = "images.migrationConsole.tag"
      value = var.migration_assistant_version
    },
    {
      name  = "images.installer.repository"
      value = local.image_repositories.migration_console
    },
    {
      name  = "images.installer.tag"
      value = var.migration_assistant_version
    },
  ], local.monitor_helm_values)

  lifecycle {
    precondition {
      condition     = var.migration_assistant_version != null && try(trimspace(var.migration_assistant_version), "") != ""
      error_message = "migration_assistant_version is required when deploy_helm is true."
    }
  }

  # The release's workloads and its Helm lifecycle hooks use the cluster, the workload identity
  # and its federated credentials, blob access, and (with Azure Monitor) the log credentials.
  # Terraform destroys dependencies only after their dependents, so listing them here keeps them
  # in place for the duration of `helm uninstall`; without these edges a destroy can remove them
  # while the uninstall hooks are still running.
  depends_on = [
    azurerm_kubernetes_cluster.migration,
    azurerm_role_assignment.aks_subnet_network_contributor,
    azurerm_role_assignment.aks_acr_pull,
    azurerm_federated_identity_credential.migration,
    azurerm_role_assignment.migration_blob_data,
    azurerm_storage_container.migration,
    azurerm_role_assignment.monitor_publisher,
    kubernetes_secret_v1.monitor,
  ]
}

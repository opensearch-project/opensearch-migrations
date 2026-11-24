resource "azurerm_resource_group" "migration" {
  name     = local.resource_group_name
  location = var.location
  tags     = local.common_tags
}

resource "azurerm_virtual_network" "migration" {
  name                = "${local.name}-vnet"
  location            = azurerm_resource_group.migration.location
  resource_group_name = azurerm_resource_group.migration.name
  address_space       = [var.vnet_cidr]
  tags                = local.common_tags

  lifecycle {
    precondition {
      condition     = local.source_dns_zone == null || local.source_dns_zone != local.target_dns_zone
      error_message = "source_connectivity and target_connectivity cannot use the same private DNS zone; leave dns_zone_domain unset so each zone is named for its dns_name."
    }

    precondition {
      condition     = local.source_peer == null || local.source_peer != local.target_peer
      error_message = "source_connectivity and target_connectivity cannot peer with the same virtual network; set one leg to vnet_peering and the other to none, since both clusters are reached over that peering."
    }
  }
}

resource "azurerm_subnet" "aks" {
  name                 = "${local.name}-aks"
  resource_group_name  = azurerm_resource_group.migration.name
  virtual_network_name = azurerm_virtual_network.migration.name
  address_prefixes     = [var.aks_subnet_cidr]
}

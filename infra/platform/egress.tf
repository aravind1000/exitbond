# Deployment inputs are network intent, not proof that providers, DNS or TLS are reachable.
variable "customer_storage_regions" {
  description = "This network profile supports only reviewed same-region S3 gateway access. Cross-region storage needs a separately implemented and verified path."
  type        = set(string)
  default     = []
}
variable "public_https_destinations" {
  description = "Separately reviewed workload/status IPv4 destinations. Empty means deny. CIDRs are not domain identity."
  type        = object({ workload = set(string), status = set(string) })
  default     = { workload = [], status = [] }
  validation {
    condition = alltrue([for cidr in concat(tolist(var.public_https_destinations.workload), tolist(var.public_https_destinations.status)) : try(
      can(cidrnetmask(cidr)) && split("/", cidr)[0] == cidrhost(cidr, 0) && tonumber(split("/", cidr)[1]) >= 24 && tonumber(split("/", cidr)[1]) <= 32 &&
      tonumber(split(".", cidrhost(cidr, 0))[0]) >= 1 && tonumber(split(".", cidrhost(cidr, 0))[0]) < 224 &&
      !contains([10, 127], tonumber(split(".", cidrhost(cidr, 0))[0])) &&
      !(tonumber(split(".", cidrhost(cidr, 0))[0]) == 100 && tonumber(split(".", cidrhost(cidr, 0))[1]) >= 64 && tonumber(split(".", cidrhost(cidr, 0))[1]) <= 127) &&
      !(tonumber(split(".", cidrhost(cidr, 0))[0]) == 169 && tonumber(split(".", cidrhost(cidr, 0))[1]) == 254) &&
      !(tonumber(split(".", cidrhost(cidr, 0))[0]) == 172 && tonumber(split(".", cidrhost(cidr, 0))[1]) >= 16 && tonumber(split(".", cidrhost(cidr, 0))[1]) <= 31) &&
      !(tonumber(split(".", cidrhost(cidr, 0))[0]) == 192 && (contains([0, 168], tonumber(split(".", cidrhost(cidr, 0))[1])) || (tonumber(split(".", cidrhost(cidr, 0))[1]) == 88 && tonumber(split(".", cidrhost(cidr, 0))[2]) == 99))) &&
      !(tonumber(split(".", cidrhost(cidr, 0))[0]) == 198 && (contains([18, 19], tonumber(split(".", cidrhost(cidr, 0))[1])) || (tonumber(split(".", cidrhost(cidr, 0))[1]) == 51 && tonumber(split(".", cidrhost(cidr, 0))[2]) == 100))) &&
    !(tonumber(split(".", cidrhost(cidr, 0))[0]) == 203 && tonumber(split(".", cidrhost(cidr, 0))[1]) == 0 && tonumber(split(".", cidrhost(cidr, 0))[2]) == 113), false)])
    error_message = "Use canonical reviewed public IPv4 /24-/32 destinations; private, reserved, documentation, multicast, broad and IPv6 destinations are prohibited."
  }
}
variable "private_https_peers" {
  description = "Explicit separately provisioned endpoint/connector security groups, never general VPC CIDRs."
  type        = object({ workload = set(string), status = set(string) })
  default     = { workload = [], status = [] }
  validation {
    condition     = alltrue([for id in concat(tolist(var.private_https_peers.workload), tolist(var.private_https_peers.status)) : can(regex("^sg-[a-f0-9]{8}([a-f0-9]{9})?$", id))])
    error_message = "Use exact reviewed security group IDs for private HTTPS peers."
  }
}
variable "network_dependency_inventory" {
  description = "Required provider hostname-to-network intent, independently checked before deployment. No credentials or URL/query values."
  type = object({
    reviewed_at = string
    workload    = map(object({ hostnames = set(string), destinations = set(string) }))
    status      = map(object({ hostnames = set(string), destinations = set(string) }))
  })
  default = { reviewed_at = "", workload = {}, status = {} }
  validation {
    condition = alltrue(flatten([for inventory in [var.network_dependency_inventory.workload, var.network_dependency_inventory.status] : [for _, entry in inventory :
      length(entry.hostnames) > 0 && length(entry.destinations) > 0 && alltrue([for host in entry.hostnames : length(host) <= 253 && can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\\.[a-z]{2,}$", host)) && !strcontains(host, "..")])
    ]]))
    error_message = "Each dependency requires nonempty exact hostname and destination sets; credentials, wildcard URLs and ambiguous names are forbidden."
  }
}
locals {
  required_network_dependencies = {
    workload = toset(["ecr_api", "ecr_registry", "logs", "secretsmanager", "kms", "sts", "stripe", "rpc_primary", "rpc_secondary", "bookstack", "transactional_email", "webhooks", "identity", "status"])
    status   = toset(["ecr_api", "ecr_registry", "logs", "status_probes"])
  }
  allowed_network_destinations = {
    workload = setunion(var.public_https_destinations.workload, var.private_https_peers.workload)
    status   = setunion(var.public_https_destinations.status, var.private_https_peers.status)
  }
  network_inventory        = { workload = var.network_dependency_inventory.workload, status = var.network_dependency_inventory.status }
  workload_security_groups = { workload = aws_security_group.tasks.id, identity = aws_security_group.identity.id, status = aws_security_group.status_task.id }
  public_egress            = { for item in flatten([for name, sg in local.workload_security_groups : [for cidr in var.public_https_destinations[name == "status" ? "status" : "workload"] : { key = "${name}:${cidr}", sg = sg, cidr = cidr }]]) : item.key => item }
  private_egress           = { for item in flatten([for name, sg in local.workload_security_groups : [for peer in var.private_https_peers[name == "status" ? "status" : "workload"] : { key = "${name}:${peer}", sg = sg, peer = peer }]]) : item.key => item }
  internal_peers = {
    web                        = { source = aws_security_group.load_balancer.id, target = aws_security_group.tasks.id, port = 4311 }
    identity_http              = { source = aws_security_group.load_balancer.id, target = aws_security_group.identity.id, port = 8080 }
    api                        = { source = aws_security_group.tasks.id, target = aws_security_group.tasks.id, port = 4310 }
    identity_cluster           = { source = aws_security_group.identity.id, target = aws_security_group.identity.id, port = 7800 }
    identity_failure_detection = { source = aws_security_group.identity.id, target = aws_security_group.identity.id, port = 57800 }
    postgres                   = { source = aws_security_group.tasks.id, target = aws_security_group.data.id, port = 5432 }
    identity_postgres          = { source = aws_security_group.identity.id, target = aws_security_group.data.id, port = 5432 }
    redis                      = { source = aws_security_group.tasks.id, target = aws_security_group.data.id, port = 6379 }
    status_http                = { source = aws_security_group.status_tls.id, target = aws_security_group.status_task.id, port = 4312 }
    status_history             = { source = aws_security_group.status_task.id, target = aws_security_group.status_files.id, port = 2049 }
  }
}
resource "terraform_data" "network_preflight" {
  input = sha256(jsonencode(var.network_dependency_inventory))
  lifecycle {
    precondition {
      condition     = var.customer_storage_regions == toset([var.region])
      error_message = "Declare the same-region-only customer storage profile; cross-region S3 is blocked until its reviewed network path is implemented and staged."
    }
    precondition {
      condition     = alltrue([for name, required in local.required_network_dependencies : toset(keys(local.network_inventory[name])) == required])
      error_message = "Deployment is blocked until every required workload/status provider path has an explicit inventory; do not silently disable integrations."
    }
    precondition {
      condition = alltrue([for name, inventory in local.network_inventory :
        toset(flatten([for _, entry in inventory : tolist(entry.destinations)])) == local.allowed_network_destinations[name]
      ])
      error_message = "Inventory must account for exactly every permitted HTTPS destination, with no unlisted or unused grants."
    }
    precondition {
      condition     = try(timecmp(var.network_dependency_inventory.reviewed_at, plantimestamp()) <= 0 && timecmp(timeadd(var.network_dependency_inventory.reviewed_at, "24h"), plantimestamp()) > 0, false)
      error_message = "Network dependency inventory must be rechecked within the last24hours; this is not a provider reachability or human release approval."
    }
  }
}
resource "aws_security_group" "identity" {
  name        = "${local.name}-identity"
  description = "Identity-only cluster and approved database/provider connectivity"
  vpc_id      = aws_vpc.main.id
}
resource "aws_vpc_security_group_ingress_rule" "public_tls" {
  for_each          = { application = aws_security_group.load_balancer.id, status = aws_security_group.status_tls.id }
  security_group_id = each.value
  description       = "Public TLS entrypoint only; application authorization remains server enforced"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}
resource "aws_vpc_security_group_egress_rule" "internal" {
  for_each                     = local.internal_peers
  security_group_id            = each.value.source
  referenced_security_group_id = each.value.target
  description                  = "Explicit private ${each.key} service connection"
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}
resource "aws_vpc_security_group_ingress_rule" "internal" {
  for_each                     = local.internal_peers
  security_group_id            = each.value.target
  referenced_security_group_id = each.value.source
  description                  = "Only the designated ${each.key} service peer"
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}
resource "aws_vpc_security_group_egress_rule" "approved_public_https" {
  for_each          = local.public_egress
  security_group_id = each.value.sg
  description       = "Reviewed public HTTPS destination; not a domain identity guarantee"
  cidr_ipv4         = each.value.cidr
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  depends_on        = [terraform_data.network_preflight]
}
resource "aws_vpc_security_group_egress_rule" "approved_private_https" {
  for_each                     = local.private_egress
  security_group_id            = each.value.sg
  referenced_security_group_id = each.value.peer
  description                  = "Reviewed private HTTPS endpoint or secured source connector"
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  depends_on                   = [terraform_data.network_preflight]
}
resource "aws_vpc_security_group_egress_rule" "regional_s3" {
  for_each          = local.workload_security_groups
  security_group_id = each.value
  prefix_list_id    = aws_vpc_endpoint.s3.prefix_list_id
  description       = "Regional S3 gateway path for image layers and authorized customer artifacts"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

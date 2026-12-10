# A public subnet that lets in only Caddy and Redpanda's TLS listener. SSH is over Tailscale.

locals {
  kafka_port = 9093
}

resource "oci_core_vcn" "main" {
  compartment_id = var.compartment_id
  cidr_blocks    = ["10.0.0.0/16"]
  display_name   = "portl"
  dns_label      = "portl"
}

resource "oci_core_internet_gateway" "main" {
  compartment_id = var.compartment_id
  vcn_id         = oci_core_vcn.main.id
  enabled        = true
}

resource "oci_core_route_table" "main" {
  compartment_id = var.compartment_id
  vcn_id         = oci_core_vcn.main.id

  route_rules {
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
    network_entity_id = oci_core_internet_gateway.main.id
  }
}

resource "oci_core_security_list" "firewall" {
  compartment_id = var.compartment_id
  vcn_id         = oci_core_vcn.main.id
  display_name   = "portl"

  dynamic "ingress_security_rules" {
    for_each = [80, 443, local.kafka_port]
    content {
      protocol = "6"
      source   = "0.0.0.0/0"
      tcp_options {
        min = ingress_security_rules.value
        max = ingress_security_rules.value
      }
    }
  }

  # Path MTU discovery.
  ingress_security_rules {
    protocol = "1"
    source   = "0.0.0.0/0"
    icmp_options {
      type = 3
      code = 4
    }
  }

  egress_security_rules {
    protocol    = "all"
    destination = "0.0.0.0/0"
  }
}

resource "oci_core_subnet" "public" {
  compartment_id    = var.compartment_id
  vcn_id            = oci_core_vcn.main.id
  cidr_block        = "10.0.0.0/24"
  dns_label         = "public"
  route_table_id    = oci_core_route_table.main.id
  security_list_ids = [oci_core_security_list.firewall.id]
}

resource "tailscale_tailnet_key" "server" {
  description   = "portl server, first boot"
  preauthorized = true
  reusable      = false
  expiry        = 3600
  # Once used or expired, the next plan replaces it, ready for a new server. The running one ignores it.
  recreate_if_invalid = "always"
  # A tagged device's key never expires, so the server stays on the tailnet.
  tags = ["tag:portl"]
}

data "oci_identity_availability_domains" "all" {
  compartment_id = var.compartment_id
}

data "oci_core_images" "ubuntu" {
  compartment_id           = var.compartment_id
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = "VM.Standard.A1.Flex"
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}

resource "oci_core_instance" "server" {
  compartment_id      = var.compartment_id
  availability_domain = data.oci_identity_availability_domains.all.availability_domains[var.availability_domain].name
  display_name        = "portl"
  # Spec: the whole Always Free Arm allowance.
  shape = "VM.Standard.A1.Flex"

  shape_config {
    ocpus         = 2
    memory_in_gbs = 12
  }

  source_details {
    source_type             = "image"
    source_id               = data.oci_core_images.ubuntu.images[0].id
    boot_volume_size_in_gbs = 50
  }

  # The reserved address below is the public one.
  create_vnic_details {
    subnet_id        = oci_core_subnet.public.id
    assign_public_ip = false
  }

  metadata = {
    ssh_authorized_keys = var.ssh_public_key
    user_data = base64encode(templatefile("${path.module}/server-init.sh.tftpl", {
      tailscale_auth_key = tailscale_tailnet_key.server.key
    }))
  }

  lifecycle {
    prevent_destroy = true
    # A newer image or another first-boot script must not replace a running server.
    ignore_changes = [source_details, metadata]
  }
}

data "oci_core_vnic_attachments" "server" {
  compartment_id = var.compartment_id
  instance_id    = oci_core_instance.server.id
}

data "oci_core_private_ips" "server" {
  vnic_id = data.oci_core_vnic_attachments.server.vnic_attachments[0].vnic_id
}

resource "oci_core_public_ip" "server" {
  compartment_id = var.compartment_id
  lifetime       = "RESERVED"
  display_name   = "portl"
  private_ip_id  = data.oci_core_private_ips.server.private_ips[0].id

  lifecycle {
    prevent_destroy = true
  }
}

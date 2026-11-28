# Private VPC networking for Ancilla Cloud.
# Zero public inbound ports (no HTTP/HTTPS/SSH open to 0.0.0.0/0).
# All user traffic flows over private authenticated Tailscale WireGuard HTTPS -> 127.0.0.1:3127.

resource "google_compute_network" "ancilla_vpc" {
  name                    = "ancilla-cloud-vpc"
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"
  description             = "Private VPC for Ancilla Cloud primary host and optional ephemeral workers."
}

resource "google_compute_subnetwork" "ancilla_subnet" {
  name                     = "ancilla-cloud-${var.region}"
  ip_cidr_range            = "10.42.0.0/24"
  region                   = var.region
  network                  = google_compute_network.ancilla_vpc.id
  private_ip_google_access = true
}

# Explicit default-deny ingress for all tagged Ancilla hosts so Ancilla's API is never reachable from the public internet.
resource "google_compute_firewall" "deny_all_ingress" {
  name      = "ancilla-cloud-deny-all-ingress"
  network   = google_compute_network.ancilla_vpc.name
  direction = "INGRESS"
  priority  = 65534

  deny {
    protocol = "all"
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["ancilla-cloud"]
  description   = "Default-deny all public inbound traffic to Ancilla Cloud VMs."
}

# Emergency administrative SSH strictly through Google Identity-Aware Proxy (IAP) TCP forwarding + OS Login.
resource "google_compute_firewall" "allow_iap_ssh" {
  count     = var.enable_iap_ssh ? 1 : 0
  name      = "ancilla-cloud-allow-iap-ssh"
  network   = google_compute_network.ancilla_vpc.name
  direction = "INGRESS"
  priority  = 1000

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["ancilla-cloud"]
  description   = "Allow SSH exclusively from Google IAP TCP forwarding range (35.235.240.0/20)."
}

# Optional Cloud Router + Cloud NAT for zero-external-IP deployments.
resource "google_compute_router" "ancilla_router" {
  count   = var.use_cloud_nat ? 1 : 0
  name    = "ancilla-cloud-router"
  region  = var.region
  network = google_compute_network.ancilla_vpc.id
}

resource "google_compute_router_nat" "ancilla_nat" {
  count                              = var.use_cloud_nat ? 1 : 0
  name                               = "ancilla-cloud-nat"
  router                             = google_compute_router.ancilla_router[0].name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "LIST_OF_SUBNETWORKS"

  subnetwork {
    name                    = google_compute_subnetwork.ancilla_subnet.id
    source_ip_ranges_to_nat = ["ALL_IP_RANGES"]
  }
}

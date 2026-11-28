variable "project_id" {
  description = "Target GCP project ID for Ancilla Cloud (must have billing linked and compute.googleapis.com enabled)."
  type        = string
}

variable "billing_account_id" {
  description = "Optional GCP billing account ID (without billingAccounts/ prefix) for budget alert notifications. Alerts are NOT spending caps."
  type        = string
  default     = ""
}

variable "region" {
  description = "Primary GCP region. us-east1, us-central1, and us-west1 qualify for Always Free e2-micro + 30 GiB pd-standard + 5 GiB GCS."
  type        = string
  default     = "us-east1"
}

variable "zone" {
  description = "Primary GCP zone within region."
  type        = string
  default     = "us-east1-b"
}

variable "instance_name" {
  description = "Primary Ancilla Cloud VM name. Protected by both IAM CEL conditions and Ancilla GCE policy."
  type        = string
  default     = "ancilla-cloud-primary"
}

variable "machine_type" {
  description = "Compute Engine E2 machine type. Recommended: e2-small (2 GiB RAM, ~$12.23/mo in US) for comfortable always-on headroom; e2-micro (1 GiB RAM) for Always Free minimal profile; e2-medium (4 GiB RAM) for heavy concurrent work."
  type        = string
  default     = "e2-small"

  validation {
    condition     = contains(["e2-micro", "e2-small", "e2-medium", "e2-standard-2"], var.machine_type)
    error_message = "machine_type must be one of e2-micro, e2-small, e2-medium, or e2-standard-2."
  }
}

variable "boot_disk_size_gb" {
  description = "OS boot disk size in GiB (ephemeral OS state; Ancilla data lives on the separate persistent data disk)."
  type        = number
  default     = 10
}

variable "data_disk_size_gb" {
  description = "Separate persistent data disk size in GiB mounted at /var/lib/ancilla (<= 20 GiB keeps boot+data <= 30 GiB Always Free pd-standard limit)."
  type        = number
  default     = 20
}

variable "data_disk_type" {
  description = "Persistent disk type for /var/lib/ancilla (pd-standard qualifies for 30 GiB Always Free in US regions; pd-balanced offers higher IOPS)."
  type        = string
  default     = "pd-standard"

  validation {
    condition     = contains(["pd-standard", "pd-balanced", "pd-ssd"], var.data_disk_type)
    error_message = "data_disk_type must be pd-standard, pd-balanced, or pd-ssd."
  }
}

variable "use_cloud_nat" {
  description = "When true, omits ephemeral external IPv4 on the VM and provisions Cloud Router + Cloud NAT (~$1.02/mo + $0.045/GB). When false (default), uses an ephemeral external IPv4 with STRICT default-deny inbound VPC firewall and outbound-only Tailscale WireGuard mesh."
  type        = bool
  default     = false
}

variable "enable_iap_ssh" {
  description = "Allow emergency SSH strictly through Google Identity-Aware Proxy (35.235.240.0/20) with OS Login. Never opens port 22 to 0.0.0.0/0."
  type        = bool
  default     = true
}

variable "backup_bucket_name" {
  description = "Globally unique GCS bucket name for AES-256-GCM encrypted Ancilla backups. Defaults to <project_id>-ancilla-backups."
  type        = string
  default     = ""
}

variable "backup_retention_days" {
  description = "Number of days to retain encrypted backup objects in GCS before lifecycle expiration."
  type        = number
  default     = 30
}

variable "snapshot_retention_days" {
  description = "Number of days to retain daily GCE persistent disk snapshots of /var/lib/ancilla."
  type        = number
  default     = 14
}

variable "monthly_budget_alert_amount" {
  description = "Monthly budget notification threshold in billing account currency (NOTIFICATION ONLY, NOT a hard spend cap)."
  type        = number
  default     = 25
}

variable "monthly_budget_currency" {
  description = "Billing account currency code for budget notifications (verified GBP on billing account XXXXXX-XXXXXX-XXXXXX)."
  type        = string
  default     = "GBP"
}

variable "alert_email" {
  description = "Optional email address for Cloud Monitoring alert notifications."
  type        = string
  default     = ""
}

variable "worker_name_prefix" {
  description = "Mandatory prefix for assistant-managed ephemeral worker VMs (enforced at IAM CEL condition level)."
  type        = string
  default     = "ancilla-worker-"
}

variable "enable_worker_operator_sa" {
  description = "Create a separate least-privilege service account scoped ONLY to managing ancilla-worker-* instances (never ancilla-cloud-primary)."
  type        = bool
  default     = true
}

variable "labels" {
  description = "Common labels applied to all Ancilla Cloud GCP resources."
  type        = map(string)
  default = {
    app        = "ancilla-cloud"
    managed-by = "terraform"
    component  = "primary-host"
  }
}

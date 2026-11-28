# Least-privilege IAM separation:
# 1. ancilla-cloud-vm: Attached to the primary host. Has ONLY logging, monitoring,
#    single-bucket GCS backup access, and scoped secret access. ZERO Compute Engine admin rights!
# 2. ancilla-worker-ops: Optional separate service account for the GCE connector + independent reaper,
#    restricted by IAM CEL condition so it can ONLY mutate instances prefixed with var.worker_name_prefix
#    and can NEVER stop, reset, resize, or delete var.instance_name (ancilla-cloud-primary).

resource "google_service_account" "ancilla_vm" {
  account_id   = "ancilla-cloud-vm"
  display_name = "Ancilla Cloud Primary Host VM"
  description  = "Least-privilege runtime identity for Ancilla Cloud primary host (no Compute Engine admin)."
}

resource "google_project_iam_member" "vm_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.ancilla_vm.email}"
}

resource "google_project_iam_member" "vm_metric_writer" {
  project = var.project_id
  role    = "roles/monitoring.metricWriter"
  member  = "serviceAccount:${google_service_account.ancilla_vm.email}"
}

# Append-only upload + read verification on backup bucket (NO delete permission so a compromised VM cannot erase historical backups).
resource "google_storage_bucket_iam_member" "vm_backup_bucket_creator" {
  bucket = google_storage_bucket.ancilla_backups.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${google_service_account.ancilla_vm.email}"
}

resource "google_storage_bucket_iam_member" "vm_backup_bucket_viewer" {
  bucket = google_storage_bucket.ancilla_backups.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.ancilla_vm.email}"
}

# Separate optional service account for controlled ephemeral GCE worker operations.
resource "google_service_account" "worker_ops" {
  count        = var.enable_worker_operator_sa ? 1 : 0
  account_id   = "ancilla-worker-ops"
  display_name = "Ancilla Ephemeral Worker Operator"
  description  = "Restricted service account for read-only GCE discovery and ancilla-worker-* lifecycle only."
}

resource "google_project_iam_custom_role" "worker_lifecycle" {
  count       = var.enable_worker_operator_sa ? 1 : 0
  role_id     = "ancillaWorkerLifecycle"
  title       = "Ancilla Ephemeral Worker Lifecycle"
  description = "Allows start/stop/reset/create/delete ONLY on instances and disks matching the worker prefix condition."
  permissions = [
    "compute.instances.create",
    "compute.instances.delete",
    "compute.instances.start",
    "compute.instances.stop",
    "compute.instances.reset",
    "compute.instances.setMachineType",
    "compute.instances.setMetadata",
    "compute.instances.setLabels",
    "compute.disks.create",
    "compute.disks.delete",
    "compute.disks.setLabels",
    "compute.disks.use",
    "compute.subnetworks.use",
    "compute.subnetworks.useExternalIp",
    "compute.zoneOperations.get",
  ]
}

resource "google_project_iam_member" "worker_ops_viewer" {
  count   = var.enable_worker_operator_sa ? 1 : 0
  project = var.project_id
  role    = "roles/compute.viewer"
  member  = "serviceAccount:${google_service_account.worker_ops[0].email}"
}

resource "google_project_iam_member" "worker_ops_service_usage" {
  count   = var.enable_worker_operator_sa ? 1 : 0
  project = var.project_id
  role    = "roles/serviceusage.serviceUsageConsumer"
  member  = "serviceAccount:${google_service_account.worker_ops[0].email}"
}

# IAM CEL condition guarantees at Google Cloud's control plane that worker-ops can NEVER touch ancilla-cloud-primary, its boot disk, or its data disk.
resource "google_project_iam_member" "worker_ops_scoped_lifecycle" {
  count   = var.enable_worker_operator_sa ? 1 : 0
  project = var.project_id
  role    = google_project_iam_custom_role.worker_lifecycle[0].id
  member  = "serviceAccount:${google_service_account.worker_ops[0].email}"

  condition {
    title       = "restrict_to_ancilla_workers_only"
    description = "Allow instance and disk mutations strictly on resources prefixed with ${var.worker_name_prefix} and never ${var.instance_name} or ${var.instance_name}-data."
    expression  = "(resource.type != 'compute.googleapis.com/Instance' || (resource.name.extract('/instances/{name}').startsWith('${var.worker_name_prefix}') && resource.name.extract('/instances/{name}') != '${var.instance_name}')) && (resource.type != 'compute.googleapis.com/Disk' || (resource.name.extract('/disks/{name}').startsWith('${var.worker_name_prefix}') && resource.name.extract('/disks/{name}') != '${var.instance_name}' && resource.name.extract('/disks/{name}') != '${var.instance_name}-data'))"
  }

  lifecycle {
    precondition {
      condition     = !startswith(var.instance_name, var.worker_name_prefix)
      error_message = "var.worker_name_prefix must not match var.instance_name so worker IAM rules can never target the primary host."
    }
  }
}

# Resource-scoped impersonation only: ancilla-cloud-vm can mint short-lived tokens for ancilla-worker-ops
# via iamcredentials.googleapis.com:generateAccessToken (zero static JSON keys on disk, zero direct Compute rights).
resource "google_service_account_iam_member" "vm_impersonate_worker_ops" {
  count              = var.enable_worker_operator_sa ? 1 : 0
  service_account_id = google_service_account.worker_ops[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.ancilla_vm.email}"
}

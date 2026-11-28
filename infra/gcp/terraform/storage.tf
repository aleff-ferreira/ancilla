# Dedicated encrypted backup bucket (uniform bucket-level access, public access enforced off, versioning + lifecycle).

locals {
  effective_backup_bucket = var.backup_bucket_name != "" ? var.backup_bucket_name : "${var.project_id}-ancilla-backups"
}

resource "google_storage_bucket" "ancilla_backups" {
  name                        = local.effective_backup_bucket
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  labels                      = var.labels

  versioning {
    enabled = true
  }

  lifecycle_rule {
    condition {
      age = var.backup_retention_days
    }
    action {
      type = "Delete"
    }
  }

  lifecycle_rule {
    condition {
      num_newer_versions = 3
    }
    action {
      type = "Delete"
    }
  }
}

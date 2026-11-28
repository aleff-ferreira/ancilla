# Always-on Ancilla Cloud primary host + separate persistent data disk + daily snapshot policy.
# OS boot disk is disposable; all identity, memory, conversations, and encrypted secrets reside on /var/lib/ancilla.

resource "google_compute_resource_policy" "daily_disk_snapshot" {
  name   = "${var.instance_name}-daily-snap"
  region = var.region

  snapshot_schedule_policy {
    schedule {
      daily_schedule {
        days_in_cycle = 1
        start_time    = "04:00"
      }
    }

    retention_policy {
      max_retention_days    = var.snapshot_retention_days
      on_source_disk_delete = "KEEP_AUTO_SNAPSHOTS"
    }

    snapshot_properties {
      labels            = var.labels
      storage_locations = [var.region]
      guest_flush       = false
    }
  }
}

resource "google_compute_disk" "ancilla_data" {
  name   = "${var.instance_name}-data"
  type   = var.data_disk_type
  zone   = var.zone
  size   = var.data_disk_size_gb
  labels = var.labels

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_compute_disk_resource_policy_attachment" "data_snapshots" {
  name = google_compute_resource_policy.daily_disk_snapshot.name
  disk = google_compute_disk.ancilla_data.name
  zone = var.zone
}

resource "google_compute_instance" "ancilla_primary" {
  name                      = var.instance_name
  machine_type              = var.machine_type
  zone                      = var.zone
  allow_stopping_for_update = true
  deletion_protection       = true
  tags                      = ["ancilla-cloud"]
  labels                    = var.labels

  boot_disk {
    auto_delete = true
    initialize_params {
      image = "projects/debian-cloud/global/images/family/debian-12"
      size  = var.boot_disk_size_gb
      type  = "pd-standard"
    }
  }

  attached_disk {
    source      = google_compute_disk.ancilla_data.id
    device_name = "ancilla-data"
    mode        = "READ_WRITE"
  }

  network_interface {
    subnetwork = google_compute_subnetwork.ancilla_subnet.id
    dynamic "access_config" {
      for_each = var.use_cloud_nat ? [] : [1]
      content {
        network_tier = "STANDARD"
      }
    }
  }

  service_account {
    email = google_service_account.ancilla_vm.email
    # cloud-platform scope is required to invoke iamcredentials.googleapis.com:generateAccessToken
    # for short-lived ancilla-worker-ops impersonation; least privilege is strictly enforced by IAM roles.
    scopes = var.enable_worker_operator_sa ? [
      "https://www.googleapis.com/auth/cloud-platform",
    ] : [
      "https://www.googleapis.com/auth/devstorage.read_write",
      "https://www.googleapis.com/auth/logging.write",
      "https://www.googleapis.com/auth/monitoring.write",
    ]
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  scheduling {
    automatic_restart   = true
    on_host_maintenance = "MIGRATE"
    preemptible         = false
    provisioning_model  = "STANDARD"
  }

  metadata = merge(
    {
      enable-oslogin         = "TRUE"
      block-project-ssh-keys = "TRUE"
      ancilla-backup-bucket  = google_storage_bucket.ancilla_backups.name
      ancilla-data-device    = "/dev/disk/by-id/google-ancilla-data"
      ancilla-protected-name = var.instance_name
    },
    var.enable_worker_operator_sa ? {
      ancilla-worker-sa = google_service_account.worker_ops[0].email
    } : {},
  )

  metadata_startup_script = file("${path.module}/../scripts/bootstrap-vm.sh")
}

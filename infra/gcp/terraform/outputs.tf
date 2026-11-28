output "instance_name" {
  description = "Protected primary Ancilla Cloud GCE VM name."
  value       = google_compute_instance.ancilla_primary.name
}

output "instance_zone" {
  description = "Primary VM zone."
  value       = google_compute_instance.ancilla_primary.zone
}

output "internal_ip" {
  description = "Private VPC IPv4 address of Ancilla Cloud primary VM."
  value       = google_compute_instance.ancilla_primary.network_interface[0].network_ip
}

output "backup_bucket" {
  description = "GCS bucket storing AES-256-GCM encrypted Ancilla backups."
  value       = google_storage_bucket.ancilla_backups.name
}

output "vm_service_account" {
  description = "Least-privilege service account attached to the primary VM."
  value       = google_service_account.ancilla_vm.email
}

output "worker_operator_service_account" {
  description = "Optional separate service account scoped strictly to ancilla-worker-* VMs via IAM CEL condition."
  value       = var.enable_worker_operator_sa ? google_service_account.worker_ops[0].email : null
}

output "iap_ssh_command" {
  description = "Private authenticated SSH command via Google Identity-Aware Proxy."
  value       = "gcloud compute ssh ${google_compute_instance.ancilla_primary.name} --zone=${google_compute_instance.ancilla_primary.zone} --project=${var.project_id} --tunnel-through-iap"
}

output "service_url" {
  description = "Where the service is reachable."
  value       = local.service_url
}

output "runtime_service_account" {
  value = google_service_account.runtime.email
}

output "image_repository" {
  description = "Push images here: <this>/vaniops:<tag>."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}"
}

output "secrets_to_fill" {
  description = "Secrets that exist but still need a value: gcloud secrets versions add <name> --data-file=-"
  value       = [for secret in google_secret_manager_secret.app : secret.secret_id]
}

output "github_workload_identity_provider" {
  description = "Set as the GCP_WORKLOAD_IDENTITY_PROVIDER repository variable."
  value       = var.github_repository == "" ? null : google_iam_workload_identity_pool_provider.github[0].name
}

output "github_deployer_service_account" {
  description = "Set as the GCP_DEPLOYER_SERVICE_ACCOUNT repository variable."
  value       = var.github_repository == "" ? null : google_service_account.deployer[0].email
}

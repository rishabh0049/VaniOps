terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }

  # The bucket and prefix are passed at init time so one configuration serves every environment:
  #   terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=vaniops/<environment>"
  backend "gcs" {}
}

provider "google" {
  project = var.project_id
  region  = var.region
}

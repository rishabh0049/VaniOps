data "google_project" "this" {
  project_id = var.project_id
}

locals {
  labels      = { app = var.service_name, environment = var.environment }
  service_url = format("https://%s-%s.%s.run.app", var.service_name, data.google_project.this.number, var.region)
  origins     = length(var.allowed_origins) > 0 ? var.allowed_origins : [local.service_url]

  # Secrets the service reads. The values are added outside Terraform so they never enter the state file:
  #   gcloud secrets versions add <name> --data-file=-
  secrets = merge(
    var.gemini_auth == "api_key" ? { GOOGLE_API_KEY = "${var.service_name}-google-api-key" } : {},
    var.enable_shared_token ? { SHARED_TOKEN = "${var.service_name}-shared-token" } : {},
  )

  env = merge(
    {
      ENV                          = "prod"
      LIVE_BACKEND                 = "adk"
      REPO_BACKEND                 = "firestore"
      RETRIEVER                    = var.retriever
      LIVE_MODEL                   = var.live_model
      GOOGLE_CLOUD_PROJECT         = var.project_id
      GOOGLE_CLOUD_LOCATION        = var.gemini_location
      GOOGLE_GENAI_USE_ENTERPRISE  = var.gemini_auth == "vertex" ? "true" : "false"
      FIRESTORE_DATABASE           = google_firestore_database.main.name
      ALLOWED_ORIGINS              = join(",", local.origins)
      TRUSTED_PROXY_HOPS           = "1"
      PUBLIC_DEMO                  = tostring(var.public_demo)
      LOG_LEVEL                    = "INFO"
      DAILY_MAX_SPEND_USD          = tostring(var.daily_max_spend_usd)
      DAILY_MAX_AUDIO_MINUTES      = tostring(var.daily_max_audio_minutes)
      MAX_CONCURRENT_SESSIONS      = tostring(var.max_sessions_per_instance)
      MAX_SESSIONS_PER_HOUR        = tostring(var.max_sessions_per_hour_per_instance)
      MAX_SESSIONS_PER_IP_PER_HOUR = tostring(var.max_sessions_per_user_per_hour)
      MAX_SESSION_SECONDS          = tostring(var.max_session_seconds)
      # Keep the JavaScript heap under the container limit so it is collected before the platform kills the process.
      NODE_OPTIONS = "--max-old-space-size=${floor(var.memory_mb * 0.75)}"
    },
    var.enable_firebase_auth ? { FIREBASE_PROJECT_ID = var.project_id } : {},
    var.enable_firebase_auth && var.firebase_web_api_key != "" ? { FIREBASE_WEB_API_KEY = var.firebase_web_api_key } : {},
  )
}

# ---- APIs
resource "google_project_service" "apis" {
  for_each = toset(concat([
    "run.googleapis.com",
    "firestore.googleapis.com",
    "secretmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "monitoring.googleapis.com",
    "logging.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
    "billingbudgets.googleapis.com",
    ],
    var.gemini_auth == "vertex" ? ["aiplatform.googleapis.com"] : ["generativelanguage.googleapis.com"],
    var.enable_firebase_auth ? ["identitytoolkit.googleapis.com"] : [],
  ))

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# ---- identity of the running service: only what it needs
resource "google_service_account" "runtime" {
  project      = var.project_id
  account_id   = "${var.service_name}-runtime"
  display_name = "${var.service_name} runtime (${var.environment})"
}

resource "google_project_iam_member" "runtime_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_project_iam_member" "runtime_gemini" {
  count   = var.gemini_auth == "vertex" ? 1 : 0
  project = var.project_id
  role    = "roles/aiplatform.user"
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_secret_manager_secret" "app" {
  for_each  = local.secrets
  project   = var.project_id
  secret_id = each.value
  labels    = local.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_iam_member" "runtime" {
  for_each  = local.secrets
  project   = var.project_id
  secret_id = google_secret_manager_secret.app[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ---- images
resource "google_artifact_registry_repository" "images" {
  project       = var.project_id
  location      = var.region
  repository_id = var.service_name
  format        = "DOCKER"
  description   = "Container images for ${var.service_name}"
  labels        = local.labels

  cleanup_policy_dry_run = false
  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 20
    }
  }
  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      older_than = "2592000s"
    }
  }

  depends_on = [google_project_service.apis]
}

# ---- database
resource "google_firestore_database" "main" {
  project                           = var.project_id
  name                              = "(default)"
  location_id                       = var.firestore_location
  type                              = "FIRESTORE_NATIVE"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_ENABLED"
  delete_protection_state           = var.deletion_protection ? "DELETE_PROTECTION_ENABLED" : "DELETE_PROTECTION_DISABLED"

  depends_on = [google_project_service.apis]
}

resource "google_firestore_backup_schedule" "daily" {
  project   = var.project_id
  database  = google_firestore_database.main.name
  retention = "604800s" # seven days

  daily_recurrence {}
}

# Audit events, rate-limit counters, sessions and challenges expire by themselves. The application writes an expire_at timestamp on each.
resource "google_firestore_field" "events_ttl" {
  project    = var.project_id
  database   = google_firestore_database.main.name
  collection = "events"
  field      = "expire_at"

  ttl_config {}
  index_config {}
}

resource "google_firestore_field" "sessions_ttl" {
  project    = var.project_id
  database   = google_firestore_database.main.name
  collection = "sessions"
  field      = "expire_at"

  ttl_config {}
  index_config {}
}

resource "google_firestore_field" "challenges_ttl" {
  project    = var.project_id
  database   = google_firestore_database.main.name
  collection = "challenges"
  field      = "expire_at"

  ttl_config {}
  index_config {}
}

# The query that finds abandoned demo sessions: demo, status in (...), last_seen_at before a cutoff.
resource "google_firestore_index" "stale_sessions" {
  project    = var.project_id
  database   = google_firestore_database.main.name
  collection = "sessions"

  fields {
    field_path = "demo"
    order      = "ASCENDING"
  }

  fields {
    field_path = "status"
    order      = "ASCENDING"
  }

  fields {
    field_path = "last_seen_at"
    order      = "ASCENDING"
  }
}

resource "google_firestore_field" "ratelimits_ttl" {
  project    = var.project_id
  database   = google_firestore_database.main.name
  collection = "ratelimits"
  field      = "expire_at"

  ttl_config {}
  index_config {}
}

# ---- sign-in (accounts are created by an administrator; nobody can register themselves)
resource "google_identity_platform_config" "auth" {
  count   = var.enable_firebase_auth ? 1 : 0
  project = var.project_id

  sign_in {
    allow_duplicate_emails = false

    email {
      enabled           = true
      password_required = true
    }
  }

  client {
    permissions {
      disabled_user_signup   = true
      disabled_user_deletion = false
    }
  }

  depends_on = [google_project_service.apis]
}

# ---- the service
resource "google_cloud_run_v2_service" "app" {
  project             = var.project_id
  name                = var.service_name
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = var.deletion_protection
  labels              = local.labels

  template {
    service_account                  = google_service_account.runtime.email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    timeout                          = "3600s"
    session_affinity                 = true
    max_instance_request_concurrency = var.max_sessions_per_instance + 20 # room for ordinary requests beside voice sessions
    labels                           = local.labels

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    containers {
      image = var.image

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = var.cpu
          memory = "${var.memory_mb}Mi"
        }
        cpu_idle          = !var.cpu_always_allocated
        startup_cpu_boost = true
      }

      dynamic "env" {
        for_each = local.env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.app[env.key].secret_id
              version = "latest"
            }
          }
        }
      }

      dynamic "startup_probe" {
        for_each = var.bootstrap ? [] : [1]
        content {
          initial_delay_seconds = 0
          period_seconds        = 3
          timeout_seconds       = 3
          failure_threshold     = 20
          http_get {
            path = "/readyz"
          }
        }
      }

      dynamic "liveness_probe" {
        for_each = var.bootstrap ? [] : [1]
        content {
          period_seconds    = 30
          timeout_seconds   = 3
          failure_threshold = 3
          http_get {
            path = "/healthz"
          }
        }
      }
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  lifecycle {
    precondition {
      condition     = var.enable_shared_token || var.enable_firebase_auth
      error_message = "Enable Firebase sign-in or the shared token. The service refuses to start in production with neither."
    }
    precondition {
      condition     = !var.enable_firebase_auth || var.firebase_web_api_key != "" || var.bootstrap
      error_message = "firebase_web_api_key is required for the sign-in page. Create a browser API key restricted to the Identity Toolkit and Token Service APIs."
    }
    # The pipeline deploys images and moves traffic (canary, rollback); Terraform owns everything else.
    ignore_changes = [
      traffic,
      template[0].containers[0].image,
      template[0].revision,
      client,
      client_version,
    ]
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_iam_member.runtime,
    google_project_iam_member.runtime_firestore,
    google_firestore_database.main,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "public" {
  count    = var.allow_unauthenticated ? 1 : 0
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.app.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---- keyless deploy from GitHub Actions: it can ship a revision and move traffic, nothing else
resource "google_iam_workload_identity_pool" "github" {
  count                     = var.github_repository == "" ? 0 : 1
  project                   = var.project_id
  workload_identity_pool_id = "${var.service_name}-github"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count                              = var.github_repository == "" ? 0 : 1
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub OIDC"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }
  # Only this repository, and only its main branch, can use the identity.
  attribute_condition = "assertion.repository == \"${var.github_repository}\" && assertion.ref == \"refs/heads/main\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "deployer" {
  count        = var.github_repository == "" ? 0 : 1
  project      = var.project_id
  account_id   = "${var.service_name}-deployer"
  display_name = "${var.service_name} deploy pipeline (${var.environment})"
}

resource "google_service_account_iam_member" "deployer_federation" {
  count              = var.github_repository == "" ? 0 : 1
  service_account_id = google_service_account.deployer[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository}"
}

resource "google_project_iam_member" "deployer_run" {
  count   = var.github_repository == "" ? 0 : 1
  project = var.project_id
  role    = "roles/run.developer"
  member  = "serviceAccount:${google_service_account.deployer[0].email}"
}

resource "google_project_iam_member" "deployer_logs" {
  count   = var.github_repository == "" ? 0 : 1
  project = var.project_id
  role    = "roles/logging.viewer"
  member  = "serviceAccount:${google_service_account.deployer[0].email}"
}

resource "google_artifact_registry_repository_iam_member" "deployer_push" {
  count      = var.github_repository == "" ? 0 : 1
  project    = var.project_id
  location   = var.region
  repository = google_artifact_registry_repository.images.repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.deployer[0].email}"
}

resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  count              = var.github_repository == "" ? 0 : 1
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.deployer[0].email}"
}

# ---- where
variable "project_id" {
  description = "Google Cloud project for this environment. Use a separate project for staging and production."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run and Artifact Registry."
  type        = string
  default     = "us-central1"
}

variable "environment" {
  description = "Name of the environment, used in labels and alert titles."
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production."
  }
}

variable "service_name" {
  type    = string
  default = "vaniops"
}

variable "firestore_location" {
  description = "Firestore location. It cannot be changed after the database is created."
  type        = string
  default     = "us-central1"
}

# ---- the application
variable "image" {
  description = "Container image used when the service is first created. Later deploys are done by the pipeline and are not undone by Terraform."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "bootstrap" {
  description = "True for the very first apply, when the placeholder image cannot answer the readiness probe. Set it back to false after the first real deploy."
  type        = bool
  default     = false
}

variable "gemini_auth" {
  description = "vertex: the service account calls Gemini through Google Cloud, no key to store. api_key: an AI Studio key kept in Secret Manager."
  type        = string
  default     = "vertex"
  validation {
    condition     = contains(["vertex", "api_key"], var.gemini_auth)
    error_message = "gemini_auth must be vertex or api_key."
  }
}

variable "live_model" {
  type    = string
  default = "gemini-3.8-live"
}

variable "gemini_location" {
  description = "Location used for Gemini calls when gemini_auth is vertex."
  type        = string
  default     = "us-central1"
}

variable "retriever" {
  description = "bm25 searches the bundled records only. cascade and hybrid also use the Firestore vector index, which must exist first."
  type        = string
  default     = "bm25"
}

variable "public_demo" {
  description = "True keeps sandbox behaviour: sessions are demo sessions whose orders are voided when they end. Set false for a deployment whose orders must be kept."
  type        = bool
  default     = true
}

# ---- who can sign in
variable "enable_firebase_auth" {
  description = "Turn on Identity Platform sign-in with email and password. Accounts are created by an administrator; self sign-up is off."
  type        = bool
  default     = true
}

variable "firebase_web_api_key" {
  description = "The project's browser API key (public by design). Restrict it to the Identity Toolkit and Token Service APIs and the service URL in the console."
  type        = string
  default     = ""
}

variable "enable_shared_token" {
  description = "Also accept one shared token (full administrator access). Handy for a shared demo; turn it off for real use."
  type        = bool
  default     = false
}

variable "allow_unauthenticated" {
  description = "Let anyone reach the service URL. The application checks every call itself, so this is normally true."
  type        = bool
  default     = true
}

variable "allowed_origins" {
  description = "Browser origins allowed to open voice sessions. Empty means the default Cloud Run URL."
  type        = list(string)
  default     = []
}

# ---- size and limits
variable "min_instances" {
  type    = number
  default = 0
}

variable "max_instances" {
  description = "Upper bound on instances. Global concurrent sessions can never exceed max_instances x max_sessions_per_instance."
  type        = number
  default     = 10
}

variable "cpu" {
  type    = string
  default = "1"
}

variable "memory_mb" {
  type    = number
  default = 1024
}

variable "cpu_always_allocated" {
  description = "Keep CPU allocated between requests. Recommended in production so background flushes are never throttled."
  type        = bool
  default     = true
}

variable "max_sessions_per_instance" {
  description = "Concurrent voice sessions one instance accepts. Measure with the load test against the live model before raising it."
  type        = number
  default     = 40
}

variable "max_sessions_per_hour_per_instance" {
  type    = number
  default = 400
}

variable "max_sessions_per_user_per_hour" {
  type    = number
  default = 10
}

variable "max_session_seconds" {
  type    = number
  default = 600
}

variable "daily_max_spend_usd" {
  description = "Hard daily cap on model spend, shared by all instances. The service refuses new sessions once it is reached."
  type        = number
}

variable "daily_max_audio_minutes" {
  type = number
}

variable "deletion_protection" {
  description = "Protect the Cloud Run service and the Firestore database from deletion. Turn off only for a throwaway staging project."
  type        = bool
  default     = true
}

# ---- operations
variable "alert_email" {
  description = "Where alerts are sent. Leave empty to create the alerts without a recipient."
  type        = string
  default     = ""
}

variable "billing_account" {
  description = "Billing account id (XXXXXX-XXXXXX-XXXXXX) to attach a budget alert to. Leave empty to skip the budget."
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  type    = number
  default = 50
}

variable "turn_latency_alert_ms" {
  description = "Alert when the 95th percentile time to first audio stays above this."
  type        = number
  default     = 2500
}

variable "github_repository" {
  description = "owner/name of the repository whose pipeline may deploy. Leave empty to skip keyless deploy setup."
  type        = string
  default     = ""
}

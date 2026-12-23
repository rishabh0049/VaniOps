locals {
  run_filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${var.service_name}\""
  log_filter = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${var.service_name}\""
  channels   = [for channel in google_monitoring_notification_channel.email : channel.id]
  prefix     = "${var.service_name} ${var.environment}"
}

resource "google_monitoring_notification_channel" "email" {
  count        = var.alert_email == "" ? 0 : 1
  project      = var.project_id
  display_name = "${local.prefix} alerts"
  type         = "email"

  labels = {
    email_address = var.alert_email
  }

  depends_on = [google_project_service.apis]
}

# ---- metrics read from the structured logs the application writes
resource "google_logging_metric" "errors" {
  project = var.project_id
  name    = "${var.service_name}_errors"
  filter  = "${local.log_filter} AND severity >= ERROR"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "live_connect_failed" {
  project = var.project_id
  name    = "${var.service_name}_live_connect_failed"
  filter  = "${local.log_filter} AND jsonPayload.message = \"[live.connect] failed\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "breaker_open" {
  project = var.project_id
  name    = "${var.service_name}_breaker_open"
  filter  = "${local.log_filter} AND jsonPayload.message = \"[live.connect] failed\" AND jsonPayload.ctx.breaker = \"open\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "sessions_started" {
  project = var.project_id
  name    = "${var.service_name}_sessions_started"
  filter  = "${local.log_filter} AND jsonPayload.message = \"[session] started\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "admission_refused" {
  project = var.project_id
  name    = "${var.service_name}_admission_refused"
  filter  = "${local.log_filter} AND jsonPayload.message = \"[admission] refused\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"

    labels {
      key         = "code"
      value_type  = "STRING"
      description = "Why the session was refused"
    }
  }

  label_extractors = {
    code = "EXTRACT(jsonPayload.ctx.code)"
  }
}

resource "google_logging_metric" "turn_ttfa" {
  project = var.project_id
  name    = "${var.service_name}_turn_ttfa_ms"
  filter  = "${local.log_filter} AND jsonPayload.message = \"[turn] complete\" AND jsonPayload.ctx.ttfa_ms:*"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "DISTRIBUTION"
    unit        = "ms"
  }

  value_extractor = "EXTRACT(jsonPayload.ctx.ttfa_ms)"

  bucket_options {
    explicit_buckets {
      bounds = [250, 500, 750, 1000, 1500, 2000, 2500, 3500, 5000]
    }
  }
}

# ---- is it up
resource "google_monitoring_uptime_check_config" "ready" {
  project      = var.project_id
  display_name = "${local.prefix} readiness"
  timeout      = "10s"
  period       = "60s"

  http_check {
    path           = "/readyz"
    port           = 443
    use_ssl        = true
    validate_ssl   = true
    request_method = "GET"
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = trimprefix(local.origins[0], "https://")
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_monitoring_alert_policy" "down" {
  project               = var.project_id
  display_name          = "${local.prefix}: not ready"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "Readiness check failing from more than one location"
    condition_threshold {
      filter          = "metric.type = \"monitoring.googleapis.com/uptime_check/check_passed\" AND metric.labels.check_id = \"${google_monitoring_uptime_check_config.ready.uptime_check_id}\" AND resource.type = \"uptime_url\""
      comparison      = "COMPARISON_GT"
      threshold_value = 1
      duration        = "300s"

      aggregations {
        alignment_period     = "1200s"
        per_series_aligner   = "ALIGN_NEXT_OLDER"
        cross_series_reducer = "REDUCE_COUNT_FALSE"
        group_by_fields      = ["resource.label.*"]
      }

      trigger {
        count = 1
      }
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "The service is failing its readiness check (the database is unreachable, or the instance is not starting). See docs/RUNBOOK.md, section 'Not ready'."
  }
}

# ---- is it healthy
resource "google_monitoring_alert_policy" "server_errors" {
  project               = var.project_id
  display_name          = "${local.prefix}: server errors"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "5xx responses above 3 per minute"
    condition_threshold {
      filter          = "${local.run_filter} AND metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code_class = \"5xx\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.05
      duration        = "300s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_RATE"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "The service is returning server errors. Find the request id in the response body and search the logs for it. See docs/RUNBOOK.md, section 'Server errors'."
  }
}

resource "google_monitoring_alert_policy" "error_logs" {
  project               = var.project_id
  display_name          = "${local.prefix}: errors in the logs"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "5 or more error log lines in 5 minutes"
    condition_threshold {
      filter          = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.errors.name}\" AND resource.type = \"cloud_run_revision\""
      comparison      = "COMPARISON_GE"
      threshold_value = 5
      duration        = "0s"

      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "The application is writing errors. Open Logs Explorer with severity>=ERROR for this service."
  }
}

resource "google_monitoring_alert_policy" "model_unreachable" {
  project               = var.project_id
  display_name          = "${local.prefix}: voice model connection failing"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "Circuit breaker open: the voice model is not reachable"
    condition_threshold {
      filter          = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.breaker_open.name}\" AND resource.type = \"cloud_run_revision\""
      comparison      = "COMPARISON_GE"
      threshold_value = 1
      duration        = "0s"

      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "10 or more failed model connections in 5 minutes"
    condition_threshold {
      filter          = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.live_connect_failed.name}\" AND resource.type = \"cloud_run_revision\""
      comparison      = "COMPARISON_GE"
      threshold_value = 10
      duration        = "0s"

      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Workers are being told the voice assistant is unavailable. Check Gemini quota and status, then see docs/RUNBOOK.md, section 'Voice model down'."
  }
}

resource "google_monitoring_alert_policy" "slow_answers" {
  project               = var.project_id
  display_name          = "${local.prefix}: slow answers"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "95th percentile time to first audio above ${var.turn_latency_alert_ms} ms"
    condition_threshold {
      filter          = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.turn_ttfa.name}\" AND resource.type = \"cloud_run_revision\""
      comparison      = "COMPARISON_GT"
      threshold_value = var.turn_latency_alert_ms
      duration        = "600s"

      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }

      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "3600s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Workers are waiting too long for the first word of an answer. See docs/RUNBOOK.md, section 'Slow answers'."
  }
}

# ---- is it running out of room
resource "google_monitoring_alert_policy" "saturation" {
  project               = var.project_id
  display_name          = "${local.prefix}: running out of room"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "Instances at the maximum for 15 minutes"
    condition_threshold {
      filter          = "${local.run_filter} AND metric.type = \"run.googleapis.com/container/instance_count\" AND metric.labels.state = \"active\""
      comparison      = "COMPARISON_GE"
      threshold_value = var.max_instances
      duration        = "900s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MAX"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "CPU above 80% for 10 minutes"
    condition_threshold {
      filter          = "${local.run_filter} AND metric.type = \"run.googleapis.com/container/cpu/utilizations\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.8
      duration        = "600s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }

      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "Memory above 85% for 10 minutes"
    condition_threshold {
      filter          = "${local.run_filter} AND metric.type = \"run.googleapis.com/container/memory/utilizations\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      duration        = "600s"

      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_PERCENTILE_95"
        cross_series_reducer = "REDUCE_MAX"
      }

      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "3600s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Capacity is tight. Raise max_instances, or lower max_sessions_per_instance if CPU is the limit. See docs/CAPACITY.md."
  }
}

resource "google_monitoring_alert_policy" "budget_used" {
  project               = var.project_id
  display_name          = "${local.prefix}: today's usage budget refusing sessions"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "Sessions refused because the daily budget is used up"
    condition_threshold {
      filter          = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.admission_refused.name}\" AND resource.type = \"cloud_run_revision\" AND metric.labels.code = \"DAILY_LIMIT_REACHED\""
      comparison      = "COMPARISON_GE"
      threshold_value = 1
      duration        = "0s"

      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_SUM"
      }

      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "86400s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "The daily spend or audio-minute cap was reached and new sessions are being refused until midnight UTC. Raise the cap only after checking the usage."
  }
}

resource "google_monitoring_alert_policy" "kill_switch" {
  project               = var.project_id
  display_name          = "${local.prefix}: kill switch changed"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "An administrator changed the kill switch"
    condition_matched_log {
      filter = "${local.log_filter} AND jsonPayload.message = \"[admin] kill switch changed\""
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "300s"
    }
  }

  documentation {
    mime_type = "text/markdown"
    content   = "The kill switch was turned on or off. The log line records which administrator did it."
  }
}

# ---- one place to look
resource "google_monitoring_dashboard" "overview" {
  project = var.project_id
  dashboard_json = jsonencode({
    displayName = "${local.prefix} overview"
    mosaicLayout = {
      columns = 12
      tiles = [
        {
          width = 6, height = 4, xPos = 0, yPos = 0
          widget = {
            title = "Sessions started (per minute)"
            xyChart = {
              dataSets = [{
                plotType = "STACKED_BAR"
                timeSeriesQuery = { timeSeriesFilter = {
                  filter      = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.sessions_started.name}\" AND resource.type = \"cloud_run_revision\""
                  aggregation = { alignmentPeriod = "60s", perSeriesAligner = "ALIGN_SUM", crossSeriesReducer = "REDUCE_SUM" }
                } }
              }]
            }
          }
        },
        {
          width = 6, height = 4, xPos = 6, yPos = 0
          widget = {
            title = "Time to first audio, 95th percentile (ms)"
            xyChart = {
              dataSets = [{
                plotType = "LINE"
                timeSeriesQuery = { timeSeriesFilter = {
                  filter      = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.turn_ttfa.name}\" AND resource.type = \"cloud_run_revision\""
                  aggregation = { alignmentPeriod = "300s", perSeriesAligner = "ALIGN_PERCENTILE_95", crossSeriesReducer = "REDUCE_MAX" }
                } }
              }]
            }
          }
        },
        {
          width = 6, height = 4, xPos = 0, yPos = 4
          widget = {
            title = "Responses by class (per second)"
            xyChart = {
              dataSets = [{
                plotType = "STACKED_AREA"
                timeSeriesQuery = { timeSeriesFilter = {
                  filter      = "${local.run_filter} AND metric.type = \"run.googleapis.com/request_count\""
                  aggregation = { alignmentPeriod = "60s", perSeriesAligner = "ALIGN_RATE", crossSeriesReducer = "REDUCE_SUM", groupByFields = ["metric.label.response_code_class"] }
                } }
              }]
            }
          }
        },
        {
          width = 6, height = 4, xPos = 6, yPos = 4
          widget = {
            title = "Instances"
            xyChart = {
              dataSets = [{
                plotType = "LINE"
                timeSeriesQuery = { timeSeriesFilter = {
                  filter      = "${local.run_filter} AND metric.type = \"run.googleapis.com/container/instance_count\""
                  aggregation = { alignmentPeriod = "60s", perSeriesAligner = "ALIGN_MAX", crossSeriesReducer = "REDUCE_SUM", groupByFields = ["metric.label.state"] }
                } }
              }]
            }
          }
        },
        {
          width = 6, height = 4, xPos = 0, yPos = 8
          widget = {
            title = "CPU and memory use, 95th percentile"
            xyChart = {
              dataSets = [
                {
                  plotType = "LINE"
                  timeSeriesQuery = { timeSeriesFilter = {
                    filter      = "${local.run_filter} AND metric.type = \"run.googleapis.com/container/cpu/utilizations\""
                    aggregation = { alignmentPeriod = "60s", perSeriesAligner = "ALIGN_PERCENTILE_95", crossSeriesReducer = "REDUCE_MAX" }
                  } }
                },
                {
                  plotType = "LINE"
                  timeSeriesQuery = { timeSeriesFilter = {
                    filter      = "${local.run_filter} AND metric.type = \"run.googleapis.com/container/memory/utilizations\""
                    aggregation = { alignmentPeriod = "60s", perSeriesAligner = "ALIGN_PERCENTILE_95", crossSeriesReducer = "REDUCE_MAX" }
                  } }
                },
              ]
            }
          }
        },
        {
          width = 6, height = 4, xPos = 6, yPos = 8
          widget = {
            title = "Errors and refused sessions (per 5 minutes)"
            xyChart = {
              dataSets = [
                {
                  plotType = "STACKED_BAR"
                  timeSeriesQuery = { timeSeriesFilter = {
                    filter      = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.errors.name}\" AND resource.type = \"cloud_run_revision\""
                    aggregation = { alignmentPeriod = "300s", perSeriesAligner = "ALIGN_DELTA", crossSeriesReducer = "REDUCE_SUM" }
                  } }
                },
                {
                  plotType = "STACKED_BAR"
                  timeSeriesQuery = { timeSeriesFilter = {
                    filter      = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.admission_refused.name}\" AND resource.type = \"cloud_run_revision\""
                    aggregation = { alignmentPeriod = "300s", perSeriesAligner = "ALIGN_DELTA", crossSeriesReducer = "REDUCE_SUM", groupByFields = ["metric.label.code"] }
                  } }
                },
              ]
            }
          }
        },
      ]
    }
  })
}

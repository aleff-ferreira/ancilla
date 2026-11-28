# Cloud Monitoring alerts and Billing Budget notification.
# IMPORTANT: GCP Billing Budgets are NOTIFICATIONS ONLY — they do NOT automatically cap or stop spending.

resource "google_monitoring_notification_channel" "email" {
  count        = var.alert_email != "" ? 1 : 0
  display_name = "Ancilla Cloud Ops Email"
  type         = "email"

  labels = {
    email_address = var.alert_email
  }
}

resource "google_monitoring_alert_policy" "high_cpu" {
  display_name = "Ancilla Cloud Primary High CPU (>85% for 10m)"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "VM CPU utilization > 85%"
    condition_threshold {
      filter          = "resource.type = \"gce_instance\" AND metric.type = \"compute.googleapis.com/instance/cpu/utilization\" AND metric.labels.instance_name = \"${var.instance_name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0.85
      duration        = "600s"

      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MEAN"
      }
    }
  }

  notification_channels = var.alert_email != "" ? [google_monitoring_notification_channel.email[0].name] : []

  documentation {
    content   = "Ancilla Cloud primary VM sustained >85% CPU for 10 minutes. Inspect journalctl -u ancilla-cloud and active tasks via IAP SSH or Tailscale."
    mime_type = "text/markdown"
  }
}

resource "google_monitoring_alert_policy" "vm_uptime_absent" {
  display_name = "Ancilla Cloud Primary VM Heartbeat Missing (>5m)"
  combiner     = "OR"
  enabled      = true

  conditions {
    display_name = "GCE instance uptime metric absent"
    condition_absent {
      filter   = "resource.type = \"gce_instance\" AND metric.type = \"compute.googleapis.com/instance/uptime\" AND metric.labels.instance_name = \"${var.instance_name}\""
      duration = "300s"

      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_RATE"
      }
    }
  }

  notification_channels = var.alert_email != "" ? [google_monitoring_notification_channel.email[0].name] : []

  documentation {
    content   = "Ancilla Cloud primary VM stopped reporting GCE uptime metrics for 5 minutes. Verify VM state and automatic recovery."
    mime_type = "text/markdown"
  }
}

data "google_project" "current" {
  project_id = var.project_id
}

# Billing budget notification (requires billingbudgets.googleapis.com enabled and billing_account_id provided).
# Reminder: billing alerts notify you of forecasted/actual spend; they do NOT guarantee a spending ceiling.
resource "google_billing_budget" "ancilla_monthly_alert" {
  count           = var.billing_account_id != "" ? 1 : 0
  billing_account = var.billing_account_id
  display_name    = "Ancilla Cloud Monthly Spend Notification (${var.project_id})"

  budget_filter {
    projects = ["projects/${data.google_project.current.number}"]
  }

  amount {
    specified_amount {
      currency_code = var.monthly_budget_currency
      units         = tostring(var.monthly_budget_alert_amount)
    }
  }

  threshold_rules {
    threshold_percent = 0.5
    spend_basis       = "CURRENT_SPEND"
  }

  threshold_rules {
    threshold_percent = 0.85
    spend_basis       = "CURRENT_SPEND"
  }

  threshold_rules {
    threshold_percent = 1.0
    spend_basis       = "FORECASTED_SPEND"
  }

  all_updates_rule {
    monitoring_notification_channels = var.alert_email != "" ? [google_monitoring_notification_channel.email[0].name] : []
    disable_default_iam_recipients   = false
  }
}

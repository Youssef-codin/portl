# The stub's event source mapping, applied once the server runs: its broker password and Redpanda's CA only
# exist then (docs/deploy.md, step 6). Separate from ../core so that one never depends on the server's state.

terraform {
  required_version = ">= 1.10"

  backend "s3" {
    key          = "events.tfstate"
    use_lockfile = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

variable "aws_region" {
  type = string
}

variable "kafka_public_host" {
  description = "Redpanda's public name, which its certificate is made for."
  type        = string
}

variable "redpanda_ca_file" {
  description = "Redpanda's CA certificate, printed by redpanda-tls on the server."
  type        = string
}

variable "redpanda_stub_password" {
  description = "REDPANDA_STUB_PASSWORD from the server's .env."
  type        = string
  sensitive   = true
}

locals {
  topic      = "identity.user-events"
  kafka_port = 9093
}

data "aws_lambda_function" "stub" {
  function_name = "portl-stub"
}

resource "aws_secretsmanager_secret" "stub_login" {
  name                    = "portl/redpanda/stub-login"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "stub_login" {
  secret_id     = aws_secretsmanager_secret.stub_login.id
  secret_string = jsonencode({ username = "stub", password = var.redpanda_stub_password })
}

resource "aws_secretsmanager_secret" "redpanda_ca" {
  name                    = "portl/redpanda/ca"
  recovery_window_in_days = 0
}

resource "aws_secretsmanager_secret_version" "redpanda_ca" {
  secret_id     = aws_secretsmanager_secret.redpanda_ca.id
  secret_string = jsonencode({ certificate = file(var.redpanda_ca_file) })
}

resource "aws_lambda_event_source_mapping" "stub" {
  function_name     = data.aws_lambda_function.stub.arn
  topics            = [local.topic]
  starting_position = "TRIM_HORIZON"

  self_managed_event_source {
    endpoints = { KAFKA_BOOTSTRAP_SERVERS = "${var.kafka_public_host}:${local.kafka_port}" }
  }

  self_managed_kafka_event_source_config {
    consumer_group_id = "stub"
  }

  source_access_configuration {
    type = "SASL_SCRAM_256_AUTH"
    uri  = aws_secretsmanager_secret.stub_login.arn
  }

  source_access_configuration {
    type = "SERVER_ROOT_CA_CERTIFICATE"
    uri  = aws_secretsmanager_secret.redpanda_ca.arn
  }

  # The secrets must hold values before AWS first reads them.
  depends_on = [aws_secretsmanager_secret_version.stub_login, aws_secretsmanager_secret_version.redpanda_ca]
}

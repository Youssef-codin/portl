terraform {
  required_version = ">= 1.10"

  # Bucket and region come from ../backend.hcl (docs/deploy.md).
  backend "s3" {
    key          = "core.tfstate"
    use_lockfile = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
    oci = {
      source  = "oracle/oci"
      version = "~> 7.32"
    }
    tailscale = {
      source  = "tailscale/tailscale"
      version = "~> 0.30"
    }
    neon = {
      source  = "kislerdm/neon"
      version = "~> 0.18"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8"
    }
  }
}

# Credentials come from the laptop: the AWS CLI, ~/.oci/config, TAILSCALE_API_KEY and NEON_API_KEY.
provider "aws" {
  region = var.aws_region
}

provider "oci" {
  config_file_profile = "DEFAULT"
}

provider "tailscale" {}

provider "neon" {}

variable "aws_region" {
  description = "The Lambdas' region. The gateway signs for this one only, and Neon goes in the matching aws- region."
  type        = string
}

variable "compartment_id" {
  description = "The Oracle tenancy's OCID."
  type        = string
}

variable "availability_domain" {
  description = "Which of the region's availability domains the server goes in, from 0. Try another on \"Out of host capacity\"."
  type        = number
  default     = 0
}

variable "ssh_public_key" {
  type = string
}

variable "product_function_arns" {
  description = "Each product's function ARN, as its team gives it (docs/deploy.md, step 8). The stub is always included."
  type        = list(string)
  default     = []
}

variable "event_subscriber_accounts" {
  description = "Other AWS accounts whose products may subscribe to user events (docs/deploy.md, step 8)."
  type        = list(string)
  default     = []
}

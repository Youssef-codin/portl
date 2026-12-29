variable "aws_region" {
  description = "The Lambdas' region. The gateway signs for this one only, and Neon goes in the matching aws- region."
  type        = string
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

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

variable "budget_email" {
  description = "Where the AWS budget alert goes. Leave it unset if the account already has a budget, and none is made."
  type        = string
  default     = null
}

variable "budget_limit_usd" {
  description = "The monthly AWS spend that emails budget_email. The default alerts on the first cent."
  type        = string
  default     = "0.01"
}

variable "product_function_arns" {
  description = "Each product's function ARN, as its team gives it (docs/deploy.md, step 8). The stub is always included."
  type        = list(string)
  default     = []
}

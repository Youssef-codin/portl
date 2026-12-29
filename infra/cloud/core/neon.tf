# Identity's database. Its connection string is in this state but in no output; take it from Neon's console.
resource "neon_project" "database" {
  name = "portl"
  # Close to the Lambdas, which the spec puts close to Heroku's region.
  region_id  = "aws-${var.aws_region}"
  pg_version = 17
  # The provider's default is a day; the Free plan allows six hours.
  history_retention_seconds = 21600

  autoscaling_limit_min_cu = 0.25
  autoscaling_limit_max_cu = 0.25
  # The Free plan sleeps after 5 idle minutes and refuses any other setting.

  lifecycle {
    prevent_destroy = true
  }
}

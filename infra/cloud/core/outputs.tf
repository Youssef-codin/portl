output "server_public_ip" {
  value = oci_core_public_ip.server.ip_address
}

output "stub_url" {
  value = aws_lambda_function_url.stub.function_url
}

output "gateway_user" {
  value = aws_iam_user.gateway.name
}

output "identity_user" {
  value = aws_iam_user.identity.name
}

output "events_topic_arn" {
  value = aws_sns_topic.user_events.arn
}

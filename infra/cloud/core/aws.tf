# The stub product, reached through its IAM-auth function URL and, from ../events, its event source mapping.

data "archive_file" "stub" {
  type = "zip"
  # Made by `bun run stub:build`.
  source_file = "${path.module}/../../../dist/stub/index.mjs"
  output_path = "${path.module}/.build/stub.zip"
}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "stub" {
  name               = "portl-stub"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy_attachment" "stub_logs" {
  role       = aws_iam_role.stub.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# The event source mapping reads its broker login and CA as the function's role.
data "aws_iam_policy_document" "stub_broker_secrets" {
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    # Secrets Manager adds a random suffix to each name.
    resources = [
      "arn:aws:secretsmanager:${var.aws_region}:*:secret:portl/redpanda/stub-login-*",
      "arn:aws:secretsmanager:${var.aws_region}:*:secret:portl/redpanda/ca-*",
    ]
  }
}

resource "aws_iam_role_policy" "stub_broker_secrets" {
  name   = "broker-secrets"
  role   = aws_iam_role.stub.id
  policy = data.aws_iam_policy_document.stub_broker_secrets.json
}

resource "aws_lambda_function" "stub" {
  function_name    = "portl-stub"
  role             = aws_iam_role.stub.arn
  filename         = data.archive_file.stub.output_path
  source_code_hash = data.archive_file.stub.output_base64sha256
  handler          = "index.handler"
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  timeout          = 10
}

resource "aws_lambda_function_url" "stub" {
  function_name      = aws_lambda_function.stub.function_name
  authorization_type = "AWS_IAM"
}

# The gateways' user may call function URLs and nothing else. Its access key is made by hand, so the secret is
# never in this state (docs/deploy.md).
resource "aws_iam_user" "gateway" {
  name = "portl-gateway"
}

locals {
  products = concat([aws_lambda_function.stub.arn], var.product_function_arns)
}

data "aws_iam_policy_document" "gateway_invoke" {
  statement {
    actions   = ["lambda:InvokeFunctionUrl"]
    resources = local.products
    condition {
      test     = "StringEquals"
      variable = "lambda:FunctionUrlAuthType"
      values   = ["AWS_IAM"]
    }
  }

  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = local.products
    condition {
      test     = "Bool"
      variable = "lambda:InvokedViaFunctionUrl"
      values   = ["true"]
    }
  }
}

resource "aws_iam_user_policy" "gateway_invoke" {
  name   = "portl-invoke"
  user   = aws_iam_user.gateway.name
  policy = data.aws_iam_policy_document.gateway_invoke.json
}

# Every request past the gateway invokes a Lambda.
resource "aws_budgets_budget" "monthly" {
  count        = var.budget_email == null ? 0 : 1
  name         = "portl"
  budget_type  = "COST"
  limit_amount = var.budget_limit_usd
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.budget_email]
  }
}

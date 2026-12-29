# Identity's user events: an SNS FIFO topic, and for each product an SQS FIFO queue that invokes its Lambda.
# The stub's queue is here; a product makes its own (docs/product-contract.md).

data "aws_caller_identity" "current" {}

resource "aws_sns_topic" "user_events" {
  # USER_EVENTS_TOPIC in packages/auth-contract.
  name       = "identity-user-events.fifo"
  fifo_topic = true
}

# The relay's user may publish user events and nothing else. Its access key is made by hand, as the gateway's is.
resource "aws_iam_user" "identity" {
  name = "portl-identity"
}

data "aws_iam_policy_document" "identity_publish" {
  statement {
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.user_events.arn]
  }
}

resource "aws_iam_user_policy" "identity_publish" {
  name   = "portl-publish-events"
  user   = aws_iam_user.identity.name
  policy = data.aws_iam_policy_document.identity_publish.json
}

data "aws_iam_policy_document" "user_events" {
  # Spec: only the event relay can publish identity's events, whatever else an IAM policy in the account allows.
  statement {
    sid       = "OnlyTheRelayPublishes"
    effect    = "Deny"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.user_events.arn]
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
    condition {
      test     = "StringNotEquals"
      variable = "aws:PrincipalArn"
      values   = [aws_iam_user.identity.arn]
    }
  }

  statement {
    sid       = "AccountsMaySubscribe"
    actions   = ["sns:Subscribe"]
    resources = [aws_sns_topic.user_events.arn]
    principals {
      type        = "AWS"
      identifiers = concat([data.aws_caller_identity.current.account_id], var.event_subscriber_accounts)
    }
  }
}

resource "aws_sns_topic_policy" "user_events" {
  arn    = aws_sns_topic.user_events.arn
  policy = data.aws_iam_policy_document.user_events.json
}

resource "aws_sqs_queue" "stub_events_failed" {
  name                      = "portl-stub-events-failed.fifo"
  fifo_queue                = true
  message_retention_seconds = 14 * 24 * 60 * 60
}

resource "aws_sqs_queue" "stub_events" {
  name                      = "portl-stub-events.fifo"
  fifo_queue                = true
  message_retention_seconds = 14 * 24 * 60 * 60
  # AWS advises six times the function's timeout.
  visibility_timeout_seconds = 6 * aws_lambda_function.stub.timeout

  # A failing event holds up only its own user, and giving up on it breaks that user's order. So the count is
  # the highest SQS allows: at one try a minute, about 16 hours.
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.stub_events_failed.arn
    maxReceiveCount     = 1000
  })
}

data "aws_iam_policy_document" "stub_events" {
  statement {
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.stub_events.arn]
    principals {
      type        = "Service"
      identifiers = ["sns.amazonaws.com"]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_sns_topic.user_events.arn]
    }
  }
}

resource "aws_sqs_queue_policy" "stub_events" {
  queue_url = aws_sqs_queue.stub_events.id
  policy    = data.aws_iam_policy_document.stub_events.json
}

resource "aws_sns_topic_subscription" "stub" {
  topic_arn            = aws_sns_topic.user_events.arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.stub_events.arn
  raw_message_delivery = true

  depends_on = [aws_sqs_queue_policy.stub_events]
}

data "aws_iam_policy_document" "stub_read_events" {
  statement {
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
    resources = [aws_sqs_queue.stub_events.arn]
  }
}

resource "aws_iam_role_policy" "stub_read_events" {
  name   = "read-events"
  role   = aws_iam_role.stub.id
  policy = data.aws_iam_policy_document.stub_read_events.json
}

resource "aws_lambda_event_source_mapping" "stub" {
  function_name           = aws_lambda_function.stub.arn
  event_source_arn        = aws_sqs_queue.stub_events.arn
  function_response_types = ["ReportBatchItemFailures"]
  # In a larger batch, a failing event's later ones for the same user are handed back untried, and each time
  # counts towards their own maxReceiveCount.
  batch_size = 1

  depends_on = [aws_iam_role_policy.stub_read_events]
}

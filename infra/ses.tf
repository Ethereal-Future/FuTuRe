# ── SES Sending Domain (issue #1352) ─────────────────────────────────────────
# Verifies the transactional sending domain in SES, enables Easy DKIM and a
# custom MAIL FROM domain, and publishes the DKIM / SPF / DMARC records to
# Route53 so outbound mail passes DMARC alignment.
# Everything here is skipped when var.email_domain is empty.
# See docs/guides/email-setup.md for the full DNS reference.

locals {
  ses_enabled      = var.email_domain != "" && var.route53_zone_id != ""
  mail_from_domain = "${var.email_mail_from_subdomain}.${var.email_domain}"

  # App-level DKIM signing (nodemailer) for non-SES SMTP relays
  app_dkim_enabled = var.email_domain != "" && var.dkim_key_selector != ""
}

resource "aws_sesv2_email_identity" "sending_domain" {
  count                  = local.ses_enabled ? 1 : 0
  email_identity         = var.email_domain
  configuration_set_name = aws_sesv2_configuration_set.transactional[0].configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

# Easy DKIM: three CNAMEs pointing at SES-managed public keys
resource "aws_route53_record" "ses_dkim" {
  count   = local.ses_enabled ? 3 : 0
  zone_id = var.route53_zone_id
  name    = "${aws_sesv2_email_identity.sending_domain[0].dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.email_domain}"
  type    = "CNAME"
  ttl     = 1800
  records = ["${aws_sesv2_email_identity.sending_domain[0].dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

# Custom MAIL FROM so the envelope sender (Return-Path) aligns with the From domain for SPF
resource "aws_sesv2_email_identity_mail_from_attributes" "sending_domain" {
  count                  = local.ses_enabled ? 1 : 0
  email_identity         = aws_sesv2_email_identity.sending_domain[0].email_identity
  mail_from_domain       = local.mail_from_domain
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_route53_record" "ses_mail_from_mx" {
  count   = local.ses_enabled ? 1 : 0
  zone_id = var.route53_zone_id
  name    = local.mail_from_domain
  type    = "MX"
  ttl     = 1800
  records = ["10 feedback-smtp.${var.aws_region}.amazonses.com"]
}

resource "aws_route53_record" "ses_mail_from_spf" {
  count   = local.ses_enabled ? 1 : 0
  zone_id = var.route53_zone_id
  name    = local.mail_from_domain
  type    = "TXT"
  ttl     = 1800
  records = ["v=spf1 include:amazonses.com ~all"]
}

resource "aws_route53_record" "dmarc" {
  count   = local.ses_enabled ? 1 : 0
  zone_id = var.route53_zone_id
  name    = "_dmarc.${var.email_domain}"
  type    = "TXT"
  ttl     = 1800
  records = [
    "v=DMARC1; p=${var.dmarc_policy}; adkim=r; aspf=r;${var.dmarc_report_email != "" ? " rua=mailto:${var.dmarc_report_email};" : ""}"
  ]
}

# ── SES Bounce & Complaint Notifications (issue #1729) ───────────────────────
# Configuration set with dedicated KMS-encrypted SNS topics so bounces and
# complaints are published for automated suppression-list and sender-reputation
# management.

data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "ses_sns_kms" {
  count = local.ses_enabled ? 1 : 0

  statement {
    sid       = "EnableRootPermissions"
    effect    = "Allow"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }

  statement {
    sid       = "AllowSESEncryptSNS"
    effect    = "Allow"
    actions   = ["kms:GenerateDataKey*", "kms:Decrypt"]
    resources = ["*"]

    principals {
      type        = "Service"
      identifiers = ["ses.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_kms_key" "ses_sns" {
  count                   = local.ses_enabled ? 1 : 0
  description             = "KMS key encrypting SES bounce and complaint SNS topics for ${local.name_prefix}."
  enable_key_rotation     = true
  deletion_window_in_days = 7
  policy                  = data.aws_iam_policy_document.ses_sns_kms[0].json
}

resource "aws_kms_alias" "ses_sns" {
  count         = local.ses_enabled ? 1 : 0
  name          = "alias/${local.name_prefix}-ses-sns"
  target_key_id = aws_kms_key.ses_sns[0].key_id
}

resource "aws_sesv2_configuration_set" "transactional" {
  count                  = local.ses_enabled ? 1 : 0
  configuration_set_name = "${local.name_prefix}-ses-transactional"

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }

  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
}

resource "aws_sns_topic" "ses_bounces" {
  count             = local.ses_enabled ? 1 : 0
  name              = "${local.name_prefix}-ses-bounces"
  kms_master_key_id = aws_kms_key.ses_sns[0].arn
}

resource "aws_sns_topic" "ses_complaints" {
  count             = local.ses_enabled ? 1 : 0
  name              = "${local.name_prefix}-ses-complaints"
  kms_master_key_id = aws_kms_key.ses_sns[0].arn
}

data "aws_iam_policy_document" "ses_bounces_topic" {
  count = local.ses_enabled ? 1 : 0

  statement {
    sid       = "AllowSESPublishBounces"
    effect    = "Allow"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.ses_bounces[0].arn]

    principals {
      type        = "Service"
      identifiers = ["ses.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }

    condition {
      test     = "ArnEquals"
      variable = "AWS:SourceArn"
      values   = [aws_sesv2_configuration_set.transactional[0].arn]
    }
  }
}

data "aws_iam_policy_document" "ses_complaints_topic" {
  count = local.ses_enabled ? 1 : 0

  statement {
    sid       = "AllowSESPublishComplaints"
    effect    = "Allow"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.ses_complaints[0].arn]

    principals {
      type        = "Service"
      identifiers = ["ses.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }

    condition {
      test     = "ArnEquals"
      variable = "AWS:SourceArn"
      values   = [aws_sesv2_configuration_set.transactional[0].arn]
    }
  }
}

resource "aws_sns_topic_policy" "ses_bounces" {
  count  = local.ses_enabled ? 1 : 0
  arn    = aws_sns_topic.ses_bounces[0].arn
  policy = data.aws_iam_policy_document.ses_bounces_topic[0].json
}

resource "aws_sns_topic_policy" "ses_complaints" {
  count  = local.ses_enabled ? 1 : 0
  arn    = aws_sns_topic.ses_complaints[0].arn
  policy = data.aws_iam_policy_document.ses_complaints_topic[0].json
}

resource "aws_sesv2_configuration_set_event_destination" "bounces" {
  count                  = local.ses_enabled ? 1 : 0
  configuration_set_name = aws_sesv2_configuration_set.transactional[0].configuration_set_name
  event_destination_name = "bounces-sns"

  event_destination {
    enabled              = true
    matching_event_types = ["BOUNCE"]

    sns_destination {
      topic_arn = aws_sns_topic.ses_bounces[0].arn
    }
  }
}

resource "aws_sesv2_configuration_set_event_destination" "complaints" {
  count                  = local.ses_enabled ? 1 : 0
  configuration_set_name = aws_sesv2_configuration_set.transactional[0].configuration_set_name
  event_destination_name = "complaints-sns"

  event_destination {
    enabled              = true
    matching_event_types = ["COMPLAINT"]

    sns_destination {
      topic_arn = aws_sns_topic.ses_complaints[0].arn
    }
  }
}

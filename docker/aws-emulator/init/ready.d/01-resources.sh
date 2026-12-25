#!/bin/sh
# Creates the local S3 buckets and the SNS/SQS resources the API will use.
# Runs inside the emulator container on every start, after the AWS APIs are up
# (ready hook). Every step is safe to repeat, because state survives restarts.
# Uses only the standard AWS CLI, so it works unchanged with LocalStack too.
set -eu

PREFIX="${IVU_AWS_RESOURCE_PREFIX:-ivu-local}"
REGION="${AWS_DEFAULT_REGION:-us-east-1}"

create_bucket() {
  bucket="$1"
  shift
  if aws s3api head-bucket --bucket "$bucket" >/dev/null 2>&1; then
    echo "bucket exists: $bucket"
  elif [ "$REGION" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "$bucket" "$@" >/dev/null
    echo "bucket created: $bucket"
  else
    aws s3api create-bucket --bucket "$bucket" \
      --create-bucket-configuration "LocationConstraint=$REGION" "$@" >/dev/null
    echo "bucket created: $bucket"
  fi
  # On every start, so a block removed by hand is restored.
  aws s3api put-public-access-block --bucket "$bucket" --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
}

# Files (uploads, documents). Private, versioned.
create_bucket "$PREFIX-files"
aws s3api put-bucket-versioning --bucket "$PREFIX-files" --versioning-configuration Status=Enabled
# Browsers send uploads straight to the bucket with a presigned POST
# (Milestone 1 task 6), so the web app's origin may POST; downloads are
# presigned GETs. Nothing else is allowed cross-origin. Versioning above is
# required: the API pins the checked version of every file.
files_origin="${IVU_FILES_CORS_ORIGIN:-http://localhost:3100}"
aws s3api put-bucket-cors --bucket "$PREFIX-files" --cors-configuration \
  "{\"CORSRules\":[{\"AllowedOrigins\":[\"$files_origin\"],\"AllowedMethods\":[\"POST\",\"GET\"],\"AllowedHeaders\":[\"*\"],\"MaxAgeSeconds\":600}]}"

# AI run payloads (Milestone 2 task 17): the redacted prompt and the answer
# of each gateway call, written once by the AI gateway. Private, versioned,
# no cross-origin access.
create_bucket "$PREFIX-ai-payloads"
aws s3api put-bucket-versioning --bucket "$PREFIX-ai-payloads" --versioning-configuration Status=Enabled

# Domain events: outbox relay -> SNS topic -> SQS queue (with dead-letter queue).
# The outbox relay (Milestone 0 task 10) publishes to this topic (DOMAIN_EVENTS_TOPIC_ARN).
topic_arn=$(aws sns create-topic --name "$PREFIX-domain-events" --query TopicArn --output text)

dlq_url=$(aws sqs create-queue --queue-name "$PREFIX-domain-events-dlq" --query QueueUrl --output text)
dlq_arn=$(aws sqs get-queue-attributes --queue-url "$dlq_url" --attribute-names QueueArn \
  --query Attributes.QueueArn --output text)

queue_url=$(aws sqs create-queue --queue-name "$PREFIX-domain-events" --query QueueUrl --output text)
queue_arn=$(aws sqs get-queue-attributes --queue-url "$queue_url" --attribute-names QueueArn \
  --query Attributes.QueueArn --output text)

cat >/tmp/queue-attributes.json <<EOF
{
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"$dlq_arn\",\"maxReceiveCount\":\"5\"}",
  "Policy": "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"sns.amazonaws.com\"},\"Action\":\"sqs:SendMessage\",\"Resource\":\"$queue_arn\",\"Condition\":{\"ArnEquals\":{\"aws:SourceArn\":\"$topic_arn\"}}}]}"
}
EOF
aws sqs set-queue-attributes --queue-url "$queue_url" --attributes file:///tmp/queue-attributes.json
rm -f /tmp/queue-attributes.json

existing=$(aws sns list-subscriptions-by-topic --topic-arn "$topic_arn" \
  --query "Subscriptions[?Endpoint=='$queue_arn'].SubscriptionArn" --output text)
if [ -z "$existing" ] || [ "$existing" = "None" ]; then
  aws sns subscribe --topic-arn "$topic_arn" --protocol sqs --notification-endpoint "$queue_arn" \
    --attributes RawMessageDelivery=true >/dev/null
  echo "subscribed $queue_arn to $topic_arn"
fi

echo "local AWS resources ready"

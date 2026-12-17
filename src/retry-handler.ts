import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DeleteMessageBatchCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { recordUsage, usageTransaction, type UsageRecord } from './ledger';

/**
 * Durable retry path for usage an app could not record after the provider already answered.
 * Messages are UsageRecords (any app); recording is idempotent, so redelivery is harmless.
 * A message that can never be recorded is parked in the dead-letter queue at once; one that keeps
 * failing lands there after 10 receives (10 runs of [drain], about 2.5 hours). The DLQ alarms; the nightly redrive (redrive-handler.ts)
 * puts its valid records back.
 */
const TABLE_NAME = process.env.TABLE_NAME ?? '';
const DLQ_URL = process.env.DLQ_URL ?? '';
const QUEUE_URL = process.env.QUEUE_URL ?? '';
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});

/** The record a message holds, or undefined when it can never be recorded (not JSON, no keys, no transaction). */
export function recordable(body: string, table: string): UsageRecord | undefined {
  try {
    const r = JSON.parse(body) as UsageRecord;
    if (![r.appId, r.sub, r.requestId, r.requestTime].every((v) => typeof v === 'string' && v)) return undefined;
    usageTransaction(table, r);
    return r;
  } catch {
    return undefined;
  }
}

export async function retryUsage(
  ddb: DynamoDBDocumentClient,
  sqs: SQSClient,
  cfg: { tableName: string; dlqUrl: string },
  event: SQSEvent,
): Promise<SQSBatchResponse> {
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const message of event.Records) {
    try {
      const record = recordable(message.body, cfg.tableName);
      if (!record) {
        await sqs.send(new SendMessageCommand({ QueueUrl: cfg.dlqUrl, MessageBody: message.body }));
        console.error('USAGE_RECORD_PARKED', { messageId: message.messageId });
        continue;
      }
      const outcome = await recordUsage(ddb, cfg.tableName, record);
      console.log('USAGE_RECORD_RETRIED', { appId: record.appId, requestId: record.requestId, outcome });
    } catch (err) {
      console.warn('USAGE_RETRY_FAILED', {
        messageId: message.messageId,
        receiveCount: message.attributes?.ApproximateReceiveCount,
        err,
      });
      batchItemFailures.push({ itemIdentifier: message.messageId });
    }
  }
  return { batchItemFailures };
}

/**
 * Every 15 minutes (MeteringRetry's schedule): receives the queue's records until it is empty or [budgetMs] runs out,
 * and deletes each one recorded or parked. A failure stays, to be received again next run (DLQ after 10 receives).
 * Polled on a schedule, not an SQS trigger: Lambda's pollers would ask the empty queue ~8,700 times a day per queue.
 */
export async function drain(
  ddb: DynamoDBDocumentClient,
  sqs: SQSClient,
  cfg: { tableName: string; dlqUrl: string; queueUrl: string },
  budgetMs: number,
): Promise<{ done: number; failed: number }> {
  const until = Date.now() + budgetMs;
  const result = { done: 0, failed: 0 };
  while (Date.now() < until) {
    const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({
      QueueUrl: cfg.queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    }));
    if (!Messages.length) break;
    const event = { Records: Messages.map((m) => ({ messageId: m.MessageId, body: m.Body ?? '', attributes: m.Attributes })) } as unknown as SQSEvent;
    const failed = new Set((await retryUsage(ddb, sqs, cfg, event)).batchItemFailures.map((f) => f.itemIdentifier));
    const done = Messages.filter((m) => !failed.has(m.MessageId!));
    if (done.length) {
      const { Failed = [] } = await sqs.send(new DeleteMessageBatchCommand({
        QueueUrl: cfg.queueUrl, Entries: done.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })),
      }));
      // Not deleted: received again and recorded again, which is idempotent.
      if (Failed.length) console.warn('USAGE_RETRY_DELETE_FAILED', { failed: Failed });
    }
    result.done += done.length;
    result.failed += failed.size;
  }
  if (result.done || result.failed) console.log('USAGE_RETRY_DRAINED', result);
  return result;
}

export const handler = () => drain(ddb, sqs, { tableName: TABLE_NAME, dlqUrl: DLQ_URL, queueUrl: QUEUE_URL }, 40_000);

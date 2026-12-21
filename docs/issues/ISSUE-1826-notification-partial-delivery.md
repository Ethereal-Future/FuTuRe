# ISSUE-1826: Track per-channel delivery status and surface partial failures

**Area:** Backend · **Complexity:** Medium
**File:** `backend/src/services/notifications/service.js`

## Summary

`sendNotification` fans out to email, SMS, push, and in-app channels and records a single aggregate outcome. When one or more channels fail, the failure is swallowed: the notification is marked fully delivered and no retry or alert is raised for the failing channels.

## Current behaviour

Each channel is called in sequence (or concurrently). The aggregate result is written as `sent` regardless of how many channels failed. The caller receives no signal that anything went wrong, and there is no per-channel record to target for a retry.

## Problems

1. **Silent partial failures.** If email fails but in-app succeeds, the user may never receive the notification through the expected channel while the system believes delivery was complete.
2. **No retry surface.** Because failures are not persisted per channel, retry logic has no way to target only the channels that failed without resending to channels that already succeeded.
3. **No observability.** Operations has no way to measure per-channel delivery rates or alert on elevated failure rates for a specific channel.

## Remediation

Collect the result of each channel call individually and persist them separately from the aggregate status:

```js
const results = await Promise.allSettled([
  sendEmail(notification),
  sendSms(notification),
  sendPush(notification),
  sendInApp(notification),
]);

const channelStatuses = {
  email: results[0].status,
  sms:   results[1].status,
  push:  results[2].status,
  inApp: results[3].status,
};

const failedChannels = Object.entries(channelStatuses)
  .filter(([, status]) => status === 'rejected')
  .map(([channel]) => channel);

const aggregate = failedChannels.length === 0 ? 'sent' : 'partial';

await persistDelivery({ notificationId, channelStatuses, aggregate });

if (failedChannels.length > 0) {
  throw new PartialDeliveryError(
    `Delivery failed for channels: ${failedChannels.join(', ')}`,
    { failedChannels }
  );
}
```

- Persist `channelStatuses` as a JSON column or separate rows so that retry logic can query `WHERE status = 'rejected'` for a given notification.
- `PartialDeliveryError` should be a typed error class with a `failedChannels` property so callers can log or enqueue retries without string-parsing the message.
- Retry logic must only target failed channels to avoid duplicate delivery on channels that already succeeded.

## Acceptance criteria

- [ ] Per-channel delivery status is persisted individually and observable in the database.
- [ ] A single channel failure does not mark the aggregate record as `sent`; it is marked `partial`.
- [ ] `sendNotification` rethrows a typed `PartialDeliveryError` containing the list of failed channels when any channel fails.
- [ ] Retry logic can target only failed channels without re-delivering to successful ones.
- [ ] Tests cover: all channels succeed, one channel fails, all channels fail.

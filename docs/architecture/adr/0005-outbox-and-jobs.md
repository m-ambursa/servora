# ADR-0005: Transactional outbox and BullMQ

## Context
If we commit "order PAID" and then crash before enqueueing fulfilment, the customer has paid and nothing happens. Redis is not a durable financial store.

## Decision
- State changes write an `outbox_events` row in the same transaction. A relay (worker, polling with `FOR UPDATE SKIP LOCKED`) publishes to BullMQ with **deterministic job IDs** so duplicates collapse, then marks the row published.
- Consumers are idempotent: they re-load state from PostgreSQL and use compare-and-set transitions.
- Bounded retries with exponential backoff; exhausted jobs go to a dead-letter queue and the related entity is flagged `REQUIRES_REVIEW`.
- Sweepers periodically re-enqueue work for entities stuck beyond SLA (belt and braces).

## Consequences
At-least-once delivery with idempotent handlers ⇒ effectively-once effects. Slight latency from the relay (sub-second polling).

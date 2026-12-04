# Data retention schedule

**Status: draft for legal review.** The NDPA 2023 (s. 24(1)(d)) requires that personal data is
kept no longer than needed for its purpose. Statutory minimums come from:

- the Money Laundering (Prevention and Prohibition) Act 2022, s. 8: at least 5 years after a
  transaction or the end of a business relationship
- the CBN AML/CFT/CPF Regulations
- the Companies Income Tax Act and FIRS rules: 6 years
- the Evidence Act

Counsel must confirm every period before launch.

**Automated** rows are enforced every night by the retention sweep:

- It runs as the `ops.retention` job in `apps/api/src/modules/retention/retention.service.ts`.
- It deletes in batches of 5,000.
- Each run writes a `retention.sweep` audit entry with counts per table.

**Procedure** rows are reviewed every quarter by the data protection officer (DPO) using the
[DSR procedure](dsr-procedure.md#erasure). These records carry statutory duties, so the system
never deletes them automatically.

| Data (table) | Purpose | Retention | How |
| --- | --- | --- | --- |
| One-time codes (`otp_codes`) | Verify phone, reset password, confirm actions | 30 days from creation | Automated |
| Sessions (`sessions`: IP, user agent) | Keep users signed in, detect token theft | 90 days after expiry or revocation | Automated |
| Idempotency records (`idempotency_keys`) | Prevent duplicate charges on retries | 1 day after expiry (24 h after creation) | Automated |
| Outbox events (`outbox_events`) | Reliable background processing | 30 days after publishing | Automated |
| Notifications (`notifications`) | Order and account messages sent to users | 180 days | Automated |
| WhatsApp messages (`messages`, stored redacted) | Bot conversation, support context | 12 months | Automated |
| Provider callbacks (`webhook_events`) | Payment and delivery evidence, reconciliation, chargebacks | 13 months after processing | Automated |
| Orders, payments, refunds, ledger, commissions, provider transactions | Financial records, AML, tax, disputes | 6 years after the transaction (AML ≥ 5, tax 6) | Procedure. Ledger and status-history tables are append-only by design. |
| Customer profile, phone, email (`users`, `customer_profiles`) | Provide the account | Life of the account, then 6 years after closure where linked to financial records; otherwise erased on request | Procedure ([erasure](dsr-procedure.md#erasure)) |
| Agent and business KYC details (`agents`, `organizations`) | Contract, AML | 6 years after the relationship ends | Procedure |
| Assisted-service requests (`service_requests`), including encrypted sensitive fields such as NIN | Deliver the requested service through a licensed partner | Sensitive fields: 90 days after completion. Request record: 6 years (it carries a payment). | Procedure. The sensitive field can be cleared without deleting the request. |
| Uploaded documents (object storage, `documents`) | Deliver the service | 90 days after the request completes, unless the customer asks to keep them | Procedure. Delete the object and the row. |
| Support tickets and replies | Customer support | 3 years after closure | Procedure |
| Audit log (`audit_logs`) | Security, accountability (NDPA s. 39) | 6 years | Procedure. Append-only by design. |
| Backups | Disaster recovery | 35 days (`BACKUP_RETENTION_DAYS`) | Automated in `backup.sh` |
| Application logs | Operations, security investigations | 30 days in the log platform | Platform setting |

## Reviewing this schedule

- **Who:** the DPO reviews it once a year and whenever a new kind of data is collected. New tables
  must be added here in the same change.
- **Changing a period:** to change an automated period, edit `RETENTION_RULES` and this table
  together. `apps/api/test/retention.int.test.ts` covers the behaviour.
- **Legal hold:** a regulator's request, litigation or fraud investigation suspends deletion for the
  records concerned. Record the hold in the incident or legal ticket, and pause the sweep for those
  tables if needed by setting their `keepDays` higher in a release.

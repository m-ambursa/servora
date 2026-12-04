# Data subject requests and breaches

**Status: draft for legal review.** This procedure covers the rights in NDPA 2023 Part VI
(ss. 34–38) and breach notification (s. 40). The data protection officer (DPO) owns it.

## Receiving a request

| Step | Who | Deadline |
| --- | --- | --- |
| Log the request as a support ticket with a subject starting `Privacy:`. Record date, channel and the right invoked. | Support | Same day |
| Verify identity: the request must come from the account's verified phone or email, or be confirmed with an OTP to it. Never ask for a password or card details. Ask for ID only when the account cannot be verified any other way. | Support | 2 working days |
| Acknowledge the request and say when it will be answered. | Support | 2 working days |
| Complete it, or explain why not (for example a legal retention duty). | DPO | **30 days** from receipt, extendable once by 60 days for complex requests, with notice to the data subject (confirm with counsel) |
| Record the outcome in the ticket. The admin actions themselves are in the audit log. | DPO | On completion |

Requests are free. Repeated or manifestly unfounded requests may be refused; the reason must be
recorded.

## Access and portability

1. Export the data:

   ```bash
   psql "$DATABASE_URL_READONLY" -v user_id="'<uuid>'" -f scripts/ops/dsr-export.sql > dsr-<ticket>.json
   ```

   - Use a read-only database role.
   - The export is JSON (machine-readable, which covers portability).
   - It includes: profile, consents, orders and payments, wallet statement, refunds, assisted-service
     requests without the encrypted fields, document list, support tickets, notifications, WhatsApp
     messages (as stored, redacted), sessions (IP and user agent) and the customer's own audit
     entries.
2. Encrypted fields are listed but not decrypted. They are values the customer supplied (NIN,
   meter numbers) and are disclosed only if asked for, after review.
3. Send the file through a password-protected archive. Send the password through a different
   channel. **Never send it over WhatsApp.**

## Rectification

Customers can correct their name and notification preferences in their profile. Other changes,
such as the email, go through support. A phone number change requires verifying the new number.
Every change made by staff is audited.

## Erasure

Delete what the law lets you delete, and minimise what you must keep:

1. Suspend the account in the admin console (Customers → Suspend). This revokes all sessions and
   stops sign-in. The erasure script (below) then sets the status to `CLOSED`, which also stops
   notifications.
2. Clear what no legal duty requires keeping:
   - marketing opt-in
   - WhatsApp ID
   - notification records
   - WhatsApp messages
   - sensitive fields on completed service requests
   - uploaded documents for completed requests
3. Pseudonymise what must be kept (financial records for 6 years, per the
   [retention schedule](retention-schedule.md)). Replace the first and last name with
   `Closed account`, and the email with `closed+<user id>@invalid`. Keep the phone number only if
   it is linked to transactions inside their retention period; otherwise replace it as well.
4. Tell the data subject which records are kept, why (the legal basis) and until when.

> Tooling gap: steps 2–3 are done by engineering with a reviewed SQL script inside a transaction,
> with a second person checking the result, until an admin-console action exists. This is a known
> follow-up in the Phase 7 report.

## Objection, restriction and withdrawing consent

- **Marketing:** Servora sends no marketing today. `marketingOptIn` defaults to off. A request to
  withdraw is recorded and the flag cleared.
- **Transactional channels:** WhatsApp, SMS and email can each be switched off in the profile.
  In-app notices remain.
- **Restriction:** suspend the account. This keeps the data and stops all processing except
  storage and legal duties.

## Personal data breaches

1. **Contain** using the [runbook](../operations/runbook.md#security-incidents).
2. **Assess**, within 24 hours: what data was affected, how many people, and the likely harm.
   Record it in the incident ticket even if nothing is reportable.
3. **Notify the NDPC** within **72 hours** of becoming aware, when the breach is likely to result
   in a risk to the rights and freedoms of individuals (s. 40(2)).
4. **Notify the affected people** without undue delay when the risk is high (s. 40(3)). Say what
   happened, what data, what we are doing, and what they should do. Do this by email or SMS, never
   with sensitive details over WhatsApp.
5. **Review** within 2 weeks: the root cause, fixes, and updates to this procedure.

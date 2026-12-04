# Privacy notice: template

**Status: template for legal review.** Replace every `[bracketed]` item, have counsel check it
against the NDPA 2023 and the NDPC's guidance, and publish it at `https://[APP_HOST]/privacy`. Link
to it from sign-up, the WhatsApp welcome message and the footer.

Sign-up records the accepted version in `customer_profiles.consent_version` (`CONSENT_VERSION` in
`apps/api/src/modules/auth/auth.service.ts`; WhatsApp sign-ups record `whatsapp-v1`). Bump the
version when the content changes. Asking existing customers to accept a new version is not built
yet; it is listed as a follow-up in the Phase 7 report. Until then, tell them by email or SMS.

---

## [Brand] privacy notice

*Version [1.0], effective [date].*

### Who we are

[Legal entity name], RC [number], of [registered address] ("[Brand]", "we") is the data controller
for the personal data described here.

- **Data protection officer:** [name], [dpo@domain], [phone].
- **NDPC registration:** we are registered with the Nigeria Data Protection Commission as a data
  controller of [major/ordinary] importance, registration number [number].

### What we collect and why

| What | Examples | Why we need it | Legal basis (NDPA s. 25) |
| --- | --- | --- | --- |
| Account details | Name, phone number, email, password (stored only as a one-way hash) | To create and secure your account | Contract |
| Security information | Sign-in times, IP address, device/browser, one-time codes, two-factor settings | To protect your account and detect fraud | Legitimate interest; legal obligation |
| Purchase details | Services bought, phone numbers, meter numbers and smartcard numbers you buy for, amounts, payment references | To deliver what you paid for, receipts, refunds | Contract |
| Payment information | Payment reference and status from our payment processors. **We never see or store your card number, PIN or bank password.** | To confirm payment and refund you | Contract; legal obligation |
| Wallet records | Funding, purchases, refunds, balance | To run your wallet and meet financial record-keeping rules | Contract; legal obligation |
| Assisted-service information | Form details and documents you give us for CAC, NIN-related or legal services, including your NIN where the service needs it | To complete the service with a licensed partner | Contract; consent for sensitive data |
| WhatsApp conversations | Your WhatsApp number and the messages you send our bot (stored with sensitive parts removed) | To answer you and process requests made on WhatsApp | Contract; legitimate interest |
| Support messages | What you tell our support team | To help you | Contract; legitimate interest |
| Agent and business details | Business name and address, staff you add | To run agent and business accounts and pay commissions | Contract; legal obligation |

**We do not:**

- sell your personal data
- use it for automated decisions with legal effects on you
- send you marketing unless you opt in

### Who we share it with

We share only what each party needs to do its job, under written contracts that protect your data.

| Recipient | What they receive |
| --- | --- |
| Payment processors | [Paystack Payments Ltd], [Monnify (Moniepoint MFB)]: the amount and reference, plus your email or phone where they require it |
| Bills and airtime providers | [VTpass], [VMonie]: the number, meter or smartcard you are buying for, and the amount |
| Licensed partners for assisted services | [accredited CAC agents, NIMC-licensed front-end partners, legal practitioners]: the information that service requires |
| Messaging providers | [Meta (WhatsApp)], [Termii (SMS)], [email provider]: your number or email and the message |
| Hosting and storage | [hosting provider, region], [object storage provider, region]. See cross-border transfers below. |
| Authorities | The police, courts, NDPC, CBN, EFCC or NFIU, when the law requires it |

### Cross-border transfers

[State whether data is stored or processed outside Nigeria. Name the countries and the safeguard
used under NDPA ss. 41–43, such as an adequacy decision or standard contractual clauses. Delete
this section if everything stays in Nigeria.]

### How long we keep it

We keep personal data only as long as needed. Financial records are kept for 6 years, as Nigerian
anti-money-laundering and tax law requires. Sign-in codes are deleted after 30 days and WhatsApp
messages after 12 months. Our full schedule is at [link to the published retention schedule].

### How we protect it

Your data is protected by:

- encryption in transit (HTTPS) and at rest
- separate encryption for especially sensitive details, such as your NIN and electricity tokens
- strict staff access controls with two-factor authentication
- a second approver for sensitive actions
- an audit trail
- regular security testing

We never ask for your password, PIN or one-time code by WhatsApp, SMS or phone.

### Your rights

You can ask us to:

- give you a copy of your data, also in a machine-readable form
- correct it
- delete it (some financial records must be kept for the legal period)
- restrict or object to how we use it
- withdraw consent at any time, without affecting what we did before

Contact [privacy@domain] or our support team in the app. We will confirm it is you, and answer
within 30 days. It is free.

If you are unhappy with our answer, you can complain to the **Nigeria Data Protection Commission**
([ndpc.gov.ng](https://ndpc.gov.ng)).

### Children

Our services are not for people under 18. We do not knowingly collect their data.

### Changes

If we change this notice, we will tell you in the app and on WhatsApp before the change takes
effect. Where the law requires, we will ask for your agreement again.

-- Subject access / portability export for one user (docs/compliance/dsr-procedure.md).
--   psql "$DATABASE_URL_READONLY" -v user_id="'<uuid>'" -f scripts/ops/dsr-export.sql > export.json
-- Read-only. Secrets (password, PIN and refresh-token hashes, TOTP secrets) are never exported.
-- Encrypted fields are listed by name only, so the DPO can decide whether to disclose them.
-- Internal-only data (staff notes, other users' details, provider payloads) is left out.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
BEGIN TRANSACTION READ ONLY;

WITH u AS (SELECT * FROM users WHERE id = :user_id::uuid)
SELECT jsonb_pretty(jsonb_build_object(
  'exported_at', now(),
  'account', (SELECT to_jsonb(u) - ARRAY['password_hash', 'transaction_pin_hash', 'totp_secret_enc',
      'totp_recovery_codes', 'failed_login_count', 'locked_until', 'failed_pin_count', 'pin_locked_until']
      || jsonb_build_object('two_factor_enabled', u.totp_enabled_at IS NOT NULL) FROM u),
  'profile', (SELECT to_jsonb(p) - 'id' FROM customer_profiles p WHERE p.user_id = :user_id::uuid),
  'agent', (SELECT to_jsonb(a) - ARRAY['verification_notes', 'approved_by'] FROM agents a WHERE a.user_id = :user_id::uuid),
  'business_memberships', (SELECT coalesce(jsonb_agg(to_jsonb(m) - 'added_by'), '[]') FROM organization_members m WHERE m.user_id = :user_id::uuid),
  'orders', (SELECT coalesce(jsonb_agg(
      (to_jsonb(o) - ARRAY['idempotency_key', 'beneficiary'])
      || jsonb_build_object('beneficiary_stored_encrypted', o.beneficiary IS NOT NULL,
         'items', (SELECT coalesce(jsonb_agg(to_jsonb(i) - ARRAY['unit_cost_kobo', 'pricing_snapshot', 'pricing_id']), '[]')
                   FROM order_items i WHERE i.order_id = o.id))
      ORDER BY o.created_at), '[]') FROM orders o WHERE o.user_id = :user_id::uuid),
  'payments', (SELECT coalesce(jsonb_agg(to_jsonb(pr) - ARRAY['verification_payload', 'checkout_url'] ORDER BY pr.created_at), '[]')
      FROM payment_records pr
      WHERE pr.order_id IN (SELECT id FROM orders WHERE user_id = :user_id::uuid)
         OR pr.wallet_id IN (SELECT id FROM wallets WHERE user_id = :user_id::uuid)),
  'refunds', (SELECT coalesce(jsonb_agg(to_jsonb(r) - ARRAY['requested_by', 'approved_by'] ORDER BY r.created_at), '[]')
      FROM refunds r WHERE r.order_id IN (SELECT id FROM orders WHERE user_id = :user_id::uuid)),
  'wallets', (SELECT coalesce(jsonb_agg(to_jsonb(w) - 'ledger_account_id'), '[]') FROM wallets w WHERE w.user_id = :user_id::uuid),
  'wallet_statement', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', e.created_at, 'direction', e.direction,
        'amount_kobo', e.amount_kobo, 'balance_after_kobo', e.balance_after_kobo, 'description', t.description) ORDER BY e.created_at), '[]')
      FROM wallets w JOIN ledger_entries e ON e.account_id = w.ledger_account_id
      JOIN ledger_transactions t ON t.id = e.ledger_transaction_id WHERE w.user_id = :user_id::uuid),
  'activity', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.created_at), '[]') FROM transactions x WHERE x.user_id = :user_id::uuid),
  'service_requests', (SELECT coalesce(jsonb_agg(
      (to_jsonb(s) - ARRAY['sensitive_data_enc', 'nin_blind_index', 'assigned_manager_id'])
      || jsonb_build_object('sensitive_fields_stored_encrypted', s.sensitive_data_enc IS NOT NULL) ORDER BY s.created_at), '[]')
      FROM service_requests s WHERE s.user_id = :user_id::uuid),
  'documents', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'category', d.category, 'file_name', d.original_filename,
        'mime_type', d.mime_type, 'size_bytes', d.size_bytes, 'uploaded_at', d.uploaded_at, 'deleted_at', d.deleted_at) ORDER BY d.created_at), '[]')
      FROM documents d WHERE d.owner_user_id = :user_id::uuid),
  'support_tickets', (SELECT coalesce(jsonb_agg(
      (to_jsonb(t) - 'assignee_id') || jsonb_build_object('messages',
        (SELECT coalesce(jsonb_agg(jsonb_build_object('at', m.created_at, 'from_customer', m.author_id = :user_id::uuid, 'body', m.body) ORDER BY m.created_at), '[]')
         FROM support_ticket_messages m WHERE m.ticket_id = t.id AND NOT m.is_internal))
      ORDER BY t.created_at), '[]') FROM support_tickets t WHERE t.user_id = :user_id::uuid),
  'notifications', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', n.created_at, 'channel', n.channel, 'template', n.template,
        'recipient', n.recipient, 'status', n.status, 'sent_at', n.sent_at) ORDER BY n.created_at), '[]')
      FROM notifications n WHERE n.user_id = :user_id::uuid),
  'whatsapp_messages', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', m.created_at, 'direction', m.direction, 'type', m.type,
        'content', m.content_redacted) ORDER BY m.created_at), '[]')
      FROM conversations c JOIN messages m ON m.conversation_id = c.id WHERE c.user_id = :user_id::uuid),
  'sessions', (SELECT coalesce(jsonb_agg(jsonb_build_object('created_at', s.created_at, 'expires_at', s.expires_at,
        'revoked_at', s.revoked_at, 'ip', s.ip, 'user_agent', s.user_agent) ORDER BY s.created_at), '[]')
      FROM sessions s WHERE s.user_id = :user_id::uuid),
  'security_events', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', a.created_at, 'action', a.action, 'outcome', a.outcome,
        'ip', a.ip, 'user_agent', a.user_agent) ORDER BY a.created_at), '[]')
      FROM audit_logs a WHERE a.actor_id = :user_id::uuid)
));

COMMIT;

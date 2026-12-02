-- Integrity constraints that Prisma's schema language cannot express.
-- See docs/architecture/transactions.md §4.2 and ADR-0008.

-- ─────────────────────────── Shared helper ───────────────────────────

CREATE OR REPLACE FUNCTION servora_forbid_modification() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME;
END;
$$;

-- ─────────────────────────── Users ───────────────────────────

ALTER TABLE users
  ADD CONSTRAINT users_identifier_present CHECK (phone IS NOT NULL OR email IS NOT NULL),
  ADD CONSTRAINT users_email_lowercase CHECK (email IS NULL OR email = lower(email)),
  ADD CONSTRAINT users_phone_e164 CHECK (phone IS NULL OR phone ~ '^\+234[789][01][0-9]{8}$');

-- ─────────────────────────── Catalogue & pricing ───────────────────────────

ALTER TABLE service_products
  ADD CONSTRAINT service_products_amounts_non_negative CHECK (
    coalesce(face_value_kobo, 0) >= 0 AND coalesce(min_amount_kobo, 0) >= 0
    AND coalesce(max_amount_kobo, 0) >= 0),
  ADD CONSTRAINT service_products_min_le_max CHECK (
    min_amount_kobo IS NULL OR max_amount_kobo IS NULL OR min_amount_kobo <= max_amount_kobo);

ALTER TABLE service_pricing
  ADD CONSTRAINT service_pricing_fee_non_negative CHECK (fee_kobo >= 0),
  ADD CONSTRAINT service_pricing_bps_range CHECK (bps IS NULL OR bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT service_pricing_mode_fields CHECK (
    (mode = 'FIXED' AND price_kobo IS NOT NULL AND price_kobo >= 0)
    OR (mode IN ('DISCOUNT_BPS', 'MARKUP_BPS') AND bps IS NOT NULL)),
  ADD CONSTRAINT service_pricing_effective_range CHECK (effective_to IS NULL OR effective_to > effective_from);

ALTER TABLE product_provider_routes
  ADD CONSTRAINT product_provider_routes_cost CHECK (
    (cost_kobo IS NOT NULL AND cost_kobo >= 0) OR (cost_bps IS NOT NULL AND cost_bps BETWEEN 0 AND 10000));

ALTER TABLE commission_rules
  ADD CONSTRAINT commission_rules_bps_range CHECK (bps IS NULL OR bps BETWEEN 0 AND 10000),
  ADD CONSTRAINT commission_rules_amounts CHECK (
    coalesce(flat_kobo, 0) >= 0 AND coalesce(cap_kobo, 0) >= 0),
  ADD CONSTRAINT commission_rules_has_value CHECK (bps IS NOT NULL OR flat_kobo IS NOT NULL),
  ADD CONSTRAINT commission_rules_effective_range CHECK (effective_to IS NULL OR effective_to > effective_from);

-- ─────────────────────────── Orders & payments ───────────────────────────

ALTER TABLE orders
  ADD CONSTRAINT orders_currency_ngn CHECK (currency = 'NGN'),
  ADD CONSTRAINT orders_amounts_non_negative CHECK (
    subtotal_kobo >= 0 AND fee_kobo >= 0 AND discount_kobo >= 0 AND total_kobo >= 0),
  ADD CONSTRAINT orders_total_consistent CHECK (total_kobo = subtotal_kobo + fee_kobo - discount_kobo);

ALTER TABLE order_items
  ADD CONSTRAINT order_items_quantity_positive CHECK (quantity > 0),
  ADD CONSTRAINT order_items_amounts_non_negative CHECK (
    unit_price_kobo >= 0 AND face_value_kobo >= 0 AND coalesce(unit_cost_kobo, 0) >= 0);

ALTER TABLE transactions
  ADD CONSTRAINT transactions_amount_positive CHECK (amount_kobo > 0);

ALTER TABLE payment_records
  ADD CONSTRAINT payment_records_currency_ngn CHECK (currency = 'NGN'),
  ADD CONSTRAINT payment_records_expected_positive CHECK (expected_kobo > 0),
  ADD CONSTRAINT payment_records_amounts_non_negative CHECK (
    coalesce(paid_kobo, 0) >= 0 AND coalesce(fee_kobo, 0) >= 0),
  ADD CONSTRAINT payment_records_target CHECK (
    (purpose = 'ORDER' AND order_id IS NOT NULL)
    OR (purpose = 'WALLET_FUNDING' AND wallet_id IS NOT NULL));

-- Duplicate payment protection: at most one open gateway payment per order.
CREATE UNIQUE INDEX payment_records_one_open_per_order
  ON payment_records (order_id)
  WHERE order_id IS NOT NULL AND status IN ('INITIALIZED', 'PENDING');

-- At most one successful payment per order.
CREATE UNIQUE INDEX payment_records_one_success_per_order
  ON payment_records (order_id)
  WHERE order_id IS NOT NULL AND status = 'SUCCESS';

CREATE INDEX payment_records_open_sweep
  ON payment_records (created_at) WHERE status IN ('INITIALIZED', 'PENDING');

CREATE INDEX provider_transactions_unresolved
  ON provider_transactions (updated_at) WHERE status IN ('PENDING', 'UNKNOWN');

ALTER TABLE refunds
  ADD CONSTRAINT refunds_amount_positive CHECK (amount_kobo > 0),
  ADD CONSTRAINT refunds_approver_differs CHECK (
    approved_by IS NULL OR requested_by IS NULL OR approved_by <> requested_by);

ALTER TABLE agent_commissions
  ADD CONSTRAINT agent_commissions_amounts_non_negative CHECK (base_kobo >= 0 AND amount_kobo >= 0);

-- ─────────────────────────── Ledger ───────────────────────────

ALTER TABLE ledger_accounts
  ADD CONSTRAINT ledger_accounts_currency_ngn CHECK (currency = 'NGN'),
  ADD CONSTRAINT ledger_accounts_non_negative CHECK (allow_negative OR balance_kobo >= 0);

ALTER TABLE ledger_entries
  ADD CONSTRAINT ledger_entries_amount_positive CHECK (amount_kobo > 0);

ALTER TABLE ledger_transactions
  ADD CONSTRAINT ledger_transactions_not_self_reversal CHECK (reverses_transaction_id IS NULL OR reverses_transaction_id <> id);

-- Balances are maintained ONLY by this trigger, in the same transaction as the entry.
-- An entry in the account's normal direction increases the balance; the opposite direction decreases it.
CREATE OR REPLACE FUNCTION servora_ledger_apply_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_normal_side "EntryDirection";
  v_new_balance BIGINT;
BEGIN
  SELECT normal_side INTO v_normal_side FROM ledger_accounts WHERE id = NEW.account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger account % not found', NEW.account_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  UPDATE ledger_accounts
     SET balance_kobo = balance_kobo + CASE WHEN NEW.direction = v_normal_side THEN NEW.amount_kobo ELSE -NEW.amount_kobo END,
         version = version + 1,
         updated_at = now()
   WHERE id = NEW.account_id
  RETURNING balance_kobo INTO v_new_balance;

  NEW.balance_after_kobo := v_new_balance;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_entries_apply_balance
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION servora_ledger_apply_entry();

-- Direct balance edits (outside the entry trigger) are rejected.
CREATE OR REPLACE FUNCTION servora_ledger_guard_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.balance_kobo IS DISTINCT FROM OLD.balance_kobo AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'ledger_accounts.balance_kobo can only change through ledger entries';
  END IF;
  IF NEW.normal_side IS DISTINCT FROM OLD.normal_side OR NEW.type IS DISTINCT FROM OLD.type THEN
    IF EXISTS (SELECT 1 FROM ledger_entries WHERE account_id = OLD.id) THEN
      RAISE EXCEPTION 'cannot change type or normal side of a ledger account that has entries';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_accounts_guard_balance
  BEFORE UPDATE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION servora_ledger_guard_balance();

CREATE OR REPLACE FUNCTION servora_ledger_guard_initial_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.balance_kobo <> 0 THEN
    RAISE EXCEPTION 'ledger accounts must be created with a zero balance' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_accounts_zero_initial_balance
  BEFORE INSERT ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION servora_ledger_guard_initial_balance();

-- Every ledger transaction must have >= 2 entries and balance (Σ debits = Σ credits), checked at COMMIT.
CREATE OR REPLACE FUNCTION servora_ledger_check_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_txn_id UUID;
  v_debits NUMERIC;
  v_credits NUMERIC;
  v_count INT;
BEGIN
  -- Separate branches: PL/pgSQL would otherwise resolve both field references against NEW.
  IF TG_TABLE_NAME = 'ledger_transactions' THEN
    v_txn_id := NEW.id;
  ELSE
    v_txn_id := NEW.ledger_transaction_id;
  END IF;

  SELECT coalesce(sum(amount_kobo) FILTER (WHERE direction = 'DEBIT'), 0),
         coalesce(sum(amount_kobo) FILTER (WHERE direction = 'CREDIT'), 0),
         count(*)
    INTO v_debits, v_credits, v_count
    FROM ledger_entries
   WHERE ledger_transaction_id = v_txn_id;

  IF v_count < 2 THEN
    RAISE EXCEPTION 'ledger transaction % must have at least two entries (has %)', v_txn_id, v_count;
  END IF;
  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced: debits % <> credits %', v_txn_id, v_debits, v_credits;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION servora_ledger_check_balanced();

CREATE CONSTRAINT TRIGGER ledger_transactions_have_entries
  AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION servora_ledger_check_balanced();

-- Entries must use the same currency as their account (single currency today, guarded for the future).
-- (Both are constrained to NGN above.)

-- ─────────────────────────── Append-only tables ───────────────────────────

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION servora_forbid_modification();
CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION servora_forbid_modification();

CREATE TRIGGER ledger_transactions_append_only
  BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION servora_forbid_modification();
CREATE TRIGGER ledger_transactions_no_truncate
  BEFORE TRUNCATE ON ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION servora_forbid_modification();

CREATE TRIGGER audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION servora_forbid_modification();
CREATE TRIGGER audit_logs_no_truncate
  BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION servora_forbid_modification();

CREATE TRIGGER order_status_history_append_only
  BEFORE UPDATE OR DELETE ON order_status_history
  FOR EACH ROW EXECUTE FUNCTION servora_forbid_modification();

CREATE TRIGGER service_request_events_append_only
  BEFORE UPDATE OR DELETE ON service_request_events
  FOR EACH ROW EXECUTE FUNCTION servora_forbid_modification();

-- ─────────────────────────── Platform ───────────────────────────

ALTER TABLE approval_requests
  ADD CONSTRAINT approval_requests_four_eyes CHECK (approved_by IS NULL OR approved_by <> requested_by);

CREATE INDEX outbox_events_unpublished
  ON outbox_events (available_at) WHERE published_at IS NULL;

CREATE INDEX webhook_events_unprocessed
  ON webhook_events (received_at) WHERE processed_at IS NULL;

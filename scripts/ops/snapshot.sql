-- Fingerprint of a Servora database: exact row counts for every table plus ledger invariants.
-- Used by backup.sh (manifest), restore.sh and restore-drill.sh (verification). Output: key|value.
\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
\pset fieldsep '|'

SELECT 'rows.' || table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;

SELECT 'ledger.debits_kobo',  coalesce(sum(amount_kobo) FILTER (WHERE direction = 'DEBIT'), 0)::text  FROM ledger_entries;
SELECT 'ledger.credits_kobo', coalesce(sum(amount_kobo) FILTER (WHERE direction = 'CREDIT'), 0)::text FROM ledger_entries;

-- Must be 0: every transaction balances.
SELECT 'check.unbalanced_transactions', count(*)::text FROM (
  SELECT ledger_transaction_id FROM ledger_entries
  GROUP BY ledger_transaction_id
  HAVING sum(CASE WHEN direction = 'DEBIT' THEN amount_kobo ELSE -amount_kobo END) <> 0
) t;

-- Must be 0: each stored account balance equals the sum of its entries.
SELECT 'check.balance_mismatches', count(*)::text FROM ledger_accounts a
LEFT JOIN LATERAL (
  SELECT coalesce(sum(CASE WHEN e.direction = a.normal_side THEN e.amount_kobo ELSE -e.amount_kobo END), 0) AS b
  FROM ledger_entries e WHERE e.account_id = a.id
) s ON true
WHERE a.balance_kobo <> s.b;

SELECT 'migrations.applied', count(*)::text FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
SELECT 'migrations.latest', coalesce(max(migration_name), '') FROM _prisma_migrations WHERE finished_at IS NOT NULL;

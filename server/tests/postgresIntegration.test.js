import test from 'node:test';
import assert from 'node:assert/strict';

const HAS_REAL_PG = Boolean(String(process.env.DB_URL || '').trim()) && String(process.env.DB_ENABLED || '').toLowerCase() === 'true';

test('PostgreSQL integration: schema init, runtime_modes, snapshot roundtrip, backfill and verify', { skip: !HAS_REAL_PG }, async () => {
    const { initDb, closeDb, dbQuery: query, isDbReady } = await import('../db/client.js');
    const { ensureDbSchema } = await import('../db/schema.js');
    const { writeSnapshot, readSnapshot, flushSnapshotQueue } = await import('../db/snapshots.js');
    const { backfillStoresToDatabase, verifyStoresAgainstDatabase } = await import('../store/storeRegistry.js');
    const { getStoreModes, setStoreModes } = await import('../store/storeMode.js');

    const init = await initDb();
    assert.equal(init.ready, true, `Expected PostgreSQL ready, got error: ${init.error}`);
    assert.equal(isDbReady(), true);

    const schemaRes = await ensureDbSchema();
    assert.equal(schemaRes.ready, true);

    // Verify runtime_modes has initialized column and persists modes
    const schema = schemaRes.schema;
    const modeRows = await query(`SELECT id, read_mode, write_mode, initialized FROM "${schema}".runtime_modes WHERE id = 1`);
    assert.equal(modeRows.rows.length, 1);
    assert.equal(typeof modeRows.rows[0].initialized, 'boolean');

    // Snapshot write & read roundtrip
    const testPayload = { marker: `pg-int-${Date.now()}`, items: [1, 2, 3] };
    const written = await writeSnapshot('pg_integration_smoke', testPayload);
    assert.equal(written.written, true);
    const loaded = await readSnapshot('pg_integration_smoke');
    assert.deepEqual(loaded, testPayload);

    // Backfill all registered stores into PostgreSQL and verify 100% consistency
    const backfill = await backfillStoresToDatabase({ dryRun: false, redact: false });
    assert.equal(backfill.failed, 0);
    assert.ok(backfill.success >= 14);

    const verify = await verifyStoresAgainstDatabase({ redact: false });
    assert.equal(verify.failed, 0);
    assert.equal(verify.ok, verify.total);

    // Clean up smoke snapshot & verify mode getter
    await query(`DELETE FROM "${schema}".store_snapshots WHERE store_key = $1`, ['pg_integration_smoke']);
    setStoreModes(getStoreModes());
    await flushSnapshotQueue();
    await closeDb();
});

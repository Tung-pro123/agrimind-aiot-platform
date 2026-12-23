/**
 * PR01 Verification (T01 DB roles, T02 RLS + connection pool reuse max=1 + duplicate display code,
 * T14 binding history & crop profile versioning) against isolated postgres-v2 (127.0.0.1:15432).
 */
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Pool } = require("../../services/web-backend/node_modules/pg");

const assert = (cond, msg) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
};

const PG_CFG = {
  host: process.env.PG_HOST || "127.0.0.1",
  port: Number(process.env.PG_PORT || 15432),
  database: process.env.PG_DATABASE || "agrimind_v2",
};

async function run() {
  const workerPool = new Pool({ ...PG_CFG, user: "agrimind_worker", password: "agrimind_v2_worker_dev", max: 2 });
  // Force pool max=1 to prove the exact same TCP/PG session NEVER leaks tenant context across A -> B -> none -> A
  const appPool = new Pool({ ...PG_CFG, user: "agrimind_app", password: "agrimind_v2_app_dev", max: 1 });

  async function withTenant(tenantId, fn) {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      if (tenantId) await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      await client.query("RESET app.tenant_id").catch(() => {});
      client.release();
    }
  }

  try {
    // 1. Verify agrimind_app cannot bypass RLS and has no access to rejected_events
    const roleInfo = await workerPool.query(
      "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('agrimind_app','agrimind_worker') ORDER BY rolname",
    );
    const appRole = roleInfo.rows.find(r => r.rolname === "agrimind_app");
    assert(appRole && !appRole.rolsuper && !appRole.rolbypassrls, "agrimind_app must be NOSUPERUSER NOBYPASSRLS");

    let deniedRejected = false;
    try {
      await appPool.query("SELECT * FROM rejected_events");
    } catch (e) {
      deniedRejected = e.code === "42501";
    }
    assert(deniedRejected, "agrimind_app must NOT read rejected_events quarantine table");
    console.log("1. T01 DB Role hardening PASS (NOBYPASSRLS + quarantine denied)");

    // 2. Provision tenants A & B via worker
    await workerPool.query("DELETE FROM tenants WHERE tenant_id IN ('t-pr01-A', 't-pr01-B')");
    await workerPool.query(
      "INSERT INTO tenants (tenant_id, owner_user_id, name) VALUES ('t-pr01-A', 9001, 'Nông dân A'), ('t-pr01-B', 9002, 'Nông dân B')",
    );

    // 3. Create identical Farm/Zone/Device display_code ("Độ ẩm 01") for A and B
    const setupA = await withTenant("t-pr01-A", async c => {
      const f = (await c.query("INSERT INTO farms (tenant_id, name) VALUES ('t-pr01-A', 'Vườn nhà') RETURNING farm_id")).rows[0];
      const z1 = (await c.query("INSERT INTO zones (tenant_id, farm_id, name) VALUES ('t-pr01-A', $1, 'Khu A') RETURNING zone_id", [f.farm_id])).rows[0];
      const z2 = (await c.query("INSERT INTO zones (tenant_id, farm_id, name) VALUES ('t-pr01-A', $1, 'Khu A2') RETURNING zone_id", [f.farm_id])).rows[0];
      const d = (await c.query(
        "INSERT INTO devices (tenant_id, farm_id, zone_id, display_code, name) VALUES ('t-pr01-A', $1, $2, 'Độ ẩm 01', 'Độ ẩm 01') RETURNING device_id",
        [f.farm_id, z1.zone_id],
      )).rows[0];
      await c.query(
        "INSERT INTO device_bindings (tenant_id, device_id, farm_id, zone_id, version, effective_from) VALUES ('t-pr01-A', $1, $2, $3, 1, '2026-12-23T07:00:00Z')",
        [d.device_id, f.farm_id, z1.zone_id],
      );
      await c.query(
        "INSERT INTO crop_profiles (tenant_id, farm_id, zone_id, crop_name, stage, soil_min, soil_max, air_temp_min, air_temp_max, air_hum_min, air_hum_max, version, effective_from) VALUES ('t-pr01-A', $1, $2, 'Cà chua', 'Ra hoa', 45, 65, 20, 32, 55, 80, 1, '2026-12-23T07:00:00Z')",
        [f.farm_id, z1.zone_id],
      );
      return { farmId: f.farm_id, zone1: z1.zone_id, zone2: z2.zone_id, deviceId: d.device_id };
    });

    const setupB = await withTenant("t-pr01-B", async c => {
      const f = (await c.query("INSERT INTO farms (tenant_id, name) VALUES ('t-pr01-B', 'Vườn nhà') RETURNING farm_id")).rows[0];
      const z1 = (await c.query("INSERT INTO zones (tenant_id, farm_id, name) VALUES ('t-pr01-B', $1, 'Khu A') RETURNING zone_id", [f.farm_id])).rows[0];
      const d = (await c.query(
        "INSERT INTO devices (tenant_id, farm_id, zone_id, display_code, name) VALUES ('t-pr01-B', $1, $2, 'Độ ẩm 01', 'Độ ẩm 01') RETURNING device_id",
        [f.farm_id, z1.zone_id],
      )).rows[0];
      return { farmId: f.farm_id, zone1: z1.zone_id, deviceId: d.device_id };
    });

    assert(setupA.deviceId !== setupB.deviceId, "Both devices named 'Độ ẩm 01' must have distinct immutable UUIDs");
    console.log("2. T02 Identical display_code ('Độ ẩm 01') created independently with distinct UUIDs");

    // 4. T02 Connection pool reuse sequence: A -> B -> no-context -> A on max=1 pool
    const pidAndRowsA1 = await withTenant("t-pr01-A", async c => ({
      pid: (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
      devs: (await c.query("SELECT device_id, tenant_id FROM devices")).rows,
    }));
    const pidAndRowsB = await withTenant("t-pr01-B", async c => ({
      pid: (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
      devs: (await c.query("SELECT device_id, tenant_id FROM devices")).rows,
    }));
    const pidAndRowsNone = await withTenant(null, async c => ({
      pid: (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
      devs: (await c.query("SELECT device_id, tenant_id FROM devices")).rows,
    }));
    const pidAndRowsA2 = await withTenant("t-pr01-A", async c => ({
      pid: (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
      devs: (await c.query("SELECT device_id, tenant_id FROM devices")).rows,
    }));

    assert(pidAndRowsA1.pid === pidAndRowsB.pid && pidAndRowsB.pid === pidAndRowsNone.pid && pidAndRowsNone.pid === pidAndRowsA2.pid,
      "Expected all 4 transactions to reuse the exact same PG backend connection");
    assert(pidAndRowsA1.devs.length === 1 && pidAndRowsA1.devs[0].device_id === setupA.deviceId, "A1 saw wrong devices");
    assert(pidAndRowsB.devs.length === 1 && pidAndRowsB.devs[0].device_id === setupB.deviceId, "B saw wrong devices");
    assert(pidAndRowsNone.devs.length === 0, "Missing tenant context MUST return 0 rows (default-deny)");
    assert(pidAndRowsA2.devs.length === 1 && pidAndRowsA2.devs[0].device_id === setupA.deviceId, "A2 saw wrong devices");
    console.log("3. T02 Pool-reuse RLS sequence (A -> B -> none -> A on same PG PID) PASS");

    // 5. Cross-tenant FK rejection (B trying to link a zone to A's farm via worker)
    let crossFkRejected = false;
    try {
      await workerPool.query(
        "INSERT INTO zones (tenant_id, farm_id, name) VALUES ('t-pr01-B', $1, 'CrossAttack')",
        [setupA.farmId],
      );
    } catch (e) {
      crossFkRejected = e.code === "23503";
    }
    assert(crossFkRejected, "Composite FK (tenant_id, farm_id) must reject cross-tenant zone");

    // 6. Cross-tenant RLS WITH CHECK rejection (A trying to insert a row claiming tenant_id = B)
    let crossRlsInsertBlocked = false;
    try {
      await withTenant("t-pr01-A", async c => {
        await c.query("INSERT INTO farms (tenant_id, name) VALUES ('t-pr01-B', 'Spoofed')");
      });
    } catch (e) {
      crossRlsInsertBlocked = e.code === "42501";
    }
    assert(crossRlsInsertBlocked, "RLS WITH CHECK must reject tenant_id spoofing");
    console.log("4. T02 Cross-tenant composite FK + RLS WITH CHECK enforcement PASS");

    // 7. T14 Data Layer: Non-overlapping device binding history when moving zone
    await withTenant("t-pr01-A", async c => {
      await c.query("UPDATE device_bindings SET effective_to = '2026-12-23T08:30:00Z' WHERE device_id = $1 AND effective_to IS NULL", [setupA.deviceId]);
      await c.query(
        "INSERT INTO device_bindings (tenant_id, device_id, farm_id, zone_id, version, effective_from) VALUES ('t-pr01-A', $1, $2, $3, 2, '2026-12-23T08:30:00Z')",
        [setupA.deviceId, setupA.farmId, setupA.zone2],
      );
      const histAt0800 = (await c.query(
        "SELECT zone_id, version FROM device_bindings WHERE device_id = $1 AND effective_from <= '2026-12-23T08:00:00Z' AND (effective_to IS NULL OR effective_to > '2026-12-23T08:00:00Z')",
        [setupA.deviceId],
      )).rows[0];
      const histAt0900 = (await c.query(
        "SELECT zone_id, version FROM device_bindings WHERE device_id = $1 AND effective_from <= '2026-12-23T09:00:00Z' AND (effective_to IS NULL OR effective_to > '2026-12-23T09:00:00Z')",
        [setupA.deviceId],
      )).rows[0];
      assert(histAt0800.zone_id === setupA.zone1 && histAt0800.version === 1, "Historical sample 08:00 must resolve to zone1 v1");
      assert(histAt0900.zone_id === setupA.zone2 && histAt0900.version === 2, "New sample 09:00 must resolve to zone2 v2");
    });
    console.log("5. T14 Historical binding resolution across zone move PASS");

    // Cleanup test tenants
    await workerPool.query("DELETE FROM tenants WHERE tenant_id IN ('t-pr01-A', 't-pr01-B')");
    console.log("PR01 ALL DB/RLS/ISOLATION ASSERTIONS PASSED!");
  } finally {
    await Promise.allSettled([appPool.end(), workerPool.end()]);
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});

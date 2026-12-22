from contextlib import closing, contextmanager
import os
import sqlite3
from uuid import uuid4
import json
import logging
import time
from pathlib import Path
from typing import List, Dict, Any, Optional

logger = logging.getLogger("db_manager")
DB_PATH = Path(__file__).parent / "data" / "smurf_database.sqlite"

class DatabaseManager:
    """
    SQLite Enterprise Database Manager for Track B: Smart Agriculture.
    Persists:
      - telemetry_raw (Tagged by device_id & topic_name for topic-based queries)
      - telemetry_aggregated (Windowed metrics & anomalies)
      - irrigation_plans (Created by Irrigation Planning Agent)
      - inspection_tasks (Field maintenance tickets created by Farm Action Agent)
      - agent_logs (Multi-Agent Reasoning Trace & Verification evidence)
      - ai_forecasts (Synoptic risk assessment & operational decisions)
    """
    def __init__(self, db_path=None):
        self.db_path = Path(db_path or os.getenv("DB_FILE") or DB_PATH)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._active_connection = None
        self._init_tables()

    @contextmanager
    def _get_conn(self):
        if self._active_connection is not None:
            yield self._active_connection
            return
        with closing(sqlite3.connect(self.db_path, timeout=10)) as conn, conn:
            conn.row_factory = sqlite3.Row
            yield conn

    def persist_message(self, topic, partition, offset, save):
        with self._get_conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            inserted = conn.execute(
                "INSERT OR IGNORE INTO saved_kafka_offsets VALUES (?, ?, ?)",
                (topic, partition, offset),
            ).rowcount
            if not inserted:
                return False
            self._active_connection = conn
            try:
                save()
            finally:
                self._active_connection = None
            return True

    def _init_tables(self):
        with self._get_conn() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS saved_kafka_offsets (
                    topic TEXT NOT NULL, partition_id INTEGER NOT NULL, offset_id INTEGER NOT NULL,
                    PRIMARY KEY (topic, partition_id, offset_id)
                ) WITHOUT ROWID
            """)
            # 1. Telemetry Raw Data Table (Tagged by Device ID & Topic Name)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS telemetry_raw (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL,
                    topic_name TEXT NOT NULL DEFAULT 'topic_raw',
                    payload TEXT NOT NULL,
                    created_at REAL NOT NULL
                )
            """)
            # Auto-migrate if topic_name is missing
            try:
                conn.execute("ALTER TABLE telemetry_raw ADD COLUMN topic_name TEXT DEFAULT 'topic_raw'")
            except sqlite3.OperationalError:
                pass

            conn.execute("CREATE INDEX IF NOT EXISTS idx_raw_device ON telemetry_raw(device_id)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_raw_topic ON telemetry_raw(topic_name)")

            # 2. Telemetry Aggregated Windows Table
            conn.execute("""
                CREATE TABLE IF NOT EXISTS telemetry_aggregated (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    device_id TEXT NOT NULL,
                    topic_name TEXT NOT NULL DEFAULT 'topic_p',
                    window_type TEXT NOT NULL,
                    metrics TEXT NOT NULL,
                    anomalies TEXT,
                    created_at REAL NOT NULL
                )
            """)
            # Auto-migrate if topic_name is missing
            try:
                conn.execute("ALTER TABLE telemetry_aggregated ADD COLUMN topic_name TEXT DEFAULT 'topic_p'")
            except sqlite3.OperationalError:
                pass

            conn.execute("CREATE INDEX IF NOT EXISTS idx_agg_device ON telemetry_aggregated(device_id)")

            # 3. Irrigation Plans Table (Created by Irrigation Planning Agent)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS irrigation_plans (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    plan_id TEXT UNIQUE NOT NULL,
                    area_id TEXT NOT NULL,
                    target_moisture REAL NOT NULL,
                    water_amount_liters REAL NOT NULL,
                    priority TEXT NOT NULL,
                    suggested_time TEXT,
                    status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
                    reasoning_summary TEXT,
                    created_at REAL NOT NULL
                )
            """)

            # 4. Inspection Tasks Table (Created by Farm Action Agent for Offline/Faulty Devices)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS inspection_tasks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    task_id TEXT UNIQUE NOT NULL,
                    device_id TEXT NOT NULL,
                    issue_type TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    description TEXT NOT NULL,
                    assigned_to TEXT DEFAULT 'Field Engineer',
                    status TEXT NOT NULL DEFAULT 'OPEN',
                    verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
                    created_at REAL NOT NULL
                )
            """)

            # 5. Multi-Agent Logs & Reasoning Trace Table
            conn.execute("""
                CREATE TABLE IF NOT EXISTS agent_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    agent_name TEXT NOT NULL,
                    action_type TEXT NOT NULL,
                    input_prompt TEXT,
                    output_response TEXT,
                    evidence_data TEXT,
                    created_at REAL NOT NULL
                )
            """)
            conn.execute("CREATE INDEX IF NOT EXISTS idx_agent_session ON agent_logs(session_id)")

            # 6. AI Decision & Synoptic Risk Table
            conn.execute("""
                CREATE TABLE IF NOT EXISTS ai_forecasts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    station_id TEXT NOT NULL,
                    weather_condition TEXT,
                    risk_score REAL,
                    risk_level TEXT,
                    synoptic_analysis TEXT,
                    decisions TEXT,
                    created_at REAL NOT NULL
                )
            """)

            for table, fields in {
                "telemetry_aggregated": {"payload": "TEXT"},
                "ai_forecasts": {"payload": "TEXT"},
                "irrigation_plans": {"session_id": "TEXT", "payload": "TEXT"},
                "inspection_tasks": {"session_id": "TEXT", "payload": "TEXT"},
            }.items():
                columns = {column["name"] for column in conn.execute(f"PRAGMA table_info({table})")}
                for field, field_type in fields.items():
                    if field not in columns:
                        conn.execute(f"ALTER TABLE {table} ADD COLUMN {field} {field_type}")

            logger.info(f"✓ SQLite Database initialized with Track B Schema at {self.db_path}")

    # =========================================================================
    # WRITE OPERATIONS
    # =========================================================================

    def save_raw(self, device_id: str, payload: dict, topic_name: str = "topic_raw"):
        with self._get_conn() as conn:
            conn.execute(
                "INSERT INTO telemetry_raw (device_id, topic_name, payload, created_at) VALUES (?, ?, ?, ?)",
                (device_id, topic_name, json.dumps(payload), time.time()),
            )

    def save_aggregated(self, device_id: str, agg: dict, topic_name: str = "topic_p"):
        with self._get_conn() as conn:
            conn.execute(
                """INSERT INTO telemetry_aggregated
                   (device_id, topic_name, window_type, metrics, anomalies, created_at, payload)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (device_id, topic_name, agg.get("window_type") or "UNKNOWN",
                 json.dumps(agg.get("metrics", {})), json.dumps(agg.get("anomalies", [])),
                 time.time(), json.dumps(agg)),
            )

    def save_irrigation_plan(self, plan: dict) -> str:
        plan_id = plan.get("plan_id") or plan.get("schedule_id") or f"PLAN-{uuid4()}"
        with self._get_conn() as conn:
            conn.execute(
                """INSERT INTO irrigation_plans
                   (plan_id, area_id, target_moisture, water_amount_liters, priority, suggested_time,
                    status, reasoning_summary, created_at, session_id, payload)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(plan_id) DO UPDATE SET
                    area_id = excluded.area_id, target_moisture = excluded.target_moisture,
                    water_amount_liters = excluded.water_amount_liters, priority = excluded.priority,
                    suggested_time = excluded.suggested_time, reasoning_summary = excluded.reasoning_summary,
                    session_id = excluded.session_id, payload = excluded.payload,
                    status = CASE WHEN irrigation_plans.status IN ('APPROVED', 'REJECTED', 'EXECUTED', 'CANCELLED')
                        AND excluded.status IN ('PENDING_APPROVAL', 'SCHEDULED')
                        THEN irrigation_plans.status ELSE excluded.status END""",
                (plan_id, plan.get("area_id") or plan.get("zone") or "Khu A",
                 plan.get("target_moisture", 0), plan.get("water_amount_liters", plan.get("target_volume_liters", 0)),
                 plan.get("priority") or "MEDIUM", plan.get("suggested_time") or plan.get("start_time_iso"),
                 str(plan.get("status") or "PENDING_APPROVAL").upper(),
                 plan.get("reasoning_summary") or plan.get("reason_vi") or "", time.time(),
                 plan.get("session_id"), json.dumps(plan)),
            )
        return plan_id

    def update_irrigation_plan_status(self, plan_id: str, status: str):
        with self._get_conn() as conn:
            conn.execute(
                "UPDATE irrigation_plans SET status = ? WHERE plan_id = ? AND UPPER(status) = 'PENDING_APPROVAL'",
                (status, plan_id),
            )

    def save_inspection_task(self, task: dict) -> str:
        task_id = task.get("task_id") or task.get("ticket_id") or f"TASK-{uuid4()}"
        with self._get_conn() as conn:
            conn.execute(
                """INSERT INTO inspection_tasks
                   (task_id, device_id, issue_type, severity, description, assigned_to, status,
                    verification_status, created_at, session_id, payload)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(task_id) DO UPDATE SET
                    device_id = excluded.device_id, issue_type = excluded.issue_type, severity = excluded.severity,
                    description = excluded.description, assigned_to = excluded.assigned_to,
                    session_id = excluded.session_id, payload = excluded.payload,
                    status = CASE WHEN inspection_tasks.verification_status = 'VERIFIED'
                        AND inspection_tasks.status = 'CLOSED' THEN inspection_tasks.status ELSE excluded.status END,
                    verification_status = CASE WHEN inspection_tasks.verification_status = 'VERIFIED'
                        THEN inspection_tasks.verification_status ELSE excluded.verification_status END""",
                (task_id, task.get("device_id") or "DEV_UNKNOWN", task.get("issue_type") or "MAINTENANCE",
                 task.get("severity") or task.get("priority") or "WARNING",
                 task.get("description") or task.get("description_vi") or "Routine inspection",
                 task.get("assigned_to") or task.get("assignee_name") or "Field Engineer",
                 str(task.get("status") or "OPEN").upper(), task.get("verification_status") or "UNVERIFIED",
                 time.time(), task.get("session_id"), json.dumps(task)),
            )
        return task_id

    def verify_inspection_task(self, task_id: str):
        with self._get_conn() as conn:
            conn.execute(
                "UPDATE inspection_tasks SET status = 'CLOSED', verification_status = 'VERIFIED' "
                "WHERE task_id = ? AND status != 'CANCELLED'",
                (task_id,),
            )

    def save_agent_log(self, session_id: str, agent_name: str, action_type: str,
                       output_response: str, input_prompt: str = "", evidence_data: dict = None):
        with self._get_conn() as conn:
            conn.execute(
                """INSERT INTO agent_logs
                   (session_id, agent_name, action_type, input_prompt, output_response, evidence_data, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (session_id, agent_name, action_type, input_prompt, output_response,
                 json.dumps(evidence_data or {}), time.time()),
            )

    def save_forecast(self, station_id: str, forecast: dict):
        with self._get_conn() as conn:
            conn.execute(
                """INSERT INTO ai_forecasts
                   (station_id, weather_condition, risk_score, risk_level, synoptic_analysis, decisions, created_at, payload)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (station_id, forecast.get("weather_condition"), forecast.get("risk_score", 0),
                 forecast.get("risk_level") or "LOW", forecast.get("synoptic_analysis", ""),
                 json.dumps(forecast.get("smart_operational_decisions", [])), time.time(), json.dumps(forecast)),
            )

    # =========================================================================
    # READ / QUERY OPERATIONS
    # =========================================================================

    def get_latest_telemetry(self, device_id: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
        with self._get_conn() as conn:
            if device_id:
                cur = conn.execute(
                    "SELECT * FROM telemetry_raw WHERE device_id = ? ORDER BY id DESC LIMIT ?",
                    (device_id, limit)
                )
            else:
                cur = conn.execute(
                    "SELECT * FROM telemetry_raw ORDER BY id DESC LIMIT ?",
                    (limit,)
                )
            rows = cur.fetchall()
            results = []
            for r in rows:
                item = dict(r)
                item["payload"] = json.loads(item["payload"])
                results.append(item)
            return results

    def get_latest_device_states(self) -> Dict[str, Dict[str, Any]]:
        """Returns the most recent payload for each of the 6 devices."""
        devices = ["SOIL_01", "WEATHER_01", "PUMP_01", "PH_01", "TANK_01", "SUN_01"]
        states = {}
        with self._get_conn() as conn:
            for dev in devices:
                cur = conn.execute(
                    "SELECT * FROM telemetry_raw WHERE device_id = ? ORDER BY id DESC LIMIT 1",
                    (dev,)
                )
                row = cur.fetchone()
                if row:
                    item = dict(row)
                    item["payload"] = json.loads(item["payload"])
                    states[dev] = item
        return states

    def get_irrigation_plans(self, limit: int = 20) -> List[Dict[str, Any]]:
        with self._get_conn() as conn:
            cur = conn.execute("SELECT * FROM irrigation_plans ORDER BY id DESC LIMIT ?", (limit,))
            return [dict(r) for r in cur.fetchall()]

    def get_inspection_tasks(self, limit: int = 20) -> List[Dict[str, Any]]:
        with self._get_conn() as conn:
            cur = conn.execute("SELECT * FROM inspection_tasks ORDER BY id DESC LIMIT ?", (limit,))
            return [dict(r) for r in cur.fetchall()]

    def get_agent_logs(self, session_id: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
        with self._get_conn() as conn:
            if session_id:
                cur = conn.execute(
                    "SELECT * FROM agent_logs WHERE session_id = ? ORDER BY id ASC LIMIT ?",
                    (session_id, limit)
                )
            else:
                cur = conn.execute(
                    "SELECT * FROM agent_logs ORDER BY id DESC LIMIT ?",
                    (limit,)
                )
            rows = cur.fetchall()
            results = []
            for r in rows:
                item = dict(r)
                if item.get("evidence_data"):
                    item["evidence_data"] = json.loads(item["evidence_data"])
                results.append(item)
            return results

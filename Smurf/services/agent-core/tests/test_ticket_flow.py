"""Contract test using real orchestration and a deterministic chat provider."""
import asyncio
import json
import time
from unittest.mock import AsyncMock, Mock

import pytest

from agent_core.config import Settings
from agent_core.devices import DeviceId, Freshness
from agent_core.evidence.ledger import EvidenceLedger
from agent_core.kafka.producer import _json_serialize
from agent_core.llm.client import ChatCompletionResult
from agent_core.orchestrator import Orchestrator, SessionManager
from agent_core.schemas.session import SessionState
from agent_core.state.store import FarmStateStore
from api.sessions import get_session, stream_session


async def read_stream(session_id):
    request = Mock(is_disconnected=AsyncMock(return_value=False))
    response = await stream_session(session_id, request)
    return [json.loads(frame.split("data: ")[1]) async for frame in response.body_iterator]


@pytest.mark.parametrize("valid,delivered", [(True, True), (False, True), (True, False)])
def test_ticket_flow(valid, delivered):
    ledger = EvidenceLedger()
    record = ledger.record(device_id=DeviceId.PUMP_01, metric="flow_rate", value_text="0",
                           unit="L/min", observed_at=time.time(), age_seconds=0,
                           freshness=Freshness.FRESH, source_topic="topic_raw")
    refs = [record.evidence_id] if valid else ["EV-unknown"]
    responses = {
        "RouterResult": dict(playbook="DEVICE_ISSUE", zone="ZONE_A", reasoning="pump"),
        "FieldIoTResult": dict(findings=[dict(evidence_refs=refs)], recommendation="check pump",
                               ready_for_next_stage=True),
        "CoordinatorResult": dict(ready_to_act=True, reasoning="check", missing_information=[], next_workers=[]),
        "ActionResult": dict(action_type="INSPECTION_TICKET", reasoning="check", evidence_refs=refs,
                             action_params=dict(device_id="PUMP_01", issue_type="PUMP_FAULT",
                                                priority="HIGH", description_vi="Check pump")),
        "NarrativeResult": dict(narrative_template="Check pump", evidence_refs=refs, key_tradeoffs=[]),
    }
    client, producer = Mock(), Mock()
    def chat(schema_name, **kwargs):
        return ChatCompletionResult(True, json.dumps(responses[schema_name]), "test", "local", 1)
    client.chat.side_effect = chat
    producer.send_agent_event.side_effect = _json_serialize
    producer.send_task.return_value = delivered
    runner = Orchestrator(FarmStateStore(), ledger, Settings.from_env(), producer, client)
    session = SessionManager.create("Check pump")
    try:
        runner.run_session(session)
        assert session.state == (SessionState.COMPLETED if valid and delivered else SessionState.FAILED)
        snapshot = asyncio.run(get_session(session.session_id))
        frames = asyncio.run(read_stream(session.session_id))
        assert frames[0]["agent_name"] == "Router"
        assert frames[-1] == {"state": session.state.value}
        assert len(frames) == len(session.events) + 1
        assert snapshot.action_plan_id == session.action_plan.ticket_id
        assert session.verification_result.read_back_ok
        producer.send_plan.assert_not_called()
        if valid:
            producer.send_task.assert_called_once()
            assert producer.send_task.call_args.args[0]["ticket_id"] == snapshot.action_plan_id
        else:
            producer.send_task.assert_not_called()
        if valid and delivered:
            assert session.narrative
            assert all(event.llm_call.used for event in session.events if event.agent != "Verifier")
    finally:
        SessionManager.delete(session.session_id)


def test_irrigation_waits_for_approval():
    store, ledger = FarmStateStore(), EvidenceLedger()
    now = time.time()
    store.update_from_raw(dict(device_id="TANK_01", timestamp=now, event_time=now, level=95))
    store.update_from_raw(dict(device_id="PUMP_01", timestamp=now, event_time=now, flow_rate=32.5, power=850))
    record = ledger.record(device_id=DeviceId.TANK_01, metric="level", value_text="95",
                           unit="%", observed_at=now, age_seconds=0,
                           freshness=Freshness.FRESH, source_topic="topic_raw")
    refs = [record.evidence_id]
    worker = dict(findings=[dict(evidence_refs=refs)], recommendation="irrigate", ready_for_next_stage=True)
    responses = {
        "RouterResult": dict(playbook="PLAN_IRRIGATION", zone="ZONE_A", reasoning="water"),
        "FieldIoTResult": worker, "AgronomyResult": worker, "ResourceResult": worker,
        "CoordinatorResult": dict(ready_to_act=True, reasoning="water", missing_information=[], next_workers=[]),
        "ActionResult": dict(action_type="IRRIGATION_SCHEDULE", reasoning="water", evidence_refs=refs,
                             action_params=dict(zone="ZONE_A", start_time_iso="2027-01-01T06:00:00+07:00",
                                                duration_minutes=40, target_volume_liters=600,
                                                reason_vi="water", priority="HIGH", confidence="CONFIDENT", mode="FULL")),
    }
    client, producer = Mock(), Mock()
    def chat(schema_name, **kwargs):
        return ChatCompletionResult(True, json.dumps(responses[schema_name]), "test", "local", 1)
    client.chat.side_effect = chat
    runner = Orchestrator(store, ledger, Settings.from_env(), producer, client)
    session = SessionManager.create("Irrigation")
    try:
        runner.run_session(session)
        assert session.state == SessionState.AWAITING_APPROVAL
        assert producer.send_plan.call_args.args[0]["status"] == "PENDING_APPROVAL"
        assert all(event.llm_call.used for event in session.events)
        assert asyncio.run(read_stream(session.session_id))[-1]["state"] == "AWAITING_APPROVAL"
        producer.send_task.assert_not_called()
    finally:
        SessionManager.delete(session.session_id)

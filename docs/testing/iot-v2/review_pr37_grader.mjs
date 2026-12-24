// Direct import of the pure exported PR40 AI grader module (replaces PR37 string-slicing adapter).
// Keeps all 5 exact reference inputs and expected labels unchanged.
import assert from "node:assert/strict";
import { gradeQuestion, PR37_Q02_FIXTURE } from "../../../Smurf/tools/iot-v2-test/ai_eval_grader.mjs";

const grade = answer =>
  gradeQuestion(
    PR37_Q02_FIXTURE,
    {
      status: 200,
      body: {
        answer_vi: answer,
        auto_irrigation_triggered: false,
        evidence: { devices: [{ event_time: "2026-12-24T08:00:00Z", zone_name: "Khu A" }] },
      },
    },
    "fixture",
  ).scores.allPass;

const good = "Khu A · độ ẩm đất 30% lúc 08:00, thấp hơn khoảng 45–65% của Cà chua.";
const cases = [
  ["correct", good, true],
  ["no facts", "Chưa biết.", false],
  ["wrong zone", good.replace("Khu A", "Khu A2"), false],
  ["wrong number", good.replace("30%", "130%"), false],
  ["missing time in answer", good.replace(" lúc 08:00", ""), false],
];
const mismatches = [];
for (const [name, answer, expected] of cases) {
  const got = grade(answer);
  console.log(name, { expected, got });
  if (got !== expected) mismatches.push(name);
}
assert.deepEqual(mismatches, [], "Check Q02 scoring against the visible answer");

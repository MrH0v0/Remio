import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countSerialFallbackItems,
  formatTouchedAreasInput,
  parseTouchedAreasInput,
} from "../src/nightshift-areas.ts";

test("parseTouchedAreasInput normalizes separators, slashes, prefixes and duplicates", () => {
  const parsed = parseTouchedAreasInput(
    " ./backend\\services\\agent_workflow.py , backend/services/agent_workflow_core/ \n" +
      "backend/controllers/agent_tasks_controller.py；backend/tests/unit/test_agent_workflow.py、" +
      "backend/services/agent_workflow.py\r\n" +
      "docs/with space/plan.md",
  );
  assert.deepEqual(parsed, [
    "backend/services/agent_workflow.py",
    "backend/services/agent_workflow_core",
    "backend/controllers/agent_tasks_controller.py",
    "backend/tests/unit/test_agent_workflow.py",
    "docs/with space/plan.md",
  ]);
  assert.deepEqual(parseTouchedAreasInput("  , ;\n\r\n "), []);
});

test("formatTouchedAreasInput round-trips saved paths", () => {
  const areas = ["backend/app.py", "frontend/src/App.tsx"];
  assert.equal(formatTouchedAreasInput(areas), "backend/app.py, frontend/src/App.tsx");
  assert.deepEqual(parseTouchedAreasInput(formatTouchedAreasInput(areas)), areas);
  assert.equal(formatTouchedAreasInput([]), "");
  assert.equal(formatTouchedAreasInput(undefined), "");
});

test("countSerialFallbackItems flags empty touchedAreas only for multi-lane runnable queues", () => {
  const threeEmpty = [
    { status: "pending", touchedAreas: [] },
    { status: "pending", touchedAreas: [] },
    { status: "pending", touchedAreas: [] },
  ];
  assert.equal(countSerialFallbackItems(threeEmpty, 1), 0);
  assert.equal(countSerialFallbackItems(threeEmpty, 3), 3);

  const threeFilled = [
    { status: "pending", touchedAreas: ["a.ts"] },
    { status: "pending", touchedAreas: ["b.ts"] },
    { status: "pending", touchedAreas: ["c.ts"] },
  ];
  assert.equal(countSerialFallbackItems(threeFilled, 3), 0);

  const mixed = [
    { status: "completed", touchedAreas: [] },
    { status: "skipped", touchedAreas: [] },
    { status: "pending", touchedAreas: [] },
  ];
  assert.equal(countSerialFallbackItems(mixed, 3), 0);

  const twoRunnableOneMissing = [
    { status: "completed", touchedAreas: [] },
    { status: "pending", touchedAreas: ["a.ts"] },
    { status: "failed", touchedAreas: [] },
  ];
  assert.equal(countSerialFallbackItems(twoRunnableOneMissing, 2), 1);
});

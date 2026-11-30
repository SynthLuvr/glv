import { describe } from "vitest";
import { runLargeOutputSuite } from "../../glv/tests/suites/large-output.suite.js";
import { claudeFixture } from "./integration-harness.js";

describe("large-output", () => runLargeOutputSuite(claudeFixture));

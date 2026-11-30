import { describe } from "vitest";
import { runLargeOutputSuite } from "../../glv/tests/suites/large-output.suite.js";
import { gooseFixture } from "./integration-harness.js";

describe("large-output", () => runLargeOutputSuite(gooseFixture));

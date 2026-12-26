import { describe } from "vitest";
import { runMcpSuite } from "../../glv/tests/suites/mcp.suite.js";
import { claudeFixture } from "./integration-harness.js";

describe("mcp", () => runMcpSuite(claudeFixture));

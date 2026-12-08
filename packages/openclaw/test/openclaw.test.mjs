import { test } from "node:test";
import assert from "node:assert/strict";

import * as mod from "../openclaw.agent.mjs";

const { agent } = mod;

test("names OpenClaw where magpie reads its clients", () => {
  assert.equal(agent.id, "openclaw");
  assert.equal(agent.name, "OpenClaw");
  assert.deepEqual(agent.ua, ["openclaw"]);
});

test("edits OpenClaw's own config, and only its model pick", () => {
  assert.equal(agent.config, "~/.openclaw/openclaw.json");
  assert.equal(agent.format, "json");
  assert.equal(agent.model, "agents.defaults.model.primary");
  // OpenClaw spells a magpie model "magpie/<model>", the prefix magpie writes
  assert.equal(agent.prefix, "magpie/");
});

test("gives magpie a still SVG picture it can keep", () => {
  assert.match(agent.icon, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+=*$/);
  const svg = Buffer.from(agent.icon.split(",")[1], "base64").toString("utf8");
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox="0 0 120 120"/);
  assert.ok(svg.trimEnd().endsWith("</svg>"));
  // magpie draws a client's icon as a still: animation would never run
  assert.doesNotMatch(svg, /<animate/);
});

test("writes nothing to OpenClaw before the user connects it", () => {
  // no connect export: magpie writes the model alone, and only on Connect
  assert.equal(mod.connect, undefined);
});

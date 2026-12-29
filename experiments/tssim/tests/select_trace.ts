// QA-only projection. Observe the real kernel at wake entry, before it publishes READY.
import assert from "node:assert/strict";
import { fixture } from "./ipc_fixture.ts";

function trace(event: "runtime" | "debugger" | "terminate") {
  const { coos, ipc, server, runtime, debuggerId, lookup, receive } = fixture();
  const channel = lookup(runtime);
  assert.equal(channel, lookup(debuggerId));
  const slots = () => [coos.getChannelState(channel)];
  assert.equal(receive().ok, false);
  assert.equal(coos.getTaskState(server), "blocked_recv");
  const before = slots();
  const wakes: string[][] = [];
  const wake = coos["wake"].bind(coos);
  coos["wake"] = (task, direct) => {
    if (task.id === server) wakes.push(slots());
    wake(task, direct);
  };
  if (event === "terminate") {
    assert.ok(coos.terminateTask(server).ok);
  } else {
    const sender = event === "runtime" ? runtime : debuggerId;
    assert.ok(coos.runAsTask(sender, () => ipc.sendMessage(channel, [])).ok);
  }
  const state = coos.getTaskState(server);
  const after = slots();
  let winner = null;
  if (event !== "terminate") {
    const message = receive();
    assert.ok(message.ok);
    winner = message.value.senderId;
    assert.ok(winner === runtime || winner === debuggerId);
  }
  return { event, before, wakes, after, state,
    delivered: winner === null ? null : winner === runtime ? "runtime" : "debugger" };
}

export const traces = [trace("runtime"), trace("debugger"), trace("terminate")];

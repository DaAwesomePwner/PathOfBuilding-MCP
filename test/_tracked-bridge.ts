import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { LuaBridge } from '../src/lua-bridge.js';

/** A PID can already belong to another test by the next cleanup check. */
export class TrackedBridge extends LuaBridge {
  private readonly children = new Set<ChildProcess>();

  override async start(): Promise<void> {
    const ready = super.start();
    // Capture the actual child before a startup fault can clear the bridge's reference.
    // start() also runs before each command, so retain each distinct child only once.
    const child = this['process'];
    if (child) this.children.add(child);
    await ready;
  }

  async assertStopped(label: string): Promise<void> {
    assert(!this.isRunning(), `${label}: a temporary bridge still runs`);
    assert.equal(this.children.size, 1, `${label}: expected one child per temporary bridge`);
    for (const child of this.children) {
      assert.ok(child.pid, `${label}: temporary LuaJIT did not spawn`);
      // A kill request alone does not establish that the process exited.
      const exited = () => child.exitCode !== null || child.signalCode !== null;
      for (let i = 0; i < 40 && !exited(); i++) await delay(50);
      assert(exited(), `${label}: temporary LuaJIT process ${child.pid} is still alive`);
    }
  }
}

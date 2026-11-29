import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const wasm = new URL('./target/wasm32-unknown-unknown/release/nexia_arm_probe.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiate(await readFile(wasm));
assert.equal(instance.exports.probe_arm(), 42);
assert.equal(instance.exports.probe_thumb(), 42);
console.log('ARM and Thumb arithmetic and supervisor-call handling passed in WebAssembly.');

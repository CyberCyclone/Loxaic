#!/usr/bin/env node
// A stand-in for llama.cpp's `llama-fit-params`, beside the fake router
// (router.ts finds it by renaming `llama-server` in the router's file name).
// It answers `--fit-print on` the way the real tool does — one line per
// device and a final `Host` line, `<name> <model MiB> <context MiB> <compute
// MiB>` — from the model's own GGUF header, so a test's numbers come from the
// file it built:
//
// - Every tensor must lie inside its file, as the real loader requires
//   (`data is not within the file bounds`): a stub that was cut short rather
//   than grown to the real size fails here as it would for real.
// - A split model's parts are found beside the first by name, as llama.cpp
//   finds them.
// - `blk.*` and `output*` tensors go on the devices (split evenly between the
//   ones `--device` names), everything else stays on the host. That is this
//   fake's whole placement model; the real decision is llama.cpp's.
// - `--device none` or `--n-gpu-layers 0` puts everything on the host.
//
// `LOXAIC_FAKE_FIT=fail` makes it fail as an unexplained crash would;
// `LOXAIC_FAKE_FIT=cannot-load`, or a model file named `Unloadable`, as a
// build that does not know the model does.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function die(message) {
  process.stderr.write(`0.00.000.000 E llama_model_load: ${message}\n`);
  process.exit(1);
}

if (process.env.LOXAIC_FAKE_FIT === "fail") die("something went wrong");
if (process.env.LOXAIC_FAKE_FIT === "cannot-load") die("error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'fake'");

const model = arg("-m");
if (!model || args[args.indexOf("--fit-print") + 1] !== "on") die("usage: -m <model> --fit-print on");
if (path.basename(model).includes("Unloadable")) die("error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'fake'");

/** Every tensor's name and size in one GGUF file. */
function tensorsOf(file) {
  const size = statSync(file).size;
  const fd = openSync(file, "r");
  let pos = 0;
  const read = (n) => {
    const b = Buffer.alloc(n);
    if (readSync(fd, b, 0, n, pos) !== n) die("error loading model: unexpected end of header");
    pos += n;
    return b;
  };
  const u32 = () => read(4).readUInt32LE(0);
  const u64 = () => Number(read(8).readBigUInt64LE(0));
  const str = () => read(u64()).toString("utf8");
  const FIXED = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  // Each length is read before `pos` moves past it: `pos += u64()` would add
  // to the position from before the length was read.
  const skipString = () => {
    const len = u64();
    pos += len;
  };
  const skipValue = (type) => {
    if (type === 8) skipString();
    else if (type === 9) {
      const inner = u32();
      const n = u64();
      if (inner === 8) for (let i = 0; i < n; i++) skipString();
      else pos += FIXED[inner] * n;
    } else pos += FIXED[type];
  };
  try {
    if (u32() !== 0x46554747) die("error loading model: not a GGUF file");
    u32();
    const nTensors = u64();
    const nKv = u64();
    let alignment = 32;
    for (let i = 0; i < nKv; i++) {
      const key = str();
      const type = u32();
      if (key === "general.alignment" && type === 4) alignment = u32();
      else skipValue(type);
    }
    const infos = [];
    for (let i = 0; i < nTensors; i++) {
      const name = str();
      const dims = u32();
      pos += 8 * dims + 4;
      infos.push({ name, offset: u64() });
    }
    const dataStart = Math.ceil(pos / alignment) * alignment;
    const offsets = infos.map((t) => t.offset).sort((a, b) => a - b);
    return infos.map((t) => {
      const next = offsets.find((o) => o > t.offset);
      const end = next ?? size - dataStart;
      if (dataStart + end > size || end < t.offset) die(`error loading model: tensor '${t.name}' data is not within the file bounds, model is corrupted or incomplete`);
      return { name: t.name, bytes: end - t.offset };
    });
  } finally {
    closeSync(fd);
  }
}

const split = /-(\d{5})-of-(\d{5})\.gguf$/.exec(model);
const files = [model];
if (split) {
  for (let i = 2; i <= Number(split[2]); i++) {
    const part = model.replace(/-\d{5}-of-/, `-${String(i).padStart(5, "0")}-of-`);
    if (!existsSync(part)) die(`error loading model: missing split ${path.basename(part)}`);
    files.push(part);
  }
}

const device = arg("--device") ?? "GPU0";
const layers = arg("--n-gpu-layers") ?? arg("-ngl") ?? "all";
const devices = device === "none" || layers === "0" ? [] : device.split(",");
let onDevice = 0;
let onHost = 0;
for (const f of files) {
  for (const t of tensorsOf(f)) {
    if (devices.length > 0 && (t.name.startsWith("blk.") || t.name.startsWith("output"))) onDevice += t.bytes;
    else onHost += t.bytes;
  }
}
const MIB = 1024 * 1024;
for (const d of devices) process.stdout.write(`${d} ${String(Math.floor(onDevice / devices.length / MIB))} 0 0 \n`);
process.stdout.write(`Host ${String(Math.floor(onHost / MIB))} 0 0 \n`);

// Copyright (c) 2016-present Allan CORNET (Nelson)
// SPDX-License-Identifier: LGPL-3.0-or-later
import { createPersistentNelsonRunner } from "./nelson-runtime.mjs?build=bf95b80f58aa";
import { createWorkspaceStore } from "./nelson-workspace-store.mjs?build=bf95b80f58aa";
import {
  createTextOutputBatcher,
  createVisibleOutputFilter,
  evaluationCodeWithFigures,
  extractFigureFrames,
  extractUiActions,
  FIGURE_BEGIN,
  FIGURE_BUILTIN_NAMES,
  FIGURE_END,
  figureBuiltinNamesFrom,
  figureBuiltinNamesProbe,
  nelsonCharacterExpression,
  validateRuntimeCapabilityManifest,
  validateWorkerRequest,
  versionedSiblingUrl,
} from "./nelson-worker-protocol.mjs?build=bf95b80f58aa";

const PROTOCOL_VERSION = 1;
import { createFmuRegistry } from "./nflow-fmu-runtime.mjs?build=bf95b80f58aa";
import { performSyncWebRequest } from "./nelson-web-request.mjs?build=bf95b80f58aa";
import { simulateNFlow } from "./nflow-worker.mjs?build=bf95b80f58aa";
const fmuRegistry = createFmuRegistry();
const WORKSPACE_BEGIN = "__WORKSPACE_RESULT_BEGIN__";
const WORKSPACE_END = "__WORKSPACE_RESULT_END__";
const COMPLETION_BEGIN = "__COMPLETION_RESULT_BEGIN__";
const COMPLETION_END = "__COMPLETION_RESULT_END__";
const VARIABLE_BEGIN = "__VARIABLE_RESULT_BEGIN__";
const VARIABLE_END = "__VARIABLE_RESULT_END__";
const FIGURE_ACTION_BEGIN = "__FIGURE_ACTION_RESULT_BEGIN__";
const FIGURE_ACTION_END = "__FIGURE_ACTION_RESULT_END__";
const UIHTML_BEGIN = "__UIHTML_RESULT_BEGIN__";
const UIHTML_END = "__UIHTML_RESULT_END__";
let runner = null;
// the names of the figure built-ins in this engine, set by initialize
let figureNames = FIGURE_BUILTIN_NAMES;
let timerPumpHandle = null;
let timerPumpBusy = false;
let nflowCancelSignal = null;
let commandMailbox = null;
let nflowEventMailbox = null;
let nflowEventLastSeq = 0;
let nflowCallbackLastSeq = 0;
let nextInputRequestId = 1;
const pendingInputRequests = new Map();
let nextDialogRequestId = 1;
const pendingDialogRequests = new Map();
// Module of the run suspended on a dialog: files written meanwhile also go to its file system.
let dialogModule = null;
let virtualFiles = new Map();
let virtualDirectories = new Set();
let workspaceStore = createWorkspaceStore();
const PERSISTENT_DIRECTORIES = ["/workspace", "/preferences", "/user-modules"];
const VIRTUAL_PATH_ROOTS = ["/workspace", "/modules"];
const READABLE_RUNTIME_ROOTS = [...VIRTUAL_PATH_ROOTS, "/user-modules"];

function progress(progress) {
  self.postMessage({ version: PROTOCOL_VERSION, event: "progress", progress });
}

function publishFigure(handle, json) {
  const displayList = JSON.parse(String(json));
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "figure",
    figure: { handle: Number(handle), displayList },
  });
}

function publishFigureBytes(handle, jsonBuffer) {
  const buffer =
    jsonBuffer instanceof ArrayBuffer
      ? jsonBuffer
      : new Uint8Array(jsonBuffer).buffer;
  self.postMessage(
    {
      version: PROTOCOL_VERSION,
      event: "figure",
      figureBytes: { handle: Number(handle), json: buffer },
    },
    [buffer]
  );
}

function publishFigureAttachments(handle, jsonBuffer, attachments = []) {
  const buffer =
    jsonBuffer instanceof ArrayBuffer
      ? jsonBuffer
      : new Uint8Array(jsonBuffer).buffer;
  const transferList = [buffer];
  const payloadAttachments = attachments.map((attachment) => {
    const data =
      attachment?.data instanceof ArrayBuffer
        ? attachment.data
        : new Uint8Array(attachment?.data ?? []).buffer;
    transferList.push(data);
    return { id: String(attachment?.id ?? ""), data };
  });
  self.postMessage(
    {
      version: PROTOCOL_VERSION,
      event: "figure",
      figureBytes: {
        handle: Number(handle),
        json: buffer,
        attachments: payloadAttachments,
      },
    },
    transferList
  );
}

// A figure created or destroyed, posted among its frames: a figure destroyed and
// another one created under its number by the same command stay two figures.
function publishFigureLifecycle(handle, created) {
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "figure.lifecycle",
    lifecycle: { handle: Number(handle), created: Boolean(created) },
  });
}

function publishNFlowPartial(json) {
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "nflow.partial",
    partial: JSON.parse(String(json)),
  });
}

// Forward an engine tool event (assistant tokens/answers) to the main thread.
function publishToolEvent(tool, channel, payload) {
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "tool.event",
    tool: String(tool),
    channel: String(channel),
    payload: String(payload),
  });
}

function publishDebuggerState(json) {
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "debugger.state",
    state: JSON.parse(String(json)),
  });
}

function publishAudioAction(action, transferList = []) {
  self.postMessage(
    {
      version: PROTOCOL_VERSION,
      event: "audio",
      action,
    },
    transferList
  );
}

function publishClipboardImage(pngBase64, id) {
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "output",
    ...(id === undefined ? {} : { id }),
    output: { stream: "control", clipboardImage: pngBase64 },
  });
}

function publishAudioBufferBegin(id, sampleRate, channels, frames) {
  publishAudioAction({
    type: "audio-buffer-begin",
    id: Number(id),
    sampleRate: Number(sampleRate),
    channels: Number(channels),
    frames: Number(frames),
  });
}

function publishAudioBufferChunk(id, offset, frames, buffer) {
  const payload =
    buffer instanceof ArrayBuffer ? buffer : new Uint8Array(buffer).buffer;
  publishAudioAction(
    {
      type: "audio-buffer-chunk",
      id: Number(id),
      offset: Number(offset),
      frames: Number(frames),
      samplesF32Buffer: payload,
    },
    [payload]
  );
}

function publishAudioBufferPlay(id) {
  publishAudioAction({ type: "audio-buffer-play", id: Number(id) });
}

function publishAudioControl(id, command) {
  publishAudioAction({
    type: "audio-control",
    id: Number(id),
    command: String(command),
  });
}

function reply(id, ok, value) {
  self.postMessage({
    version: PROTOCOL_VERSION,
    id,
    ok,
    ...(ok ? { result: value } : { error: String(value) }),
  });
}

function workerErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("WebAssembly.Suspending") ||
    message.includes("WebAssembly.promising")
  ) {
    return [
      "This browser does not support the JSPI WebAssembly build.",
      "Use Chrome or Firefox with JSPI support, or use a non-JSPI Nelson WebAssembly build.",
    ].join(" ");
  }
  return message;
}

function requestInput(prompt) {
  const inputId = nextInputRequestId++;
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "input.request",
    input: {
      id: inputId,
      prompt: String(prompt ?? ""),
    },
  });
  return new Promise((resolve) => {
    pendingInputRequests.set(inputId, resolve);
  });
}

// A blocking dialog (uigetfile, uiputfile, uigetdir, ...): the page answers with its
// dialog.reply payload; "" means that no page shows dialogs.
async function requestDialog(requestJson, module) {
  let request;
  try {
    request = JSON.parse(String(requestJson ?? ""));
  } catch {
    return "";
  }
  if (!request || typeof request !== "object") return "";
  const dialogId = nextDialogRequestId++;
  try {
    if (module?.FS) {
      dialogModule = module;
      // the dialog lists the files the suspended run has already written
      await collectVirtualFiles(module);
    }
    const reply = await new Promise((resolve) => {
      pendingDialogRequests.set(dialogId, resolve);
      self.postMessage({
        version: PROTOCOL_VERSION,
        event: "dialog.request",
        dialog: { id: dialogId, request },
      });
    });
    return reply && typeof reply === "object" ? JSON.stringify(reply) : "";
  } finally {
    pendingDialogRequests.delete(dialogId);
    dialogModule = null;
  }
}

function writeDialogModuleFile(path, bytes) {
  if (!dialogModule?.FS) return;
  dialogModule.FS.mkdirTree(parentVirtualPath(path));
  dialogModule.FS.writeFile(path, bytes);
}

function escapeNelsonCharacterVector(value) {
  return String(value).replaceAll("'", "''");
}

function extractMarkedResult(stdout, beginMarker, endMarker, label) {
  const begin = stdout.indexOf(beginMarker);
  const end = stdout.lastIndexOf(endMarker);
  if (begin < 0 || end < begin) {
    throw new Error(`${label} result markers are missing from Nelson output`);
  }
  return stdout.slice(begin + beginMarker.length, end).trim();
}

function runtimeCapabilityNames(manifest) {
  return [...validateRuntimeCapabilityManifest(manifest).capabilities];
}

async function initialize(
  moduleUrl,
  dataUrl,
  wasmBinary,
  runtimeCapabilities,
  nflowCancelBuffer,
  commandBuffer,
  nflowEventBuffer
) {
  const capabilities = runtimeCapabilityNames(runtimeCapabilities);
  nflowCancelSignal = cancellationSignalFrom(nflowCancelBuffer);
  commandMailbox = commandMailboxFrom(commandBuffer);
  nflowEventMailbox = nflowEventMailboxFrom(nflowEventBuffer);
  await restorePersistentWorkspace();
  const [module, compiled] = await Promise.all([
    import(moduleUrl),
    wasmBinary ? WebAssembly.compile(wasmBinary) : null,
  ]);
  if (typeof module.default !== "function") {
    throw new TypeError(
      "The Nelson WebAssembly module has no default factory export"
    );
  }
  runner = createPersistentNelsonRunner(module.default, {
    locateFile: (file) =>
      file === "nelson-portable.data" && dataUrl
        ? dataUrl
        : versionedSiblingUrl(file, moduleUrl),
    clipboardImage: publishClipboardImage,
    moduleOptions: {
      // Hand the loader compiled code so it does not retain the download bytes.
      ...(compiled
        ? {
            instantiateWasm(imports, receiveInstance) {
              const instance = new WebAssembly.Instance(compiled, imports);
              receiveInstance(instance, compiled);
              return instance.exports;
            },
          }
        : {}),
      setStatus: (label) => {
        const match = /\((\d+)\/(\d+)\)/.exec(String(label));
        progress({
          phase: "resources",
          label: String(label || "Loading runtime resources"),
          ...(match
            ? { loaded: Number(match[1]), total: Number(match[2]) }
            : {}),
        });
      },
      monitorRunDependencies: (remaining) =>
        progress({
          phase: "initializing",
          label: `Initializing runtime (${remaining} remaining)`,
        }),
      onNelsonFigureFrame: publishFigure,
      onNelsonFigureFrameBytes: publishFigureBytes,
      onNelsonFigureFrameAttachments: publishFigureAttachments,
      onNelsonFigureLifecycle: publishFigureLifecycle,
      onNelsonNFlowPartial: publishNFlowPartial,
      onNelsonToolEvent: publishToolEvent,
      onNelsonFmu: fmuRegistry.call,
      onNelsonDebuggerState: publishDebuggerState,
      onNelsonAudioBufferBegin: publishAudioBufferBegin,
      onNelsonAudioBufferChunk: publishAudioBufferChunk,
      onNelsonAudioBufferPlay: publishAudioBufferPlay,
      onNelsonAudioControl: publishAudioControl,
      onNelsonNFlowShouldCancel: () =>
        nflowCancelSignal ? Atomics.load(nflowCancelSignal, 0) : 0,
      onNelsonNFlowFetchEvents: fetchPendingNFlowEvents,
      onNelsonPollCommand: pollCooperativeCommand,
      onNelsonInput: requestInput,
      onNelsonDialog: requestDialog,
      // webread/websave/webwrite: a blocking XMLHttpRequest on this Worker.
      onNelsonWebRequest: performSyncWebRequest,
    },
  });
  const instance = await runner.initialize();
  if (
    capabilities.includes("portable-engine-api") &&
    typeof instance._nlsPortableEvaluate !== "function"
  ) {
    throw new Error("WebAssembly portable engine API is unavailable");
  }
  if (capabilities.includes("package-manager-core")) {
    const loaded = await runner.loadUserModules({
      beforeRun: populateVirtualFiles,
      afterRun: collectVirtualFiles,
    });
    if (loaded.exitCode !== 0) {
      throw new Error("Installed Nelson modules could not be loaded");
    }
  }
  figureNames = figureBuiltinNamesFrom(
    (await evaluateRaw(figureBuiltinNamesProbe())).stdout
  );
  startTimerPump();
  return { capabilities };
}

// The single-threaded runtime has no timer worker thread, so drive Nelson's
// cooperative clock from here: advance due timers and drain their callbacks on
// the interpreter thread whenever the engine is idle. The busy guard keeps at
// most one pump outstanding, so it never piles up behind a running evaluation.
const TIMER_PUMP_INTERVAL_MS = 16;

function startTimerPump() {
  if (timerPumpHandle !== null || typeof setInterval !== "function") {
    return;
  }
  timerPumpHandle = setInterval(() => {
    if (timerPumpBusy || !runner || typeof runner.pump !== "function") {
      return;
    }
    timerPumpBusy = true;
    const publish = (output) =>
      self.postMessage({ version: PROTOCOL_VERSION, event: "output", output });
    const filter = createVisibleOutputFilter((text) =>
      publish({ stream: "stdout", text })
    );
    runner.pump({
      print: (text) => filter.push(text),
      printErr: (text) => publish({ stream: "stderr", text }),
      clear: () => publish({ stream: "control", clear: true }),
      html: (html) => publish({ stream: "control", html }),
      expandable: (id, text) =>
        publish({ stream: "control", expandable: { id, text } }),
    })
      .catch(() => {})
      .finally(() => {
        filter.finish();
        timerPumpBusy = false;
      });
  }, TIMER_PUMP_INTERVAL_MS);
}

function commandMailboxFrom(buffer) {
  if (
    typeof SharedArrayBuffer !== "function" ||
    !(buffer instanceof SharedArrayBuffer) ||
    buffer.byteLength <= Int32Array.BYTES_PER_ELEMENT * 2
  ) {
    return null;
  }
  return {
    header: new Int32Array(buffer, 0, 2),
    payload: new Uint8Array(buffer, Int32Array.BYTES_PER_ELEMENT * 2),
  };
}

function pollCooperativeCommand() {
  if (!commandMailbox || Atomics.load(commandMailbox.header, 0) !== 1) {
    return "";
  }
  const length = Atomics.load(commandMailbox.header, 1);
  let command = "";
  if (length > 0 && length <= commandMailbox.payload.byteLength) {
    // Chromium deliberately rejects TextDecoder input backed directly by a
    // SharedArrayBuffer. Copy only the occupied mailbox bytes to a regular
    // ArrayBuffer before decoding the cooperative command.
    const bytes = new Uint8Array(commandMailbox.payload.subarray(0, length));
    command = new TextDecoder().decode(bytes);
  }
  Atomics.store(commandMailbox.header, 1, 0);
  Atomics.store(commandMailbox.header, 0, 0);
  self.postMessage({
    version: PROTOCOL_VERSION,
    event: "command.consumed",
  });
  return command;
}

function nflowEventMailboxFrom(buffer) {
  if (
    typeof SharedArrayBuffer !== "function" ||
    !(buffer instanceof SharedArrayBuffer) ||
    buffer.byteLength <= Int32Array.BYTES_PER_ELEMENT * 2
  ) {
    return null;
  }
  return {
    // header[0] = write sequence (bumped on every change by the main thread),
    // header[1] = payload byte length.
    header: new Int32Array(buffer, 0, 2),
    payload: new Uint8Array(buffer, Int32Array.BYTES_PER_ELEMENT * 2),
  };
}

// Called synchronously from the engine (via Module.onNelsonNFlowFetchEvents)
// between simulation steps. Returns a JSON array [{name, data}, ...] of the
// pending live dashboard events, or "" when nothing changed since the last
// poll. Parameter events are re-applied idempotently; a callback invocation
// fires exactly once (tracked by its sequence). A seqlock guards against a torn
// read while the main thread writes.
function fetchPendingNFlowEvents() {
  const mailbox = nflowEventMailbox;
  if (!mailbox) {
    return "";
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const seq = Atomics.load(mailbox.header, 0);
    if (seq === nflowEventLastSeq) {
      return "";
    }
    const length = Atomics.load(mailbox.header, 1);
    if (length <= 0 || length > mailbox.payload.byteLength) {
      nflowEventLastSeq = seq;
      return "";
    }
    // Copy out before decoding (TextDecoder rejects SharedArrayBuffer views).
    const bytes = new Uint8Array(mailbox.payload.subarray(0, length));
    if (Atomics.load(mailbox.header, 0) !== seq) {
      continue; // torn read: the main thread wrote again, retry
    }
    nflowEventLastSeq = seq;
    let snapshot;
    try {
      snapshot = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return "";
    }
    const events = Array.isArray(snapshot?.params)
      ? snapshot.params.slice()
      : [];
    const callback = snapshot?.callback;
    if (callback && callback.seq > nflowCallbackLastSeq) {
      nflowCallbackLastSeq = callback.seq;
      events.push({ name: callback.name, data: callback.data });
    }
    return events.length ? JSON.stringify(events) : "";
  }
  return "";
}

function cancellationSignalFrom(buffer) {
  if (
    typeof SharedArrayBuffer !== "function" ||
    !(buffer instanceof SharedArrayBuffer) ||
    buffer.byteLength < Int32Array.BYTES_PER_ELEMENT
  ) {
    return null;
  }
  return new Int32Array(buffer, 0, 1);
}

function normalizeVirtualPath(value) {
  const path = String(value).replaceAll("\\", "/");
  const inVirtualRoot = VIRTUAL_PATH_ROOTS.some((root) =>
    path.startsWith(`${root}/`)
  );
  if (!inVirtualRoot || path.split("/").includes("..")) {
    throw new Error("Virtual files must be below /workspace or /modules");
  }
  return path;
}

function normalizeReadablePath(value) {
  const path = String(value).replaceAll("\\", "/");
  const readable = READABLE_RUNTIME_ROOTS.some((root) =>
    path.startsWith(`${root}/`)
  );
  if (!readable || path.split("/").includes("..")) {
    throw new Error(
      "Readable files must be below /workspace, /modules or /user-modules"
    );
  }
  return path;
}

function parentVirtualPath(path) {
  return path.slice(0, path.lastIndexOf("/")) || "/workspace";
}

function virtualRootFor(path) {
  return (
    VIRTUAL_PATH_ROOTS.find(
      (root) => path === root || path.startsWith(`${root}/`)
    ) ?? ""
  );
}

function addParentDirectories(path) {
  let parent = parentVirtualPath(path);
  const root = virtualRootFor(path);
  while (root && parent.startsWith(`${root}/`) && parent !== root) {
    virtualDirectories.add(parent);
    parent = parentVirtualPath(parent);
  }
}

function isPersistentVirtualPath(path) {
  return PERSISTENT_DIRECTORIES.some(
    (directory) => path === directory || path.startsWith(`${directory}/`)
  );
}

function disableWorkspacePersistence(error) {
  console.warn(
    `Nelson workspace persistence is unavailable: ${
      error instanceof Error ? error.message : String(error)
    }`
  );
  workspaceStore = createWorkspaceStore(undefined);
}

async function restorePersistentWorkspace() {
  if (!workspaceStore.available) return;
  try {
    const restored = await workspaceStore.loadWorkspace();
    virtualFiles = new Map(
      [...restored.files.entries()].filter(([path]) =>
        isPersistentVirtualPath(path)
      )
    );
    virtualDirectories = new Set(
      [...restored.directories].filter((path) => isPersistentVirtualPath(path))
    );
    for (const path of virtualFiles.keys()) addParentDirectories(path);
  } catch (error) {
    disableWorkspacePersistence(error);
  }
}

async function persistVirtualFiles() {
  if (!workspaceStore.available) return;
  try {
    await workspaceStore.replaceWorkspace(
      new Map(
        [...virtualFiles.entries()].filter(([path]) =>
          isPersistentVirtualPath(path)
        )
      ),
      new Set(
        [...virtualDirectories].filter((path) => isPersistentVirtualPath(path))
      )
    );
  } catch (error) {
    disableWorkspacePersistence(error);
  }
}

function clearVirtualDirectory(module, directory) {
  for (const name of module.FS.readdir(directory)) {
    if (name === "." || name === "..") continue;
    const path = `${directory}/${name}`;
    const info = module.FS.stat(path);
    if (module.FS.isDir(info.mode)) {
      clearVirtualDirectory(module, path);
      module.FS.rmdir(path);
    } else {
      module.FS.unlink(path);
    }
  }
}

function populateVirtualFiles(module) {
  let savedCwd;
  try {
    savedCwd = module.FS.cwd();
  } catch {
    savedCwd = null;
  }
  module.FS.chdir("/");
  for (const directory of PERSISTENT_DIRECTORIES) {
    module.FS.mkdirTree(directory);
    clearVirtualDirectory(module, directory);
  }
  for (const directory of [...virtualDirectories].sort(
    (left, right) => left.length - right.length
  )) {
    module.FS.mkdirTree(directory);
  }
  for (const [path, data] of virtualFiles) {
    const parent = parentVirtualPath(path);
    module.FS.mkdirTree(parent);
    module.FS.writeFile(path, data);
  }
  try {
    module.FS.chdir(savedCwd || "/workspace");
  } catch {
    module.FS.chdir("/workspace");
  }
}

async function collectVirtualFiles(module) {
  const collected = new Map(
    [...virtualFiles.entries()].filter(
      ([path]) => !isPersistentVirtualPath(path)
    )
  );
  const directories = new Set(
    [...virtualDirectories].filter((path) => !isPersistentVirtualPath(path))
  );
  const visit = (directory) => {
    for (const name of module.FS.readdir(directory)) {
      if (name === "." || name === "..") continue;
      const path = `${directory}/${name}`;
      const info = module.FS.stat(path);
      if (module.FS.isDir(info.mode)) {
        directories.add(path);
        visit(path);
      } else collected.set(path, module.FS.readFile(path));
    }
  };
  for (const directory of PERSISTENT_DIRECTORIES) visit(directory);
  virtualFiles = collected;
  virtualDirectories = directories;
  await persistVirtualFiles();
}

async function evaluateRaw(code, output = {}) {
  if (!runner) throw new Error("Nelson Worker is not initialized");
  const result = await runner.evaluate(String(code), {
    beforeRun: populateVirtualFiles,
    afterRun: collectVirtualFiles,
    print: output.stdout,
    printErr: output.stderr,
    clear: output.clear,
    html: output.html,
    expandable: output.expandable,
    clipboardImage: output.clipboardImage,
  });
  if (result.exitCode !== 0 || result.stderr.trim()) {
    const message =
      result.errorMessage ||
      result.stderr.trim() ||
      `Nelson exited with status ${result.exitCode}`;
    throw new Error(
      result.errorIdentifier ? `${result.errorIdentifier}: ${message}` : message
    );
  }
  return result;
}

async function evaluate(code, handlers = {}) {
  const outputFilter = createVisibleOutputFilter(handlers.stdout);
  let result;
  try {
    result = await evaluateRaw(evaluationCodeWithFigures(String(code), figureNames), {
      stdout: (text) => outputFilter.push(text),
      clear: handlers.clear,
      html: handlers.html,
      expandable: handlers.expandable,
      clipboardImage: handlers.clipboardImage,
    });
  } finally {
    outputFilter.finish();
  }
  const figures = extractFigureFrames(result.stdout);
  const ui = extractUiActions(figures.stdout);
  return {
    ...result,
    stdout: outputFilter.emitted ? "" : ui.stdout,
    figures: figures.figures,
    figureList: figures.figureList,
    uiActions: ui.actions,
  };
}


async function listWorkspace() {
  const code = [
    "nelsonWasmWorkspace = whos();",
    `disp(['${WORKSPACE_BEGIN}', jsonencode(nelsonWasmWorkspace), '${WORKSPACE_END}']);`,
    "clear nelsonWasmWorkspace;",
  ].join("\n");
  const result = await evaluateRaw(code);
  const parsed = JSON.parse(
    extractMarkedResult(
      result.stdout,
      WORKSPACE_BEGIN,
      WORKSPACE_END,
      "Workspace"
    )
  );
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Object.keys(parsed).length
    ? [parsed]
    : [];
  return entries.filter(
    (entry) => !String(entry?.name ?? "").startsWith("nelsonWasm")
  );
}

async function complete(line) {
  const code = [
    `nelsonWasmCompletion = completion(${nelsonCharacterExpression(line)});`,
    `disp(['${COMPLETION_BEGIN}', jsonencode(nelsonWasmCompletion), '${COMPLETION_END}']);`,
    "clear nelsonWasmCompletion;",
  ].join("\n");
  const result = await evaluateRaw(code);
  return JSON.parse(
    extractMarkedResult(
      result.stdout,
      COMPLETION_BEGIN,
      COMPLETION_END,
      "Completion"
    )
  );
}

function validateVariableName(value) {
  const name = String(value);
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid Nelson variable name: ${name}`);
  }
  return name;
}

async function readVariable(nameValue) {
  const name = validateVariableName(nameValue);
  const entries = await listWorkspace();
  const entry = entries.find((candidate) => candidate?.name === name);
  if (!entry) throw new Error(`Undefined variable '${name}'.`);
  const code = `disp(['${VARIABLE_BEGIN}', jsonencode(${name}), '${VARIABLE_END}']);`;
  const result = await evaluateRaw(code);
  return {
    name,
    entry,
    value: JSON.parse(
      extractMarkedResult(
        result.stdout,
        VARIABLE_BEGIN,
        VARIABLE_END,
        "Variable"
      )
    ),
  };
}

const numericClasses = new Set([
  "double",
  "single",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "logical",
]);

function variableMetadata({ name, entry, value }) {
  const dimensions = Array.isArray(entry?.size)
    ? entry.size.map(Number)
    : [1, 1];
  const rows = Number.isFinite(dimensions[0]) ? dimensions[0] : 1;
  const cols = Number.isFinite(dimensions[1]) ? dimensions[1] : 1;
  const className = String(entry?.class ?? "unknown");
  const twoDimensional = dimensions.length <= 2;
  const plain = !entry?.sparse && !entry?.complex && twoDimensional;
  let kind = "text";
  let editable = false;
  if (className === "char" && plain) {
    kind = "char";
    editable = true;
  } else if (className === "string" && plain) {
    kind = "string";
    editable = true;
  } else if (numericClasses.has(className) && plain) {
    kind = "matrix";
    editable = true;
  } else if (className === "struct" && plain) {
    kind = "struct";
  } else if (className === "cell" && plain) {
    kind = "cell";
  }
  const structValues =
    kind === "struct" ? (Array.isArray(value) ? value : [value]) : [];
  const fields =
    kind === "struct" && structValues[0] && typeof structValues[0] === "object"
      ? Object.keys(structValues[0])
      : [];
  const gridRows = kind === "struct" ? rows * cols : kind === "char" ? 1 : rows;
  const gridCols =
    kind === "struct" ? fields.length : kind === "char" ? 1 : cols;
  return {
    name,
    className,
    rows: gridRows,
    cols: gridCols,
    columns:
      kind === "struct"
        ? fields
        : Array.from({ length: gridCols }, (_, index) => String(index + 1)),
    editable,
    kind,
    ...(kind === "text"
      ? { text: typeof value === "string" ? value : JSON.stringify(value) }
      : {}),
  };
}

function summarizeNestedValue(value) {
  if (value === null || value === undefined) return "[]";
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const rows = Array.isArray(value[0]) ? value.length : 1;
    const cols = Array.isArray(value[0]) ? value[0].length : value.length;
    return `${rows}x${cols} value`;
  }
  if (typeof value === "object") return "1x1 struct";
  return String(value);
}

function variableCells(descriptor) {
  const metadata = variableMetadata(descriptor);
  const { value } = descriptor;
  if (metadata.kind === "char") return [[String(value ?? "")]];
  if (metadata.kind === "string") {
    const flat = Array.isArray(value) ? value.flat(Infinity) : [value];
    return Array.from({ length: metadata.rows }, (_, row) =>
      Array.from(
        { length: metadata.cols },
        (_, col) => flat[row + col * metadata.rows] ?? ""
      )
    );
  }
  if (metadata.kind === "struct") {
    const values = Array.isArray(value) ? value : [value];
    return values.map((element) =>
      metadata.columns.map((field) => summarizeNestedValue(element?.[field]))
    );
  }
  if (metadata.kind === "cell") {
    const values = Array.isArray(value) ? value : [value];
    return Array.from({ length: metadata.rows }, (_, row) =>
      Array.from({ length: metadata.cols }, (_, col) =>
        summarizeNestedValue(values[row + col * metadata.rows])
      )
    );
  }
  if (metadata.kind !== "matrix") return [[metadata.text ?? ""]];
  if (metadata.rows === 1 && metadata.cols === 1) return [[value]];
  if (Array.isArray(value) && Array.isArray(value[0])) return value;
  const flat = Array.isArray(value) ? value : [value];
  if (metadata.cols === 1) return flat.map((item) => [item]);
  return [flat];
}

async function openVariable(name) {
  return variableMetadata(await readVariable(name));
}

async function getVariableBlock(request) {
  const descriptor = await readVariable(request.name);
  const cells = variableCells(descriptor);
  const row0 = Math.max(0, Number(request.row0) || 0);
  const col0 = Math.max(0, Number(request.col0) || 0);
  const rows = Math.max(0, Number(request.rows) || 0);
  const cols = Math.max(0, Number(request.cols) || 0);
  return {
    row0,
    col0,
    cells: cells
      .slice(row0, row0 + rows)
      .map((row) => row.slice(col0, col0 + cols)),
  };
}

function characterExpression(value) {
  return nelsonCharacterExpression(String(value ?? ""));
}

function numericLiteral(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value === null) return "NaN";
  const number = Number(value);
  if (Number.isNaN(number)) return "NaN";
  if (number === Infinity) return "Inf";
  if (number === -Infinity) return "-Inf";
  return String(number);
}

function matrixExpression(values, render) {
  if (!Array.isArray(values) || values.length === 0) return "[]";
  return `[${values.map((row) => row.map(render).join(", ")).join("; ")}]`;
}

async function replaceVariable(nameValue, values) {
  const descriptor = await readVariable(nameValue);
  const metadata = variableMetadata(descriptor);
  if (!metadata.editable) throw new Error(`Cannot edit '${descriptor.name}'.`);
  let expression;
  if (metadata.kind === "char") {
    expression = characterExpression(values?.[0]?.[0] ?? "");
  } else if (metadata.kind === "string") {
    expression = matrixExpression(
      values,
      (value) => `string(${characterExpression(value)})`
    );
  } else {
    expression = matrixExpression(values, numericLiteral);
    if (metadata.className !== "double" && metadata.className !== "logical") {
      expression = `${metadata.className}(${expression})`;
    }
    if (metadata.className === "logical") expression = `logical(${expression})`;
  }
  await evaluateRaw(`${descriptor.name} = ${expression};`);
  return { ok: true };
}

function nestedAssignmentTarget(descriptor, kind, row, col) {
  const metadata = variableMetadata(descriptor);
  if (metadata.kind !== kind || row >= metadata.rows || col >= metadata.cols) {
    throw new Error(`Invalid nested cell for '${descriptor.name}'.`);
  }
  if (kind === "cell") return `${descriptor.name}{${row + 1}, ${col + 1}}`;
  const field = metadata.columns[col];
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) {
    throw new Error(`Unsupported struct field: ${field}`);
  }
  return `${descriptor.name}(${row + 1}).${field}`;
}

async function setNestedVariable(request) {
  const descriptor = await readVariable(request.name);
  const kind = String(request.kind);
  const row = Number(request.row);
  const col = Number(request.col);
  const target = nestedAssignmentTarget(descriptor, kind, row, col);
  const text = String(request.value ?? "");
  const parsed = Number.parseFloat(text);
  const numeric = Number.isNaN(parsed) ? "0" : numericLiteral(parsed);
  const character = characterExpression(text);
  await evaluateRaw(
    [
      `nelsonWasmNestedValue = ${target};`,
      "if ischar(nelsonWasmNestedValue)",
      `  ${target} = ${character};`,
      "elseif isstring(nelsonWasmNestedValue)",
      `  ${target} = string(${character});`,
      "elseif isnumeric(nelsonWasmNestedValue) || islogical(nelsonWasmNestedValue)",
      `  ${target} = feval(class(nelsonWasmNestedValue), ${numeric});`,
      "else",
      "  error('Nelson:web_gui:unsupportedNestedEdit', " +
        "'only scalar numeric, char, and string cells are editable');",
      "end",
      "clear nelsonWasmNestedValue;",
    ].join("\n")
  );
  return { ok: true };
}

async function setFigureView(
  handle,
  axesHandle,
  azimuth,
  elevation,
  compactView = false
) {
  const figureHandle = Number(handle);
  const targetAxesHandle = Number(axesHandle);
  const az = Number(azimuth);
  const el = Number(elevation);
  if (!Number.isSafeInteger(figureHandle) || figureHandle < 0) {
    throw new Error("Invalid WebAssembly figure handle");
  }
  if (!Number.isSafeInteger(targetAxesHandle) || targetAxesHandle < 0) {
    throw new Error("Invalid WebAssembly axes handle");
  }
  if (!Number.isFinite(az) || !Number.isFinite(el)) {
    throw new Error("Invalid WebAssembly figure view");
  }
  // Keep view updates on the same generic Nelson action path as zoom, pan,
  // and rotation.  Calling the axes-qualified display-list overload directly
  // is not safe while visible axes decorations are being refreshed: that
  // overload can receive a transient handle array and raise
  // conversionNotSupported.  The figure action built-in centralises the visible
  // versus retained (compact) rendering decision in one place.
  const request = {
    action: "view",
    axesHandle: targetAxesHandle,
    azimuth: az,
    elevation: el,
    compactView: compactView === true,
    softwareFallback: false,
  };
  const code = [
    `disp(['${FIGURE_ACTION_BEGIN}', ${figureNames.figureAction}(${figureHandle}, ${nelsonCharacterExpression(
      JSON.stringify(request)
    )}, true), '${FIGURE_ACTION_END}']);`,
  ].join("\n");
  const result = await evaluateRaw(code);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || "Figure view update failed");
  }
  const action = JSON.parse(
    extractMarkedResult(
      result.stdout,
      FIGURE_ACTION_BEGIN,
      FIGURE_ACTION_END,
      "Figure view update"
    )
  );
  if (!action.displayList) throw new Error("Updated figure frame is missing");
  return { ...action.displayList, handle: figureHandle };
}

async function evaluateFigureAction(statement, resultExpression) {
  const code = [
    statement,
    `nelsonWasmFigureActionResult = ${resultExpression};`,
    `disp(['${FIGURE_ACTION_BEGIN}', jsonencode(nelsonWasmFigureActionResult), '${FIGURE_ACTION_END}']);`,
    "clear nelsonWasmFigureActionResult nelsonWasmFigureActionOk nelsonWasmFigureMotion;",
  ].join("\n");
  const result = await evaluateRaw(evaluationCodeWithFigures(code, figureNames));
  const extracted = extractFigureFrames(result.stdout);
  return {
    ...JSON.parse(
      extractMarkedResult(
        extracted.stdout,
        FIGURE_ACTION_BEGIN,
        FIGURE_ACTION_END,
        "Figure action"
      )
    ),
    figures: extracted.figures,
    figureList: extracted.figureList,
  };
}

async function setFigureSize(handle, width, height) {
  return evaluateFigureAction(
    `nelsonWasmFigureActionOk = ${figureNames.figureSize}(${Number(handle)}, ${Number(
      width
    )}, ${Number(height)}); ${figureNames.flushCallbacks}();`,
    "struct('ok', nelsonWasmFigureActionOk)"
  );
}

async function figureAction(handle, request) {
  const compactView = request?.compactView === true;
  const code = `disp(['${FIGURE_ACTION_BEGIN}', ${figureNames.figureAction}(${Number(
    handle
  )}, ${nelsonCharacterExpression(JSON.stringify(request))}, ${compactView ? "false" : "true"}), '${FIGURE_ACTION_END}']);`;
  const result = await evaluateRaw(code);
  if (result.exitCode !== 0)
    throw new Error(result.stderr || "Figure action failed");
  return JSON.parse(
    extractMarkedResult(
      result.stdout,
      FIGURE_ACTION_BEGIN,
      FIGURE_ACTION_END,
      "Figure action"
    )
  );
}

async function panFigure(handle, dxFrac, dyFrac) {
  return evaluateFigureAction(
    `nelsonWasmFigureActionOk = ${figureNames.figurePan}(${Number(handle)}, ${Number(
      dxFrac
    )}, ${Number(dyFrac)});`,
    "struct('ok', nelsonWasmFigureActionOk)"
  );
}

async function closeFigure(handle) {
  return evaluateFigureAction(
    `nelsonWasmFigureActionOk = ${figureNames.figureClose}(${Number(handle)});`,
    "struct('ok', nelsonWasmFigureActionOk)"
  );
}

async function sendFigureKeyEvent(request) {
  const logical = (value) => (value ? "true" : "false");
  const args = [
    Number(request.handle),
    logical(request.pressed),
    nelsonCharacterExpression(request.character),
    nelsonCharacterExpression(request.key),
    logical(request.shift),
    logical(request.control),
    logical(request.alt),
    logical(request.meta),
  ].join(", ");
  return evaluateFigureAction(
    `nelsonWasmFigureActionOk = ${figureNames.figureKeyEvent}(${args}); ${figureNames.flushCallbacks}();`,
    "struct('ok', nelsonWasmFigureActionOk)"
  );
}

async function sendFigureMouseEvent(request) {
  // the button, modifiers and click count arrive as the figure SelectionType, the wheel
  // as notches
  const gesture =
    request.action === "scroll"
      ? `struct('VerticalScrollCount', ${Number(
          request.verticalScrollCount ?? 0
        )}, 'HorizontalScrollCount', ${Number(request.horizontalScrollCount ?? 0)})`
      : nelsonCharacterExpression(request.selectionType ?? "normal");
  return evaluateFigureAction(
    `[nelsonWasmFigureActionOk, nelsonWasmFigureMotion] = ${figureNames.figureMouseEvent}(${Number(
      request.handle
    )}, ${nelsonCharacterExpression(request.action)}, [${Number(
      request.x
    )} ${Number(request.y)}], 'web', ${gesture}); ${figureNames.flushCallbacks}();`,
    "struct('ok', nelsonWasmFigureActionOk, 'motion', nelsonWasmFigureMotion)"
  );
}

async function sendUIControlAction(request) {
  return evaluateFigureAction(
    `nelsonWasmFigureActionOk = ${figureNames.uicontrolAction}(${Number(
      request.handle
    )}, ${Number(request.value)}, ${nelsonCharacterExpression(request.text)}); ${figureNames.flushCallbacks}();`,
    "struct('ok', nelsonWasmFigureActionOk)"
  );
}

async function pullUiHtml(handle) {
  const result = await evaluateRaw(
    `disp(['${UIHTML_BEGIN}', char(10), __web_uihtml_pull__(${handle}), char(10), '${UIHTML_END}']);`
  );
  return JSON.parse(
    extractMarkedResult(result.stdout, `${UIHTML_BEGIN}\n`, `\n${UIHTML_END}`, "uihtml")
  );
}

function desktopCodeAnalyzerDiagnostics(diagnostics) {
  return diagnostics
    .filter((diagnostic) => !diagnostic.suppressed)
    .map((diagnostic) => ({
      severity: diagnostic.severity,
      message: diagnostic.message,
      ruleName: diagnostic.ruleName,
      checkId: diagnostic.id,
      category: diagnostic.category,
      helpUri: diagnostic.helpUri,
      lineStart: diagnostic.range?.startLine ?? diagnostic.line ?? 0,
      lineEnd: diagnostic.range?.endLine ?? diagnostic.line ?? 0,
      columnStart: diagnostic.range?.startColumn ?? diagnostic.column ?? 0,
      columnEnd: diagnostic.range?.endColumn ?? diagnostic.column ?? 0,
      fixes: (diagnostic.fixes || []).map((fix) => ({
        title: fix.title,
        safe: fix.safe,
        edits: (fix.edits || []).map((edit) => ({
          lineStart: edit.range?.startLine ?? 0,
          lineEnd: edit.range?.endLine ?? 0,
          columnStart: edit.range?.startColumn ?? 0,
          columnEnd: edit.range?.endColumn ?? 0,
          replacementText: edit.replacementText,
        })),
      })),
    }));
}

async function writeVirtualFile(path, data) {
  const normalized = normalizeVirtualPath(path);
  const bytes =
    typeof data === "string"
      ? new TextEncoder().encode(data)
      : new Uint8Array(data);
  virtualFiles.set(normalized, bytes);
  addParentDirectories(normalized);
  writeDialogModuleFile(normalized, bytes);
  await persistVirtualFiles();
  return { path: normalized, bytes: bytes.byteLength };
}

async function writeVirtualFiles(files) {
  if (!Array.isArray(files))
    throw new Error("Virtual file batch must be an array");
  let bytesWritten = 0;
  const written = [];
  for (const entry of files) {
    const normalized = normalizeVirtualPath(entry.path);
    const bytes =
      typeof entry.data === "string"
        ? new TextEncoder().encode(entry.data)
        : new Uint8Array(entry.data);
    virtualFiles.set(normalized, bytes);
    addParentDirectories(normalized);
    writeDialogModuleFile(normalized, bytes);
    bytesWritten += bytes.byteLength;
    written.push({ path: normalized, bytes: bytes.byteLength });
  }
  await persistVirtualFiles();
  return { files: written.length, bytes: bytesWritten, written };
}

async function createVirtualDirectory(path) {
  const normalized = normalizeVirtualPath(path);
  if (virtualFiles.has(normalized) || virtualDirectories.has(normalized)) {
    throw new Error(`Virtual path already exists: ${normalized}`);
  }
  addParentDirectories(normalized);
  virtualDirectories.add(normalized);
  await persistVirtualFiles();
  return { ok: true, path: normalized };
}

function virtualPathExists(path) {
  return virtualFiles.has(path) || virtualDirectories.has(path);
}

async function renameVirtualPath(fromValue, toValue) {
  const from = normalizeVirtualPath(fromValue);
  const to = normalizeVirtualPath(toValue);
  if (!virtualPathExists(from))
    throw new Error(`Virtual path does not exist: ${from}`);
  if (virtualPathExists(to))
    throw new Error(`Virtual path already exists: ${to}`);
  if (to.startsWith(`${from}/`))
    throw new Error("Cannot move a directory inside itself");
  if (virtualFiles.has(from)) {
    const data = virtualFiles.get(from);
    virtualFiles.delete(from);
    virtualFiles.set(to, data);
  } else {
    const movedFiles = [...virtualFiles.entries()].filter(([path]) =>
      path.startsWith(`${from}/`)
    );
    const movedDirectories = [...virtualDirectories].filter(
      (path) => path === from || path.startsWith(`${from}/`)
    );
    for (const [path] of movedFiles) virtualFiles.delete(path);
    for (const path of movedDirectories) virtualDirectories.delete(path);
    for (const [path, data] of movedFiles) {
      virtualFiles.set(`${to}${path.slice(from.length)}`, data);
    }
    for (const path of movedDirectories) {
      virtualDirectories.add(`${to}${path.slice(from.length)}`);
    }
  }
  addParentDirectories(to);
  await persistVirtualFiles();
  return { ok: true, path: to };
}

async function deleteVirtualPath(pathValue) {
  const path = normalizeVirtualPath(pathValue);
  let removed = virtualFiles.delete(path);
  for (const file of [...virtualFiles.keys()]) {
    if (file.startsWith(`${path}/`)) {
      virtualFiles.delete(file);
      removed = true;
    }
  }
  for (const directory of [...virtualDirectories]) {
    if (directory === path || directory.startsWith(`${path}/`)) {
      virtualDirectories.delete(directory);
      removed = true;
    }
  }
  if (!removed) throw new Error(`Virtual path does not exist: ${path}`);
  await persistVirtualFiles();
  return { ok: true };
}

async function readVirtualFile(path) {
  const normalized = normalizeReadablePath(path);
  const data = virtualFiles.get(normalized);
  if (data) return { path: normalized, data };
  if (
    normalized.startsWith("/modules/") ||
    normalized.startsWith("/user-modules/")
  ) {
    const instance = await runner?.initialize();
    try {
      const moduleData = instance?.FS?.readFile(normalized);
      if (moduleData)
        return { path: normalized, data: new Uint8Array(moduleData) };
    } catch {
      // Fall through to the explicit virtual-file error below.
    }
  }
  throw new Error(`Virtual file does not exist: ${normalized}`);
}

self.addEventListener("message", async (event) => {
  const request = event.data || {};
  if (request.version !== PROTOCOL_VERSION || !Number.isInteger(request.id)) {
    return;
  }

  try {
    validateWorkerRequest(request);
    let result;
    switch (request.type) {
      case "init":
        result = await initialize(
          String(request.moduleUrl),
          request.dataUrl,
          request.wasmBinary,
          request.runtimeCapabilities,
          request.nflowCancelBuffer,
          request.commandBuffer,
          request.nflowEventBuffer
        );
        break;
      case "evaluate":
        {
          const outputBatcher = createTextOutputBatcher((text) =>
            self.postMessage({
              version: PROTOCOL_VERSION,
              event: "output",
              id: request.id,
              output: { stream: "stdout", text },
            })
          );
          try {
            result = await evaluate(String(request.code ?? ""), {
              stdout: (text) => outputBatcher.push(text),
              clipboardImage: (pngBase64) => publishClipboardImage(pngBase64, request.id),
              clear: () => {
                outputBatcher.flush();
                self.postMessage({
                  version: PROTOCOL_VERSION,
                  event: "output",
                  id: request.id,
                  output: { stream: "control", clear: true },
                });
              },
              html: (html) => {
                outputBatcher.flush();
                self.postMessage({
                  version: PROTOCOL_VERSION,
                  event: "output",
                  id: request.id,
                  output: { stream: "control", html: String(html) },
                });
              },
              expandable: (id, text) => {
                outputBatcher.flush();
                self.postMessage({
                  version: PROTOCOL_VERSION,
                  event: "output",
                  id: request.id,
                  output: {
                    stream: "control",
                    expandable: { id: Number(id), text: String(text) },
                  },
                });
              },
            });
          } finally {
            outputBatcher.flush();
          }
        }
        break;
      case "input.reply": {
        const resolve = pendingInputRequests.get(request.inputId);
        pendingInputRequests.delete(request.inputId);
        resolve?.(String(request.value ?? ""));
        result = { ok: true };
        break;
      }
      case "dialog.reply": {
        const resolve = pendingDialogRequests.get(request.dialogId);
        pendingDialogRequests.delete(request.dialogId);
        resolve?.(request.reply ?? null);
        result = { ok: true };
        break;
      }
      case "nflow.fmu.register":
        await fmuRegistry.register(request.model);
        result = { success: true };
        break;
      case "nflow.simulate":
        // Start from a clean live-event baseline: only interactions that happen
        // during this run should be applied.
        nflowEventLastSeq = 0;
        nflowCallbackLastSeq = 0;
        result = await simulateNFlow(evaluateRaw, extractMarkedResult, String(request.diagramJson ?? "{}"));
        break;
      case "file.write":
        result = await writeVirtualFile(request.path, request.data);
        break;
      case "file.writeBatch":
        result = await writeVirtualFiles(request.files);
        break;
      case "file.read":
        result = await readVirtualFile(request.path);
        break;
      case "file.list":
        result = [...virtualFiles.keys()].sort();
        break;
      case "directory.list":
        result = [...virtualDirectories].sort();
        break;
      case "file.mkdir":
        result = await createVirtualDirectory(request.path);
        break;
      case "file.rename":
        result = await renameVirtualPath(request.from, request.to);
        break;
      case "file.delete":
        result = await deleteVirtualPath(request.path);
        break;
      case "workspace.list":
        result = await listWorkspace();
        break;
      case "variable.open":
        result = await openVariable(request.name);
        break;
      case "variable.block":
        result = await getVariableBlock(request);
        break;
      case "variable.replace":
        result = await replaceVariable(request.name, request.values);
        break;
      case "variable.setNested":
        result = await setNestedVariable(request);
        break;
      case "completion.request":
        result = await complete(String(request.line ?? ""));
        break;
      case "code.analyze":
        result = {
          diagnostics: desktopCodeAnalyzerDiagnostics(
            await runner.analyzeCode(request.path, request.source)
          ),
        };
        break;
      case "debugger.state":
        result = await runner.debuggerState();
        break;
      case "debugger.getBreakpoints":
        result = await runner.debuggerGetBreakpoints(
          String(request.file ?? "")
        );
        break;
      case "debugger.toggleBreakpoint":
        result = await runner.debuggerToggleBreakpoint(
          String(request.file ?? ""),
          Number(request.line) || 0
        );
        break;
      case "debugger.rpc":
        result = await runner.debuggerRpc(
          String(request.method ?? ""),
          request.params ?? {}
        );
        break;
      case "figure.action":
        result = await figureAction(request.handle, request.request);
        break;
      case "figure.setView":
        result = await setFigureView(
          Number(request.handle),
          Number(request.axesHandle ?? 0),
          Number(request.azimuth),
          Number(request.elevation),
          Boolean(request.compactView)
        );
        break;
      case "figure.setSize":
        result = await setFigureSize(
          Number(request.handle),
          Number(request.width),
          Number(request.height)
        );
        break;
      case "figure.pan":
        result = await panFigure(
          Number(request.handle),
          Number(request.dxFrac),
          Number(request.dyFrac)
        );
        break;
      case "figure.close":
        result = await closeFigure(Number(request.handle));
        break;
      case "figure.clearCurrent":
        result = await runner.clearCurrentFigure();
        break;
      case "figure.getImage":
        result = {
          handle: request.handle,
          image: `data:image/png;base64,${await runner.renderFigurePng(
            request.handle
          )}`,
        };
        break;
      case "figure.saveAs": {
        const path = normalizeVirtualPath(request.path);
        result = await runner.saveFigure(request.handle, path, {
          beforeRun: populateVirtualFiles,
          afterRun: collectVirtualFiles,
        });
        break;
      }
      case "figure.keyEvent":
        result = await sendFigureKeyEvent(request);
        break;
      case "figure.mouseEvent":
        result = await sendFigureMouseEvent(request);
        break;
      case "uicontrol.action":
        result = await sendUIControlAction(request);
        break;
      case "uihtml.pull":
        result = await pullUiHtml(request.handle);
        break;
      case "reset":
        virtualFiles.clear();
        virtualDirectories.clear();
        if (workspaceStore.available) {
          try {
            await workspaceStore.clear();
          } catch (error) {
            disableWorkspacePersistence(error);
          }
        }
        await runner.reset();
        result = { reset: true };
        break;
      default:
        throw new Error(`Unsupported Nelson Worker request: ${request.type}`);
    }
    reply(request.id, true, result);
  } catch (error) {
    reply(request.id, false, workerErrorMessage(error));
  }
});

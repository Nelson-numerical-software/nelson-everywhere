// Copyright (c) 2026-present Allan CORNET (Nelson)
// SPDX-License-Identifier: LGPL-3.0-or-later

export const FIGURE_BEGIN = "__NELSON_FIGURE_BEGIN__";
export const FIGURE_END = "__NELSON_FIGURE_END__";
export const FIGURE_LIST_BEGIN = "__NELSON_FIGURE_LIST_BEGIN__";
export const FIGURE_LIST_END = "__NELSON_FIGURE_LIST_END__";
export const UI_ACTION_BEGIN = "__NELSON_UI_ACTION_BEGIN__";
export const UI_ACTION_END = "__NELSON_UI_ACTION_END__";
export const WORKER_LIMITS = Object.freeze({
  maxNflowJsonBytes: 8 * 1024 * 1024,
  maxSourceBytes: 4 * 1024 * 1024,
  maxVariableBlockCells: 1_000_000,
  maxVirtualFileBytes: 32 * 1024 * 1024,
  maxWasmBytes: 128 * 1024 * 1024,
});

export function createTextOutputBatcher(send, options = {}) {
  const maxChars =
    Number(options.maxChars) > 0 ? Number(options.maxChars) : 8192;
  const intervalMs =
    Number(options.intervalMs) >= 0 ? Number(options.intervalMs) : 33;
  const now =
    typeof options.now === "function"
      ? options.now
      : () =>
          typeof performance !== "undefined" &&
          typeof performance.now === "function"
            ? performance.now()
            : Date.now();
  let buffer = "";
  let lastFlush = 0;

  const flush = () => {
    if (!buffer) return;
    const text = buffer;
    buffer = "";
    lastFlush = now();
    send(text);
  };

  return {
    push(value) {
      if (value === undefined || value === null || value === "") return;
      buffer += String(value);
      const elapsed = now() - lastFlush;
      if (buffer.length >= maxChars || elapsed >= intervalMs) {
        flush();
      }
    },
    flush,
  };
}

export function versionedSiblingUrl(path, baseHref) {
  const base = new URL(baseHref);
  const url = new URL(path, base);
  const buildId = base.searchParams.get("build");
  if (buildId && url.origin === base.origin && !url.searchParams.has("build")) {
    url.searchParams.set("build", buildId);
  }
  return url.href;
}

const REQUEST_TYPES = new Set([
  "code.analyze",
  "completion.request",
  "evaluate",
  "debugger.getBreakpoints",
  "debugger.rpc",
  "debugger.state",
  "debugger.toggleBreakpoint",
  "figure.close",
  "figure.clearCurrent",
  "figure.getImage",
  "figure.keyEvent",
  "figure.mouseEvent",
  "figure.pan",
  "figure.saveAs",
  "figure.setSize",
  "figure.setView",
  "figure.action",
  "file.list",
  "file.read",
  "file.delete",
  "file.mkdir",
  "file.rename",
  "directory.list",
  "file.write",
  "file.writeBatch",
  "dialog.reply",
  "init",
  "input.reply",
  "nflow.simulate",
  "nflow.fmu.register",
  "reset",
  "variable.block",
  "variable.setNested",
  "variable.open",
  "variable.replace",
  "uicontrol.action",
  "uihtml.pull",
  "workspace.list",
]);

const CAPABILITY_FEATURES = [
  "blas",
  "controlSystem",
  "lapack",
  "nflow",
  "odeSolvers",
  "packageManager",
  "plots",
  "slicot",
  "virtualFilesystem",
  "worker",
];

export function validateRuntimeCapabilityManifest(manifest) {
  const stringArray = (value) =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");
  if (
    !manifest ||
    manifest.formatVersion !== 1 ||
    manifest.runtime !== "webassembly" ||
    typeof manifest.profile !== "string" ||
    !stringArray(manifest.modules) ||
    !stringArray(manifest.capabilities) ||
    !stringArray(manifest.unavailable) ||
    CAPABILITY_FEATURES.some(
      (name) => typeof manifest.features?.[name] !== "boolean"
    ) ||
    Object.entries(WORKER_LIMITS).some(
      ([name, value]) => manifest.limits?.[name] !== value
    )
  ) {
    throw new Error("Invalid WebAssembly capability manifest");
  }
  return manifest;
}

function utf8Bytes(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function binaryBytes(value) {
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  return -1;
}

function assertStringByteLimit(value, limit, label) {
  if (typeof value !== "string") throw new Error(`${label} must be text`);
  if (utf8Bytes(value) > limit) {
    throw new Error(`${label} exceeds the ${limit}-byte WebAssembly limit`);
  }
}

function matrixCellCount(value) {
  if (!Array.isArray(value)) return -1;
  return value.reduce(
    (count, row) => count + (Array.isArray(row) ? row.length : 0),
    0
  );
}

export function validateWorkerRequest(request) {
  if (!request || typeof request !== "object") {
    throw new Error("Nelson Worker request must be an object");
  }
  if (!REQUEST_TYPES.has(request.type)) {
    throw new Error(
      `Unsupported Nelson Worker request: ${String(request.type)}`
    );
  }
  switch (request.type) {
    case "uihtml.pull":
      if (!Number.isSafeInteger(request.handle) || request.handle < 0) {
        throw new Error("Invalid WebAssembly uihtml handle");
      }
      break;
    case "init": {
      if (
        typeof request.moduleUrl !== "string" ||
        (request.dataUrl !== undefined && typeof request.dataUrl !== "string") ||
        !request.runtimeCapabilities
      ) {
        throw new Error("WebAssembly initialization payload is incomplete");
      }
      if (request.wasmBinary !== undefined) {
        const bytes = binaryBytes(request.wasmBinary);
        if (bytes < 0 || bytes > WORKER_LIMITS.maxWasmBytes) {
          throw new Error(
            `WebAssembly binary exceeds the ${WORKER_LIMITS.maxWasmBytes}-byte limit`
          );
        }
      }
      if (
        request.nflowCancelBuffer !== undefined &&
        (typeof SharedArrayBuffer !== "function" ||
          !(request.nflowCancelBuffer instanceof SharedArrayBuffer) ||
          request.nflowCancelBuffer.byteLength < Int32Array.BYTES_PER_ELEMENT)
      ) {
        throw new Error("Invalid NFlow cooperative cancellation buffer");
      }
      if (
        request.commandBuffer !== undefined &&
        (typeof SharedArrayBuffer !== "function" ||
          !(request.commandBuffer instanceof SharedArrayBuffer) ||
          request.commandBuffer.byteLength <= Int32Array.BYTES_PER_ELEMENT * 2)
      ) {
        throw new Error("Invalid cooperative command buffer");
      }
      break;
    }
    case "evaluate":
      assertStringByteLimit(
        request.code,
        WORKER_LIMITS.maxSourceBytes,
        "Source code"
      );
      break;
    case "dialog.reply":
      if (!Number.isSafeInteger(request.dialogId) || request.dialogId < 1) {
        throw new Error("Invalid WebAssembly dialog request id");
      }
      if (
        request.reply !== null &&
        (typeof request.reply !== "object" || Array.isArray(request.reply))
      ) {
        throw new Error("Invalid WebAssembly dialog reply");
      }
      assertStringByteLimit(
        JSON.stringify(request.reply),
        WORKER_LIMITS.maxSourceBytes,
        "Dialog reply"
      );
      break;
    case "input.reply":
      if (!Number.isSafeInteger(request.inputId) || request.inputId < 1) {
        throw new Error("Invalid WebAssembly input request id");
      }
      assertStringByteLimit(
        request.value,
        WORKER_LIMITS.maxSourceBytes,
        "Input response"
      );
      break;
    case "completion.request":
      assertStringByteLimit(
        request.line,
        WORKER_LIMITS.maxSourceBytes,
        "Completion input"
      );
      break;
    case "code.analyze":
      assertStringByteLimit(
        request.path,
        WORKER_LIMITS.maxSourceBytes,
        "Code analyzer path"
      );
      assertStringByteLimit(
        request.source,
        WORKER_LIMITS.maxSourceBytes,
        "Code analyzer source"
      );
      break;
    case "debugger.getBreakpoints":
      assertStringByteLimit(
        request.file,
        WORKER_LIMITS.maxSourceBytes,
        "Debugger source path"
      );
      break;
    case "debugger.state":
      break;
    case "debugger.toggleBreakpoint":
      assertStringByteLimit(
        request.file,
        WORKER_LIMITS.maxSourceBytes,
        "Debugger source path"
      );
      if (!Number.isSafeInteger(request.line) || request.line < 1) {
        throw new Error("Invalid debugger breakpoint line");
      }
      break;
    case "debugger.rpc":
      if (
        typeof request.method !== "string" ||
        !/^[A-Za-z]{1,64}$/.test(request.method)
      ) {
        throw new Error("Invalid debugger method");
      }
      if (
        !request.params ||
        typeof request.params !== "object" ||
        Array.isArray(request.params)
      ) {
        throw new Error("Invalid debugger parameters");
      }
      assertStringByteLimit(
        JSON.stringify(request.params),
        WORKER_LIMITS.maxSourceBytes,
        "Debugger parameters"
      );
      break;
    case "figure.action": {
      if (
        !Number.isSafeInteger(request.handle) ||
        request.handle < 0 ||
        !request.request ||
        typeof request.request !== "object" ||
        Array.isArray(request.request) ||
        typeof request.request.action !== "string" ||
        JSON.stringify(request.request).length > 65536
      ) {
        throw new Error("Invalid WebAssembly figure action");
      }
      break;
    }
    case "figure.clearCurrent":
      break;
    case "figure.close":
    case "figure.getImage":
    case "figure.setView": {
      if (!Number.isSafeInteger(request.handle) || request.handle < 0) {
        throw new Error("Invalid WebAssembly figure handle");
      }
      break;
    }
    case "figure.setSize": {
      if (
        !Number.isSafeInteger(request.handle) ||
        request.handle < 0 ||
        !Number.isSafeInteger(request.width) ||
        !Number.isSafeInteger(request.height) ||
        request.width <= 0 ||
        request.height <= 0
      ) {
        throw new Error("Invalid WebAssembly figure size");
      }
      break;
    }
    case "figure.pan": {
      if (
        !Number.isSafeInteger(request.handle) ||
        request.handle < 0 ||
        !Number.isFinite(request.dxFrac) ||
        !Number.isFinite(request.dyFrac)
      ) {
        throw new Error("Invalid WebAssembly figure pan");
      }
      break;
    }
    case "figure.saveAs": {
      if (!Number.isSafeInteger(request.handle) || request.handle < 0) {
        throw new Error("Invalid WebAssembly figure handle");
      }
      assertStringByteLimit(
        request.path,
        WORKER_LIMITS.maxSourceBytes,
        "Figure export path"
      );
      break;
    }
    case "figure.keyEvent": {
      if (
        !Number.isSafeInteger(request.handle) ||
        request.handle < 0 ||
        typeof request.pressed !== "boolean" ||
        typeof request.character !== "string" ||
        typeof request.key !== "string" ||
        typeof request.shift !== "boolean" ||
        typeof request.control !== "boolean" ||
        typeof request.alt !== "boolean" ||
        typeof request.meta !== "boolean"
      ) {
        throw new Error("Invalid WebAssembly figure key event");
      }
      break;
    }
    case "figure.mouseEvent": {
      if (
        !Number.isSafeInteger(request.handle) ||
        request.handle < 0 ||
        !["press", "motion", "release", "scroll"].includes(request.action) ||
        !Number.isFinite(request.x) ||
        !Number.isFinite(request.y) ||
        (request.verticalScrollCount !== undefined &&
          !Number.isFinite(request.verticalScrollCount)) ||
        (request.horizontalScrollCount !== undefined &&
          !Number.isFinite(request.horizontalScrollCount)) ||
        (request.selectionType !== undefined &&
          !["normal", "extend", "alt", "open"].includes(request.selectionType))
      ) {
        throw new Error("Invalid WebAssembly figure mouse event");
      }
      break;
    }
    case "uicontrol.action": {
      if (
        !Number.isSafeInteger(request.handle) ||
        request.handle < 0 ||
        !Number.isFinite(request.value) ||
        typeof request.text !== "string"
      ) {
        throw new Error("Invalid WebAssembly UI control action");
      }
      break;
    }
    case "nflow.simulate":
      assertStringByteLimit(
        request.diagramJson,
        WORKER_LIMITS.maxNflowJsonBytes,
        "NFlow model"
      );
      break;
    case "nflow.fmu.register": {
      const model = request.model;
      if (!model || typeof model.path !== "string" || !model.path.startsWith("/workspace/fmus/")) throw new Error("Invalid FMU model path");
      assertStringByteLimit(model.source, WORKER_LIMITS.maxNflowJsonBytes, "FMU bindings");
      if (!Array.isArray(model.files) || model.files.length > 64) throw new Error("Invalid FMU modules");
      let bytes = 0;
      for (const file of model.files) {
        if (!Array.isArray(file) || typeof file[0] !== "string" || binaryBytes(file[1]) < 0) throw new Error("Invalid FMU module");
        bytes += binaryBytes(file[1]);
      }
      if (bytes > WORKER_LIMITS.maxWasmBytes) throw new Error("FMU modules exceed size limit");
      break;
    }
    case "file.write": {
      const bytes = binaryBytes(request.data);
      if (bytes < 0) throw new Error("Virtual file data must be binary");
      if (bytes > WORKER_LIMITS.maxVirtualFileBytes) {
        throw new Error(
          `Virtual file exceeds the ${WORKER_LIMITS.maxVirtualFileBytes}-byte limit`
        );
      }
      break;
    }
    case "file.writeBatch": {
      if (!Array.isArray(request.files)) {
        throw new Error("Virtual file batch must be an array");
      }
      for (const entry of request.files) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new Error("Virtual file batch entry must be an object");
        }
        const bytes = binaryBytes(entry.data);
        if (bytes < 0) throw new Error("Virtual file data must be binary");
        if (bytes > WORKER_LIMITS.maxVirtualFileBytes) {
          throw new Error(
            `Virtual file exceeds the ${WORKER_LIMITS.maxVirtualFileBytes}-byte limit`
          );
        }
      }
      break;
    }
    case "file.read":
    case "file.delete":
    case "file.mkdir": {
      assertStringByteLimit(
        request.path,
        WORKER_LIMITS.maxSourceBytes,
        "Virtual path"
      );
      break;
    }
    case "file.rename": {
      assertStringByteLimit(
        request.from,
        WORKER_LIMITS.maxSourceBytes,
        "Source virtual path"
      );
      assertStringByteLimit(
        request.to,
        WORKER_LIMITS.maxSourceBytes,
        "Target virtual path"
      );
      break;
    }
    case "variable.block": {
      const rows = Number(request.rows);
      const cols = Number(request.cols);
      if (
        !Number.isSafeInteger(rows) ||
        !Number.isSafeInteger(cols) ||
        rows < 0 ||
        cols < 0 ||
        rows * cols > WORKER_LIMITS.maxVariableBlockCells
      ) {
        throw new Error("Variable block exceeds the WebAssembly cell limit");
      }
      break;
    }
    case "variable.replace": {
      const cells = matrixCellCount(request.values);
      if (cells < 0 || cells > WORKER_LIMITS.maxVariableBlockCells) {
        throw new Error(
          "Variable replacement exceeds the WebAssembly cell limit"
        );
      }
      break;
    }
    case "variable.setNested": {
      if (
        !["struct", "cell"].includes(request.kind) ||
        !Number.isSafeInteger(request.row) ||
        !Number.isSafeInteger(request.col) ||
        request.row < 0 ||
        request.col < 0
      ) {
        throw new Error("Invalid nested WebAssembly variable cell");
      }
      assertStringByteLimit(
        request.value,
        WORKER_LIMITS.maxSourceBytes,
        "Nested variable value"
      );
      break;
    }
  }
  return request;
}

// The figure built-ins the worker calls. Nelson 2.1 keeps them in the
// nelson.graphics.internal package; earlier engines name them __name__.
export const FIGURE_BUILTIN_NAMES = Object.freeze({
  displayList: "nelson.graphics.internal.webDisplayList",
  figureList: "nelson.graphics.internal.webFigureList",
  figureAction: "nelson.graphics.internal.webFigureAction",
  figureSize: "nelson.graphics.internal.webFigureSize",
  figurePan: "nelson.graphics.internal.webFigurePan",
  figureClose: "nelson.graphics.internal.webFigureClose",
  figureKeyEvent: "nelson.graphics.internal.webFigureKeyEvent",
  figureMouseEvent: "nelson.graphics.internal.figureMouseEvent",
  uicontrolAction: "nelson.graphics.internal.webUicontrolAction",
  flushCallbacks: "nelson.graphics.internal.webFlushCallbacks",
});

export const LEGACY_FIGURE_BUILTIN_NAMES = Object.freeze({
  displayList: "__web_display_list__",
  figureList: "__web_figure_list__",
  figureAction: "__web_figure_action__",
  figureSize: "__web_figure_size__",
  figurePan: "__web_figure_pan__",
  figureClose: "__web_figure_close__",
  figureKeyEvent: "__web_figure_key_event__",
  figureMouseEvent: "__figure_mouse_event__",
  uicontrolAction: "__web_uicontrol_action__",
  flushCallbacks: "__web_flush_callbacks__",
});

// Run once by the worker: tells which of the two sets the engine has.
export function figureBuiltinNamesProbe() {
  const names = FIGURE_BUILTIN_NAMES;
  return `if isbuiltin('${names.displayList}'), disp('${names.displayList}'); end`;
}

export function figureBuiltinNamesFrom(stdout) {
  return String(stdout).includes(FIGURE_BUILTIN_NAMES.displayList)
    ? FIGURE_BUILTIN_NAMES
    : LEGACY_FIGURE_BUILTIN_NAMES;
}

export function evaluationCodeWithFigures(code, names = FIGURE_BUILTIN_NAMES) {
  return [
    String(code),
    `if isbuiltin('${names.displayList}')`,
    `  if exist('${names.figureList}', 'file')`,
    `    disp(['${FIGURE_LIST_BEGIN}', jsonencode(${names.figureList}()), '${FIGURE_LIST_END}']);`,
    "  end",
    "  nelsonWasmFigures = findall(0, 'Type', 'figure');",
    "  for nelsonWasmFigureIndex = 1:numel(nelsonWasmFigures)",
    `    nelsonWasmDisplayList = ${names.displayList}(nelsonWasmFigures(nelsonWasmFigureIndex));`,
    "    if ~isempty(nelsonWasmDisplayList)",
    `      disp(['${FIGURE_BEGIN}', nelsonWasmDisplayList, '${FIGURE_END}']);`,
    "    end",
    "  end",
    "  clear nelsonWasmFigures nelsonWasmFigureIndex nelsonWasmDisplayList;",
    "end",
  ].join("\n");
}

function characterCodes(value) {
  return [...String(value)]
    .map((character) => character.codePointAt(0))
    .join(" ");
}

export function nelsonCharacterExpression(value) {
  return `char([${characterCodes(value)}])`;
}

export function extractFigureFrames(stdout) {
  let figureList;
  const listStart = stdout.indexOf(FIGURE_LIST_BEGIN);
  if (listStart >= 0) {
    const end = stdout.indexOf(FIGURE_LIST_END, listStart);
    if (end < 0) throw new Error("Figure list end marker is missing");
    const parsed = JSON.parse(
      stdout.slice(listStart + FIGURE_LIST_BEGIN.length, end)
    );
    figureList = Array.isArray(parsed) ? parsed : [parsed];
    stdout =
      stdout.slice(0, listStart) + stdout.slice(end + FIGURE_LIST_END.length);
  }
  const figures = [];
  const visible = [];
  let offset = 0;
  while (offset < stdout.length) {
    const begin = stdout.indexOf(FIGURE_BEGIN, offset);
    if (begin < 0) {
      visible.push(stdout.slice(offset));
      break;
    }
    visible.push(stdout.slice(offset, begin));
    const payloadStart = begin + FIGURE_BEGIN.length;
    const end = stdout.indexOf(FIGURE_END, payloadStart);
    if (end < 0) throw new Error("Figure result end marker is missing");
    const displayList = JSON.parse(stdout.slice(payloadStart, end));
    const nativeHandle = Number(displayList?.figureHandle);
    figures.push({
      handle: Number.isSafeInteger(nativeHandle)
        ? nativeHandle
        : figures.length + 1,
      displayList,
    });
    offset = end + FIGURE_END.length;
  }
  return {
    stdout: visible
      .join("")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    figures,
    ...(figureList === undefined ? {} : { figureList }),
  };
}

export function extractUiActions(stdout) {
  const actions = [];
  const visible = [];
  let offset = 0;
  const isPlayAudioAction = (action) =>
    action?.type === "play-audio" &&
    Number.isFinite(action.sampleRate) &&
    action.sampleRate > 0 &&
    Number.isSafeInteger(action.channels) &&
    action.channels > 0 &&
    action.channels <= 8 &&
    Number.isSafeInteger(action.frames) &&
    action.frames >= 0 &&
    Array.isArray(action.samples) &&
    action.samples.length === action.channels * action.frames &&
    action.samples.every(Number.isFinite);
  const isAudioBufferBeginAction = (action) =>
    action?.type === "audio-buffer-begin" &&
    Number.isSafeInteger(action.id) &&
    action.id > 0 &&
    Number.isFinite(action.sampleRate) &&
    action.sampleRate > 0 &&
    Number.isSafeInteger(action.channels) &&
    action.channels > 0 &&
    action.channels <= 8 &&
    Number.isSafeInteger(action.frames) &&
    action.frames >= 0;
  const isAudioBufferChunkAction = (action) =>
    action?.type === "audio-buffer-chunk" &&
    Number.isSafeInteger(action.id) &&
    action.id > 0 &&
    Number.isSafeInteger(action.offset) &&
    action.offset >= 0 &&
    Number.isSafeInteger(action.frames) &&
    action.frames >= 0 &&
    ((Array.isArray(action.samples) && action.samples.every(Number.isFinite)) ||
      typeof action.samplesF32Base64 === "string");
  const isAudioBufferPlayAction = (action) =>
    action?.type === "audio-buffer-play" &&
    Number.isSafeInteger(action.id) &&
    action.id > 0;
  const isAudioControlAction = (action) =>
    action?.type === "audio-control" &&
    Number.isSafeInteger(action.id) &&
    action.id > 0 &&
    ["pause", "resume", "stop"].includes(action.command);
  while (offset < stdout.length) {
    const begin = stdout.indexOf(UI_ACTION_BEGIN, offset);
    if (begin < 0) {
      visible.push(stdout.slice(offset));
      break;
    }
    visible.push(stdout.slice(offset, begin));
    const payloadStart = begin + UI_ACTION_BEGIN.length;
    const end = stdout.indexOf(UI_ACTION_END, payloadStart);
    if (end < 0) throw new Error("UI action end marker is missing");
    const action = JSON.parse(stdout.slice(payloadStart, end));
    if (
      action?.type !== "open-examples" &&
      !(
        action?.type === "open-nflow" &&
        (action.path === undefined || typeof action.path === "string")
      ) &&
      !(
        action?.type === "open-editor" &&
        typeof action.path === "string" &&
        (action.line === undefined || Number.isSafeInteger(action.line)) &&
        (action.column === undefined || Number.isSafeInteger(action.column))
      ) &&
      !(action?.type === "open-notebook" && typeof action.path === "string") &&
      !isPlayAudioAction(action) &&
      !isAudioBufferBeginAction(action) &&
      !isAudioBufferChunkAction(action) &&
      !isAudioBufferPlayAction(action) &&
      !isAudioControlAction(action)
    ) {
      throw new Error(`Unsupported Nelson UI action: ${String(action?.type)}`);
    }
    actions.push(action);
    offset = end + UI_ACTION_END.length;
  }
  return {
    stdout: visible
      .join("")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    actions,
  };
}

function longestMarkerPrefixSuffix(text, markers) {
  const maxLength = Math.min(
    text.length,
    Math.max(...markers.map((marker) => marker.length - 1))
  );
  for (let length = maxLength; length > 0; length -= 1) {
    const suffix = text.slice(-length);
    if (markers.some((marker) => marker.startsWith(suffix))) return suffix;
  }
  return "";
}

export function createVisibleOutputFilter(onText) {
  const delimiters = [
    [FIGURE_BEGIN, FIGURE_END],
    [FIGURE_LIST_BEGIN, FIGURE_LIST_END],
    [UI_ACTION_BEGIN, UI_ACTION_END],
  ];
  const beginMarkers = delimiters.map(([begin]) => begin);
  let buffer = "";
  let hiddenEnd = "";
  let emitted = false;

  const emit = (text) => {
    if (!text) return;
    emitted = true;
    onText(text);
  };

  const drain = () => {
    while (buffer) {
      if (hiddenEnd) {
        const end = buffer.indexOf(hiddenEnd);
        if (end < 0) {
          buffer = longestMarkerPrefixSuffix(buffer, [hiddenEnd]);
          return;
        }
        buffer = buffer.slice(end + hiddenEnd.length);
        hiddenEnd = "";
        continue;
      }

      let next = null;
      for (const [begin, end] of delimiters) {
        const index = buffer.indexOf(begin);
        if (index >= 0 && (!next || index < next.index)) {
          next = { begin, end, index };
        }
      }
      if (next) {
        emit(buffer.slice(0, next.index));
        buffer = buffer.slice(next.index + next.begin.length);
        hiddenEnd = next.end;
        continue;
      }

      const suffix = longestMarkerPrefixSuffix(buffer, beginMarkers);
      emit(buffer.slice(0, buffer.length - suffix.length));
      buffer = suffix;
      return;
    }
  };

  return {
    push(text) {
      buffer += String(text);
      drain();
    },
    finish() {
      if (!hiddenEnd) emit(buffer);
      buffer = "";
      hiddenEnd = "";
    },
    get emitted() {
      return emitted;
    },
  };
}

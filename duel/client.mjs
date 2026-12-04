import { packInk, paintBrush, rasterize, shiftInk, SIZE, unpackInk } from "./ink.mjs";

const byId = id => document.getElementById(id);
const dialog = byId("duel");
const status = byId("duel-status");
const timer = byId("duel-time");
const board = byId("duel-drawing");
const opponentBoard = byId("duel-opponent");
const entry = byId("duel-entry");
const roomControls = byId("duel-room");
const readyRow = byId("duel-ready-row");
const ready = byId("duel-ready");
const play = byId("duel-play");
const results = byId("duel-results");
const overlay = byId("duel-overlay");
const brushSize = byId("duel-brush-size");
const undo = byId("duel-undo");
const clear = byId("duel-clear");
const lock = byId("duel-lock");
const MAX_UNDO = 160;
const PREVIEW_INTERVAL_MS = 100;

let socket;
let room;
let phase = "entry";
let round;
let deadline;
let clock;
let undoHistory = [];
let ink = new Uint8Array(SIZE * SIZE);
let active;
let previewTimer;
let locked = false;
let paintQueued = false;
let resultBoards = [];
let snapshotReference;

export function setReferenceSource(snapshot) {
  snapshotReference = snapshot;
}

function paint(canvas, drawing, reference) {
  const context = canvas.getContext("2d");
  const pixels = context.createImageData(SIZE, SIZE);
  const paper = [255, 249, 233, 255];
  const mark = [35, 29, 57, 255];
  const missing = [40, 91, 174, 255];
  const extra = [192, 49, 42, 255];
  for (let i = 0; i < drawing.length; i++) {
    let color = drawing[i] ? mark : paper;
    if (reference && drawing[i] !== reference[i]) color = drawing[i] ? extra : missing;
    pixels.data.set(color, i * 4);
  }
  context.putImageData(pixels, 0, 0);
}

function previewInk() {
  if (!active) return ink;
  const combined = ink.slice();
  for (let cell = 0; cell < combined.length; cell++) combined[cell] |= active.mask[cell];
  return combined;
}

function paintDrawing() {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    paint(board, previewInk());
  });
}

function schedulePreview() {
  if (previewTimer !== undefined) return;
  previewTimer = setTimeout(() => {
    previewTimer = undefined;
    if (active && canEdit()) sendEdit("preview", { ink: packInk(previewInk()) });
  }, PREVIEW_INTERVAL_MS);
}

function updateScreen() {
  entry.hidden = phase !== "entry";
  roomControls.hidden = !room || phase === "playing";
  play.hidden = phase !== "playing";
  timer.hidden = phase !== "playing";
  results.hidden = phase !== "results";
  if (phase !== "lobby" && phase !== "results") readyRow.hidden = true;
}

function canEdit() {
  return phase === "playing" && !locked && performance.now() < deadline &&
    socket?.readyState === WebSocket.OPEN;
}

function updateTools() {
  const enabled = canEdit();
  brushSize.disabled = !enabled;
  lock.disabled = !enabled;
  undo.disabled = !enabled || undoHistory.length === 0;
  clear.disabled = undo.disabled;
  board.setAttribute("aria-disabled", String(!enabled));
}

function updateClock() {
  const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
  timer.value = `${seconds}s`;
  timer.classList.toggle("duel-urgent", seconds <= 10);
  if (seconds === 0) {
    clearInterval(clock);
    cancelStroke();
    updateTools();
    status.textContent = "Time’s up. Scoring both drawings…";
  }
}

function send(message) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

function sendEdit(type, extra = {}) {
  return send({ type, round: round.id, ...extra });
}

function setJoining(joining) {
  byId("duel-join-button").disabled = joining;
  byId("duel-create").disabled = joining;
  byId("duel-create-from-animator").disabled = joining;
}

function exitRoom(message = "") {
  const previous = socket;
  socket = undefined;
  previous?.close();
  room = undefined;
  round = undefined;
  phase = "entry";
  clearInterval(clock);
  cancelStroke();
  setJoining(false);
  updateScreen();
  status.textContent = message;
}

function connect(message) {
  setJoining(true);
  if (send(message)) return;
  status.textContent = "Connecting…";
  const configured = document.querySelector('meta[name="duel-server-url"]').content.trim();
  if (!configured && location.hostname.endsWith(".github.io")) {
    exitRoom("The Drawing Duel server URL is missing from this published site.");
    return;
  }
  const local = new URL("/duel/socket", location.href);
  local.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let connection;
  try {
    connection = new WebSocket(configured || local);
  } catch {
    exitRoom("Drawing Duel could not open its WebSocket server URL.");
    return;
  }
  socket = connection;
  connection.addEventListener("open", () => {
    if (socket === connection) send(message);
  });
  connection.addEventListener("message", event => {
    if (socket === connection) receive(JSON.parse(event.data));
  });
  connection.addEventListener("close", () => {
    if (socket !== connection) return;
    exitRoom(room ? "Connection lost. Create or join a room to play again."
      : "Couldn’t connect to the Drawing Duel server.");
  });
}

function receive(message) {
  switch (message.type) {
    case "error":
      status.textContent = message.text;
      setJoining(false);
      break;
    case "joined":
      if (!message.freehand) {
        exitRoom("The Drawing Duel server needs the freehand update. Try again after it’s deployed.");
        break;
      }
      room = { code: message.code, id: message.id };
      phase = "lobby";
      byId("duel-code").textContent = room.code;
      byId("duel-copy").textContent = "Copy invite link";
      updateScreen();
      setJoining(false);
      break;
    case "status":
      receiveStatus(message);
      break;
    case "round":
      startRound(message);
      break;
    case "opponent-drawing":
      if (phase === "playing" && message.round === round.id) {
        const mask = unpackInk(message.ink);
        if (mask) paint(opponentBoard, mask);
      }
      break;
    case "results":
      showResults(message);
      break;
  }
}

function receiveStatus(message) {
  phase = message.phase;
  const you = message.players.find(player => player.id === room.id);
  const opponent = message.players.find(player => player.id !== room.id);
  updateScreen();

  if (phase === "playing") {
    locked = you.locked;
    byId("duel-opponent-label").textContent = opponent.locked ? "Opponent · Locked in" : "Opponent · Live";
    updateTools();
    if (performance.now() < deadline) {
      status.textContent = locked ? "Drawing locked. Waiting for your opponent."
        : opponent.locked ? "Your opponent has locked in. Keep drawing until you’re ready."
          : "Copy the reference before time runs out.";
    }
    return;
  }

  readyRow.hidden = !opponent;
  ready.disabled = you.ready;
  ready.textContent = you.ready ? "Waiting for opponent…" : phase === "results" ? "Ready for rematch" : "Ready";
  if (phase === "lobby") {
    clearInterval(clock);
    cancelStroke();
    status.textContent = message.notice || (!opponent ? "Waiting for a second player."
      : opponent.ready ? "Your opponent is ready." : "Two players are in the room.");
  }
}

function startRound(message) {
  phase = "playing";
  const { name, ink: referenceInk, strokes: referenceStrokes } = message.reference;
  const mask = referenceInk ? unpackInk(referenceInk) : rasterize(referenceStrokes);
  round = { id: message.id, name, mask };
  deadline = performance.now() + message.remainingMs;
  undoHistory = [];
  ink = new Uint8Array(SIZE * SIZE);
  cancelStroke();
  locked = false;
  byId("duel-reference-label").textContent = `Reference · ${round.name}`;
  paint(byId("duel-reference"), round.mask);
  paint(opponentBoard, new Uint8Array(SIZE * SIZE));
  paintDrawing();
  clearInterval(clock);
  clock = setInterval(updateClock, 100);
  updateScreen();
  updateTools();
  updateClock();
}

function showResults(message) {
  clearInterval(clock);
  cancelStroke();
  phase = "results";
  const yours = message.results.find(result => result.id === room.id);
  const theirs = message.results.find(result => result.id !== room.id);
  const scores = byId("duel-scores");
  status.textContent = message.winner === null ? "The round is a draw."
    : message.winner === room.id ? "You won this round!" : "Your opponent won this round.";
  byId("duel-result-reference-label").textContent = `Reference · ${round.name}`;
  paint(byId("duel-result-reference"), round.mask);
  resultBoards = [yours, theirs].map((result, index) => {
    const figure = document.createElement("figure");
    const caption = document.createElement("figcaption");
    const canvas = document.createElement("canvas");
    caption.id = `duel-score-${index}`;
    caption.textContent = `${index === 0 ? "You" : "Opponent"} · ${result.score.toFixed(1)}%`;
    canvas.width = SIZE;
    canvas.height = SIZE;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-labelledby", caption.id);
    figure.append(caption, canvas);
    const mask = result.ink ? unpackInk(result.ink) : rasterize(result.strokes);
    return { figure, canvas, mask, alignedMask: shiftInk(mask, result.dx, result.dy) };
  });
  scores.replaceChildren(...resultBoards.map(result => result.figure));
  reviewDrawings();
  updateScreen();
}

function reviewDrawings() {
  byId("duel-overlay-legend").hidden = !overlay.checked;
  for (const { canvas, mask, alignedMask } of resultBoards) {
    if (overlay.checked) paint(canvas, alignedMask, round.mask);
    else paint(canvas, mask);
  }
}

function pointAt(event) {
  const bounds = board.getBoundingClientRect();
  const cell = (offset, width) => Math.max(0, Math.min(SIZE - 1, Math.floor(offset * SIZE / width)));
  return [cell(event.clientX - bounds.left, bounds.width), cell(event.clientY - bounds.top, bounds.height)];
}

function moveStroke(event) {
  const next = pointAt(event);
  const [lastX, lastY] = active.last;
  if (lastX === next[0] && lastY === next[1]) return;
  paintBrush(active.mask, active.last, next, active.size);
  active.last = next;
}

function cancelStroke() {
  clearTimeout(previewTimer);
  previewTimer = undefined;
  if (!active) return;
  const { pointer } = active;
  active = undefined;
  if (board.hasPointerCapture(pointer)) board.releasePointerCapture(pointer);
  paintDrawing();
}

board.addEventListener("pointerdown", event => {
  if (event.button !== 0 || active || !canEdit()) return;
  event.preventDefault();
  const start = pointAt(event);
  active = { pointer: event.pointerId, last: start, size: Number(brushSize.value),
    mask: new Uint8Array(SIZE * SIZE) };
  paintBrush(active.mask, start, start, active.size);
  board.setPointerCapture(event.pointerId);
  paintDrawing();
  schedulePreview();
});

board.addEventListener("pointermove", event => {
  if (event.pointerId !== active?.pointer || !canEdit()) return;
  for (const sample of event.getCoalescedEvents?.() ?? []) moveStroke(sample);
  moveStroke(event);
  paintDrawing();
  schedulePreview();
});

board.addEventListener("pointerup", event => {
  if (event.pointerId !== active?.pointer) return;
  if (canEdit()) {
    moveStroke(event);
    const drawing = previewInk();
    if (sendEdit("drawing", { ink: packInk(drawing) })) {
      undoHistory.push(ink);
      if (undoHistory.length > MAX_UNDO) undoHistory.shift();
      ink = drawing;
    }
  }
  cancelStroke();
  updateTools();
});

for (const eventName of ["pointercancel", "lostpointercapture"]) {
  board.addEventListener(eventName, event => {
    if (event.pointerId !== active?.pointer) return;
    cancelStroke();
    if (canEdit()) sendEdit("drawing", { ink: packInk(ink) });
  });
}

function revise(type) {
  if (!canEdit()) return;
  const drawing = type === "undo" ? undoHistory.at(-1) : new Uint8Array(SIZE * SIZE);
  if (!drawing || !sendEdit("drawing", { ink: packInk(drawing) })) return;
  cancelStroke();
  if (type === "undo") undoHistory.pop();
  else undoHistory = [];
  ink = drawing;
  paintDrawing();
  updateTools();
}

byId("open-duel").addEventListener("click", () => dialog.showModal());
byId("close-duel").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => exitRoom());
byId("duel-leave").addEventListener("click", () => exitRoom());
byId("duel-create").addEventListener("click", () => connect({ type: "create" }));
byId("duel-create-from-animator").addEventListener("click", () => {
  const ink = snapshotReference?.(SIZE);
  if (!ink) {
    status.textContent = "Open an Animator drawing with visible ink, then try again.";
    return;
  }
  const name = document.querySelector("#app .drawing-select")?.value.slice(0, 80);
  connect({ type: "create", reference: { name, ink } });
});
byId("duel-join").addEventListener("submit", event => {
  event.preventDefault();
  connect({ type: "join", code: byId("duel-code-input").value.trim() });
});
byId("duel-copy").addEventListener("click", async event => {
  if (!room) return;
  const button = event.currentTarget;
  const code = room.code;
  const url = new URL(location.href);
  url.searchParams.set("duel", code);
  try {
    await navigator.clipboard.writeText(url.href);
    if (room?.code === code) button.textContent = "Invite link copied";
  } catch {
    if (room?.code === code) button.textContent = `Share code ${code}`;
  }
});
ready.addEventListener("click", () => {
  if (send({ type: "ready" })) ready.disabled = true;
});
undo.addEventListener("click", () => revise("undo"));
clear.addEventListener("click", () => revise("clear"));
lock.addEventListener("click", () => {
  if (!canEdit() || !sendEdit("lock")) return;
  locked = true;
  cancelStroke();
  updateTools();
});
overlay.addEventListener("change", reviewDrawings);

const invite = new URLSearchParams(location.search).get("duel");
if (invite && /^[a-z\d]{5}$/i.test(invite)) {
  byId("duel-code-input").value = invite.toUpperCase();
  dialog.showModal();
}

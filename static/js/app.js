import { completeGame, getProfiles, getSession, leaveGame, nextRound, restartGame, retryRound, saveProgress, selectProfile, sendLandmarks } from "./game.js";
import { LocalHandCamera } from "./recognition.js";
import { cameraReady, render, showState } from "./ui.js?v=12";

const THEMES = [["violet", "💜", "Violeta"], ["sky", "💙", "Azul"], ["mint", "💚", "Verde"], ["coral", "🧡", "Coral"]];
const AVATARS = [["robo", "UTECHIE-ROBO", "/static/assets/avatars/robot-base.png"], ["llamabot", "UTECHIE-LLAMA", "/static/assets/avatars/robot-llama.png"], ["navibot", "UTECHIE-NAVIDAD", "/static/assets/avatars/robot-navidad.png"], ["perubot", "UTECHIE-PERÚ", "/static/assets/avatars/robot-peru.png"]];
const ID_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
let camera, autoRetryTimer, autoNextTimer, gameActive = false, savingResult = false;
let profiles = [], selectedProfile = null, selectedAvatar = null, playerCode = "", characterIndex = -1, screenMode = "profiles", soundEnabled = true, lastSavedScore = -1;
const BLE_SERVICE_UUID = "5d8f6d58-7190-4c4d-9f9e-910daebaa001";
const BLE_CHANNEL_UUID = "5d8f6d58-7190-4c4d-9f9e-910daebaa002";
let bluetoothDevice = null, bluetoothChannel = null, bluetoothWrite = Promise.resolve(), lastHardwareFeedback = "", hardwareErrorActive = false, lastErrorFeedbackAt = 0;
const lastButtonPressedAt = [0, 0, 0, 0];
const BUTTON_DEBOUNCE_MS = 220;
let buttonTransitionUntil = 0;
let podiumOpen = false;
let audioContext = null;
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#039;"}[char]));
const avatarMarkup = (avatar, name) => String(avatar || "").startsWith("/static/assets/avatars/")
  ? `<img src="${escapeHtml(avatar)}" alt="${escapeHtml(name)}">`
  : escapeHtml(avatar || "★");

function setBluetoothStatus(message, connected = false) {
  const status = document.querySelector("#bluetooth-status");
  const gameStatus = document.querySelector("#bluetooth-game-status");
  const button = document.querySelector("#bluetooth-connect");
  if (status) { status.textContent = message; status.classList.toggle("connected", connected); }
  if (gameStatus) { gameStatus.textContent = connected ? "⌁ ESP32 conectado" : "⌁ ESP32 sin conectar"; gameStatus.classList.toggle("connected", connected); }
  if (button) { button.textContent = connected ? "✓ ESP32 CONECTADO" : "⌁ CONECTAR ESP32"; button.classList.toggle("connected", connected); }
}
function bluetoothConnected() { return Boolean(bluetoothDevice?.gatt?.connected && bluetoothChannel); }
function sendToEsp32(command) {
  if (!bluetoothConnected()) return Promise.resolve(false);
  const payload = new TextEncoder().encode(command);
  bluetoothWrite = bluetoothWrite.catch(() => undefined).then(() => bluetoothChannel.writeValue(payload)).then(() => true).catch(error => {
    console.warn("No se pudo enviar al ESP32", error);
    setBluetoothStatus("Control Bluetooth desconectado");
    return false;
  });
  return bluetoothWrite;
}
function paintSound(enabled) {
  soundEnabled = enabled;
  document.body.dataset.sound = enabled ? "on" : "off";
}
function toggleSound() {
  paintSound(!soundEnabled);
  return sendToEsp32(soundEnabled ? "SILENCIO_OFF" : "SILENCIO_ON");
}
function prepareGameAudio() {
  if (!soundEnabled || !window.AudioContext) return null;
  audioContext ||= new AudioContext();
  if (audioContext.state === "suspended") audioContext.resume().catch(() => undefined);
  return audioContext;
}
function playGameSound(kind) {
  if (!soundEnabled) return;
  const context = prepareGameAudio();
  if (!context) return;
  const notes = kind === "correct" ? [[880, 0, .12], [1320, .14, .17]]
    : kind === "incorrect" ? [[280, 0, .2]]
      : [[523, 0, .12], [659, .14, .12], [784, .28, .16], [1047, .47, .34]];
  const play = () => notes.forEach(([frequency, offset, duration]) => {
    const oscillator = context.createOscillator(), gain = context.createGain(), start = context.currentTime + offset;
    oscillator.type = kind === "incorrect" ? "sawtooth" : "sine";
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(.0001, start);
    gain.gain.exponentialRampToValueAtTime(.07, start + .015);
    gain.gain.exponentialRampToValueAtTime(.0001, start + duration);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(start); oscillator.stop(start + duration + .02);
  });
  if (context.state === "suspended") context.resume().then(play).catch(() => undefined); else play();
}
function stopHardwareFeedback() {
  if (hardwareErrorActive) sendToEsp32("DETENER_ERROR");
  hardwareErrorActive = false;
  lastErrorFeedbackAt = 0;
}
function handleBluetoothMessage(event) {
  const message = new TextDecoder().decode(event.target.value).trim().toUpperCase();
  console.log("ESP32:", message);
  const pressed = message.match(/^BTN([1-4])$/);
  if (pressed) {
    const button = Number(pressed[1]);
    const now = performance.now();
    if (now - lastButtonPressedAt[button - 1] < BUTTON_DEBOUNCE_MS) return;
    lastButtonPressedAt[button - 1] = now;
    window.RimayMakiControls.press(button);
    return;
  }
  if (message === "SONIDO_ACTIVADO") paintSound(true);
  if (message === "SONIDO_APAGADO") paintSound(false);
}
function handleBluetoothDisconnect() {
  bluetoothChannel = null;
  setBluetoothStatus("Control Bluetooth desconectado");
}
async function connectBluetooth() {
  if (!navigator.bluetooth) {
    setBluetoothStatus("Usa Chrome en Android, Windows o Mac para conectar el ESP32.");
    return;
  }
  if (bluetoothConnected()) return;
  try {
    setBluetoothStatus("Busca RIMAYMAKI-ESP32…");
    const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [BLE_SERVICE_UUID] }] });
    await activateBluetoothDevice(device);
  } catch (error) {
    console.warn("Bluetooth no conectado", error);
    setBluetoothStatus(error?.name === "NotFoundError" ? "No se eligió un ESP32." : "No se pudo conectar al ESP32.");
  }
}
async function activateBluetoothDevice(device) {
  bluetoothDevice = device;
  bluetoothDevice.removeEventListener("gattserverdisconnected", handleBluetoothDisconnect);
  bluetoothDevice.addEventListener("gattserverdisconnected", handleBluetoothDisconnect);
  const server = bluetoothDevice.gatt.connected ? bluetoothDevice.gatt : await bluetoothDevice.gatt.connect();
  const service = await server.getPrimaryService(BLE_SERVICE_UUID);
  bluetoothChannel = await service.getCharacteristic(BLE_CHANNEL_UUID);
  await bluetoothChannel.startNotifications();
  bluetoothChannel.removeEventListener("characteristicvaluechanged", handleBluetoothMessage);
  bluetoothChannel.addEventListener("characteristicvaluechanged", handleBluetoothMessage);
  setBluetoothStatus("Control ESP32 conectado", true);
  paintSound(soundEnabled);
  sendToEsp32(soundEnabled ? "SILENCIO_OFF" : "SILENCIO_ON");
  sendToEsp32("PING");
}
async function reconnectKnownBluetooth() {
  // Solo funciona después de una autorización previa en este mismo Chrome.
  // Si el navegador no admite getDevices, el botón manual sigue disponible.
  if (!navigator.bluetooth?.getDevices || bluetoothConnected()) return;
  try {
    const devices = await navigator.bluetooth.getDevices();
    const device = devices.find(item => item.name === "RIMAYMAKI-ESP32");
    if (!device) return;
    setBluetoothStatus("Reconectando RIMAYMAKI-ESP32…");
    await activateBluetoothDevice(device);
  } catch (error) {
    console.info("Reconexión automática no disponible", error);
  }
}
function syncHardwareFeedback(state) {
  if (!state?.result) return;
  const key = `${state.result}:${state.currentRound}:${state.correctAnswers}:${state.wrongAnswers}:${state.score}`;
  if (["correct", "no_hand"].includes(state.result) && hardwareErrorActive) stopHardwareFeedback();
  if (state.result === "incorrect") {
    // La cámara reinicia el intento automáticamente. Repetimos la señal cada
    // poco tiempo mientras siga mal, sin enviar una orden en cada fotograma.
    const now = performance.now();
    if (!lastErrorFeedbackAt || now - lastErrorFeedbackAt >= 1400) {
      lastErrorFeedbackAt = now;
      hardwareErrorActive = bluetoothConnected();
      sendToEsp32("MAL"); playGameSound("incorrect");
    }
    lastHardwareFeedback = key;
    return;
  }
  if (key === lastHardwareFeedback) return;
  if (state.result === "correct") { lastHardwareFeedback = key; sendToEsp32("BIEN"); playGameSound("correct"); }
}

function clearTimers() {
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  if (autoNextTimer) { clearTimeout(autoNextTimer); autoNextTimer = null; }
}
async function safely(action) {
  try { return await action(); }
  catch (error) { console.error(error); cameraReady(false, "No pudimos conectar con el juego."); return null; }
}
function apply(state) {
  if (!state || typeof state !== "object") throw new Error("Respuesta inválida del servicio.");
  if (!gameActive) return;
  if (state.result === "completed") { finishActivity(state); return; }
  syncHardwareFeedback(state);
  if (state.score !== lastSavedScore) { lastSavedScore = state.score; safely(() => saveProgress(state)); }
  render(state); camera?.setCorrectionHint?.(state.result === "incorrect" ? state.errorHint : "");
  if (state.result === "incorrect" && !autoRetryTimer) {
    autoRetryTimer = setTimeout(async () => { autoRetryTimer = null; const next = await safely(retryRound); if (next) apply(next); }, 650);
  } else if (state.result !== "incorrect" && autoRetryTimer) clearTimers();
  if (state.result === "correct" && !autoNextTimer) {
    autoNextTimer = setTimeout(async () => { autoNextTimer = null; await advanceRound(); }, 1450);
  } else if (state.result !== "correct" && autoNextTimer) { clearTimeout(autoNextTimer); autoNextTimer = null; }
}
async function startRecognition() {
  const state = await getSession(); apply(state); if (!state.target) return;
  // Al cambiar de letra la cámara ya está funcionando: conservarla evita que
  // Chrome vuelva a pedir permisos o se quede sin stream en una tablet.
  if (camera?.running) {
    cameraReady(true, "Cámara activa · detectando mano");
    return;
  }
  camera?.stop();
  camera = new LocalHandCamera(document.querySelector("#camera"), document.querySelector("#landmarks"), apply, () => cameraReady(false, "No pudimos usar la cámara. Permite el acceso e inténtalo otra vez."), sendLandmarks, state.recognitionIntervalMs || 100);
  const active = await camera.start();
  cameraReady(active, active ? "Cámara activa · detectando mano" : "Cámara no disponible");
}
function paintProfiles() {
  const grid = document.querySelector("#profile-grid");
  grid.innerHTML = AVATARS.map(([id, name, avatar], index) => `<button type="button" class="profile-choice theme-${THEMES[index][0]}" data-avatar="${id}"><small>BOTÓN ${index + 1}</small>${avatar.startsWith("/") ? `<img class="profile-avatar-image" src="${avatar}" alt="${name}">` : `<span class="profile-avatar">${avatar}</span>`}<strong>${name}</strong><em>Crea o recupera tu ID</em></button>`).join("");
  grid.querySelectorAll("[data-avatar]").forEach(button => button.addEventListener("click", () => chooseProfile(button.dataset.avatar)));
}
async function showProfileSelection() {
  clearTimers(); camera?.stop(); gameActive = false; savingResult = false; screenMode = "profiles";
  paintProfiles();
  document.querySelector("#profile-grid").classList.remove("hidden");
  document.querySelector("#start-heading").textContent = "Elige tu aventurero";
  document.querySelector("#start-copy").textContent = "Usa los botones 1, 2, 3 o 4 para elegirlo.";
  document.querySelector("#begin-player-flow").classList.add("hidden");
  showState("start-state");
  const data = await safely(getProfiles);
  if (data && screenMode === "profiles") {
    profiles = data.profiles;
    selectedProfile = profiles.find(profile => profile.id === data.selectedProfileId) || null;
  }
}
async function showWelcome() {
  clearTimers(); camera?.stop(); stopHardwareFeedback(); gameActive = false; savingResult = false; screenMode = "welcome";
  selectedProfile = null; selectedAvatar = null; playerCode = ""; characterIndex = -1;
  podiumOpen = false; document.querySelector("#podium-overlay").classList.add("hidden");
  document.querySelector("#profile-grid").classList.add("hidden");
  document.querySelector("#start-heading").textContent = "Presiona botón 1 para comenzar";
  document.querySelector("#start-copy").textContent = "Conecta el control y presiona el botón 1 para elegir tu aventurero.";
  document.querySelector("#begin-player-flow").classList.remove("hidden");
  showState("start-state");
}
function chooseProfile(avatarId) {
  if (screenMode !== "profiles") return;
  selectedAvatar = AVATARS.find(avatar => avatar[0] === avatarId) || null;
  if (!selectedAvatar) return;
  buttonTransitionUntil = performance.now() + 350;
  playerCode = ""; characterIndex = -1; screenMode = "id-entry";
  showAvatar("#id-avatar", selectedAvatar[2], selectedAvatar[1]);
  document.querySelector("#id-name").textContent = selectedAvatar[1];
  paintCode(); showState("id-state");
}
function showAvatar(selector, avatar, name) {
  const element = document.querySelector(selector);
  element.innerHTML = avatar.startsWith("/") ? `<img src="${avatar}" alt="${name}">` : avatar;
}
function paintCode() {
  const field = document.querySelector("#player-code");
  const active = characterIndex >= 0 && playerCode.length < 4 ? ID_CHARACTERS[characterIndex] : "";
  field.value = `${playerCode}${active}`;
}
function cycleCharacter() {
  if (playerCode.length >= 4) return;
  characterIndex = (characterIndex + 1) % ID_CHARACTERS.length;
  paintCode();
}
function confirmCharacter() {
  if (playerCode.length >= 4) return;
  if (characterIndex < 0) characterIndex = 0;
  playerCode += ID_CHARACTERS[characterIndex];
  characterIndex = -1; paintCode();
  if (playerCode.length === 4) continueWithName();
}
function eraseCharacter() {
  if (playerCode) playerCode = playerCode.slice(0, -1);
  characterIndex = -1; paintCode();
}
function updateNameFromKeyboard(value) {
  playerCode = String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
  characterIndex = -1;
  paintCode();
}
function continueWithName() {
  if (screenMode !== "id-entry") return;
  if (playerCode.length !== 4) return document.querySelector("#player-code").focus();
  const avatarIndex = Math.max(0, AVATARS.findIndex(avatar => avatar[0] === selectedAvatar?.[0]));
  chooseTheme(THEMES[avatarIndex]?.[0] || "violet");
}
async function chooseTheme(theme) {
  if (!selectedAvatar || playerCode.length !== 4) return;
  // Evita que una pulsación repetida cambie de color o inicie dos veces.
  screenMode = "starting";
  const response = await safely(() => selectProfile(selectedAvatar[0], playerCode, theme));
  if (!response?.success) { screenMode = "id-entry"; return; }
  selectedProfile = response.profile; profiles = response.profiles;
  await launchGame();
}
async function launchGame() {
  if (!selectedProfile) return showWelcome();
  await enterFullscreen();
  await startActivity();
}
async function startActivity() {
  if (!selectedProfile) return showWelcome();
  clearTimers(); camera?.stop(); stopHardwareFeedback();
  lastSavedScore = -1;
  savingResult = false; lastErrorFeedbackAt = 0;
  lastHardwareFeedback = "";
  hardwareErrorActive = false;
  const state = await safely(restartGame);
  if (!state) return;
  gameActive = true; screenMode = "game";
  if (state.target) await safely(startRecognition); else apply(state);
}
async function stopActivity() { clearTimers(); camera?.stop(); stopHardwareFeedback(); gameActive = false; const saved = await safely(leaveGame); if (saved?.profiles) profiles = saved.profiles; showWelcome(); }
async function finishActivity(state) {
  if (savingResult) return;
  savingResult = true; gameActive = false; clearTimers(); camera?.stop(); stopHardwareFeedback();
  playGameSound("complete");
  const saved = await safely(completeGame);
  if (saved?.profiles) profiles = saved.profiles;
  podiumOpen = false; screenMode = "results"; render(state, saved);
}
async function endActivity(openPodium = false) {
  if (!gameActive || savingResult) return;
  savingResult = true;
  const state = await safely(getSession);
  clearTimers(); camera?.stop(); stopHardwareFeedback(); gameActive = false;
  playGameSound("complete");
  const saved = await safely(leaveGame);
  if (saved?.profiles) profiles = saved.profiles;
  podiumOpen = false; screenMode = "results";
  if (state) render({...state, result: "completed"}, saved);
}
async function showPodium() {
  const data = await safely(getProfiles);
  if (!data) return;
  const players = data.profiles || [];
  const cards = document.querySelector("#podium-cards");
  const list = document.querySelector("#podium-list");
  const currentPlayer = players.find(player => player.id === data.selectedProfileId) || selectedProfile;
  cards.innerHTML = players.slice(0, 3).map(player => `<article class="podium-card place-${player.position}${player.id === currentPlayer?.id ? " is-player" : ""}"><span>${player.position === 1 ? "🥇" : player.position === 2 ? "🥈" : "🥉"}</span><div>${avatarMarkup(player.avatar, player.name)}</div><strong>${escapeHtml(player.name)}</strong><b>${player.totalScore} ⭐</b></article>`).join("");
  list.innerHTML = players.map(player => `<li class="${player.id === currentPlayer?.id ? "is-player" : ""}"><span>#${player.position} ${avatarMarkup(player.avatar, player.name)} ${escapeHtml(player.name)}</span><b>${player.totalScore} ⭐</b><em>✓ ${player.averageAccuracy}%</em></li>`).join("");
  const arrival = document.querySelector("#podium-arrival");
  arrival.textContent = currentPlayer ? `¡${currentPlayer.name}! Quedaste en el puesto #${currentPlayer.position}` : "¡Resultados guardados!";
  arrival.classList.remove("drop-in"); void arrival.offsetWidth; arrival.classList.add("drop-in");
  const overlay = document.querySelector("#podium-overlay");
  overlay.scrollTo({ top: 0 });
  podiumOpen = true;
  screenMode = "podium";
  overlay.classList.remove("hidden");
  // Si no entró al podio, la pantalla baja sola hasta su fila resaltada.
  if (currentPlayer?.position > 3) {
    setTimeout(() => list.querySelector(".is-player")?.scrollIntoView({ behavior: "smooth", block: "center" }), 900);
  }
}
async function advanceRound() {
  if (!gameActive) return;
  stopHardwareFeedback();
  const state = await safely(nextRound);
  if (!state) return;
  if (state.result === "completed") { apply(state); return; }
  apply(state);
}

// El puente físico (Bluetooth o Serial) solo debe llamar press(1..4).
window.RimayMakiControls = { press(buttonNumber) {
  const button = Number(buttonNumber);
  if (performance.now() < buttonTransitionUntil) return;
  if (screenMode === "welcome") {
    if (button === 1) return showProfileSelection();
    return;
  }
  if (screenMode === "profiles") return chooseProfile(AVATARS[button - 1]?.[0]);
  if (screenMode === "id-entry") {
    if (button === 1) return cycleCharacter();
    if (button === 2) return confirmCharacter();
    if (button === 3) return eraseCharacter();
    if (button === 4) { playerCode = ""; characterIndex = -1; return paintCode(); }
  }
  if (screenMode === "podium") {
    if (button === 4) return showWelcome();
    return;
  }
  if (screenMode === "results") {
    if (button === 1) return showWelcome();
    if (button === 4) return showWelcome();
    return;
  }
  if (!gameActive) return;
  if (button === 1) startActivity();
  if (button === 2) advanceRound();
  if (button === 3) toggleSound();
  if (button === 4) endActivity();
} };
document.addEventListener("rimaymaki-button", event => window.RimayMakiControls.press(event.detail));
document.querySelector("#bluetooth-connect").addEventListener("click", connectBluetooth);
document.querySelector("#id-state").addEventListener("click", event => { if (event.target === document.querySelector("#id-state")) cycleCharacter(); });
const nameField = document.querySelector("#player-code");
nameField.addEventListener("input", () => updateNameFromKeyboard(nameField.value));
document.querySelector("#clear-name").addEventListener("click", () => { playerCode = ""; characterIndex = -1; paintCode(); nameField.focus(); });
document.querySelector("#continue-name").addEventListener("click", continueWithName);
document.addEventListener("keydown", event => {
  if (screenMode !== "id-entry") return;
  if (event.target === nameField) {
    if (event.key === "Enter") { event.preventDefault(); continueWithName(); }
    return;
  }
  if (event.key === "Enter") { event.preventDefault(); confirmCharacter(); return; }
  if (event.key === "Backspace") { event.preventDefault(); eraseCharacter(); return; }
  event.preventDefault(); cycleCharacter();
});

const fullscreen = document.querySelector("#fullscreen");
async function enterFullscreen() { const surface = document.documentElement; try { if (surface.requestFullscreen) await surface.requestFullscreen(); else surface.webkitRequestFullscreen?.(); } catch (error) { console.warn("No se pudo activar pantalla completa", error); } }
async function toggleFullscreen() { if (document.fullscreenElement) await document.exitFullscreen(); else await enterFullscreen(); }
fullscreen.addEventListener("click", toggleFullscreen);
document.querySelector("#exit-game").addEventListener("click", stopActivity);
document.querySelector("#finish-game").textContent = "TERMINAR PARTIDA";
document.querySelector("#finish-game").addEventListener("click", () => endActivity());
document.querySelector(".result-podium-help").textContent = "Botón 4: volver al inicio. El puntaje no se guarda.";
document.querySelector(".dashboard-link")?.remove();
document.querySelectorAll(".start-fullscreen").forEach(button => button.addEventListener("click", toggleFullscreen));
document.querySelector("#play-again")?.addEventListener("click", showProfileSelection);
document.querySelector("#begin-player-flow").addEventListener("click", showProfileSelection);
document.addEventListener("fullscreenchange", () => { const active = Boolean(document.fullscreenElement); document.body.classList.toggle("immersive", active); fullscreen.textContent = active ? "×" : "⛶"; fullscreen.setAttribute("aria-label", active ? "Salir de pantalla completa" : "Activar pantalla completa"); });
showWelcome();
reconnectKnownBluetooth();
document.addEventListener("pointerdown", prepareGameAudio, { once: true });
document.addEventListener("keydown", prepareGameAudio, { once: true });

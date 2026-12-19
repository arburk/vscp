/*
 * VSCP Poker Timer - browser port of the Android TimerService.
 *
 * - Blind levels, minutes per round and warning minutes are kept in localStorage.
 * - The clock is based on wall time (Date.now), so throttled background tabs do not drift.
 * - Sounds are scheduled ahead on the Web Audio clock, so they play on time even when
 *   the browser throttles timers in a background tab.
 */
(() => {
  "use strict";

  const CONFIG_KEY = "vscp.pokertimer.config";
  const STATE_KEY = "vscp.pokertimer.state";

  const DEFAULT_CONFIG = Object.freeze({
    minPerRound: 12,
    minPerWarning: 1,
    soundEnabled: true,
    blinds: Object.freeze([25, 50, 75, 100, 150, 200, 300, 400, 600, 800, 1000]),
  });

  // The countdown sample ends with "fight" - it starts this many seconds before the level ends.
  const COUNTDOWN_LEAD_SECONDS = 5;

  const SOUND_FILES = {
    countdown: "sounds/countdown_fight.wav",
    warning: "sounds/one_minute_warning.wav",
  };

  // ---------------------------------------------------------------- persistence

  function toPositiveInt(value, fallback, min) {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
  }

  function loadConfig() {
    try {
      const raw = JSON.parse(localStorage.getItem(CONFIG_KEY));
      if (raw && typeof raw === "object") {
        const blinds = Array.isArray(raw.blinds)
          ? raw.blinds.map((b) => toPositiveInt(b, 0, 1)).filter((b) => b > 0)
          : [];
        return {
          minPerRound: toPositiveInt(raw.minPerRound, DEFAULT_CONFIG.minPerRound, 1),
          minPerWarning: toPositiveInt(raw.minPerWarning, DEFAULT_CONFIG.minPerWarning, 0),
          soundEnabled: raw.soundEnabled !== false,
          blinds: blinds.length > 0 ? blinds : [...DEFAULT_CONFIG.blinds],
        };
      }
    } catch (e) {
      console.warn("Ignoring unreadable stored config", e);
    }
    return { ...DEFAULT_CONFIG, blinds: [...DEFAULT_CONFIG.blinds] };
  }

  function saveConfig() {
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
    } catch (e) {
      console.warn("Could not store config", e);
    }
  }

  function loadState() {
    try {
      const raw = JSON.parse(localStorage.getItem(STATE_KEY));
      if (raw && typeof raw === "object") {
        const level = Math.min(toPositiveInt(raw.level, 0, 0), config.blinds.length - 1);
        const remainingMs = Math.min(toPositiveInt(raw.remainingMs, levelMs(), 1), levelMs());
        return { level, remainingMs };
      }
    } catch (e) {
      console.warn("Ignoring unreadable stored timer state", e);
    }
    return { level: 0, remainingMs: levelMs() };
  }

  function saveState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify({ level, remainingMs: remaining() }));
    } catch (e) {
      console.warn("Could not store timer state", e);
    }
  }

  // ---------------------------------------------------------------- timer model

  const config = loadConfig();
  const levelMs = () => config.minPerRound * 60 * 1000;

  let level = 0;
  let running = false;
  let remainingMs = 0; // valid while paused
  let endAt = 0; // Date.now() based end of the current level, valid while running
  ({ level, remainingMs } = loadState());

  function remaining() {
    return running ? Math.max(0, endAt - Date.now()) : remainingMs;
  }

  function setRemaining(ms) {
    if (running) endAt = Date.now() + ms;
    else remainingMs = ms;
  }

  function start() {
    if (running) return;
    running = true;
    endAt = Date.now() + remainingMs;
    unlockAudio();
    requestWakeLock();
    changed();
  }

  function pause() {
    if (!running) return;
    remainingMs = remaining();
    running = false;
    releaseWakeLock();
    changed();
  }

  function resetTournament() {
    running = false;
    level = 0;
    remainingMs = levelMs();
    releaseWakeLock();
  }

  function jumpLevel(delta) {
    const newLevel = level + delta;
    if (newLevel < 0 || newLevel >= config.blinds.length) return;
    level = newLevel;
    setRemaining(levelMs());
    changed();
  }

  /** Advances through all level ends that passed since the last tick. */
  function tick() {
    if (running) {
      let advanced = false;
      while (running && endAt <= Date.now()) {
        advanced = true;
        if (level + 1 >= config.blinds.length) {
          // same as the app: after the last level the tournament is reset and paused
          resetTournament();
        } else {
          level++;
          endAt += levelMs();
        }
      }
      if (advanced) {
        changed();
        return;
      }
    }
    render();
  }

  // ---------------------------------------------------------------- audio

  let audioCtx = null;
  const buffers = {};
  let scheduled = [];

  function ensureAudioContext() {
    if (audioCtx) return audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    audioCtx = new Ctx();
    Object.entries(SOUND_FILES).forEach(([name, url]) => {
      fetch(url)
        .then((r) => {
          if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
          return r.arrayBuffer();
        })
        .then((data) => new Promise((resolve, reject) => audioCtx.decodeAudioData(data, resolve, reject)))
        .then((buffer) => {
          buffers[name] = buffer;
          scheduleSounds();
        })
        .catch((e) => console.warn("Could not load sound", e));
    });
    return audioCtx;
  }

  /** Must run inside a user gesture, otherwise browsers keep the audio context muted. */
  function unlockAudio() {
    const ctx = ensureAudioContext();
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
  }

  function cancelScheduledSounds() {
    // Only sources that have not started yet are cancelled - a sound that already
    // plays is allowed to finish, like SoundPool does in the app.
    const now = audioCtx ? audioCtx.currentTime : 0;
    scheduled = scheduled.filter((s) => {
      if (s.when > now) {
        try {
          s.source.stop();
        } catch (e) {
          /* not started */
        }
        return false;
      }
      return now < s.when + s.duration;
    });
  }

  function playAt(name, whenMsFromNow) {
    const buffer = buffers[name];
    if (!buffer || whenMsFromNow < -50) return;
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(audioCtx.destination);
    const when = audioCtx.currentTime + Math.max(0, whenMsFromNow) / 1000;
    source.start(when);
    scheduled.push({ source, when, duration: buffer.duration });
  }

  /** Schedules warning + countdown for the current and all following levels. */
  function scheduleSounds() {
    if (!audioCtx) return;
    cancelScheduledSounds();
    if (!running || !config.soundEnabled) return;

    const warningMs = config.minPerWarning * 60 * 1000;
    let levelEndFromNow = remaining();
    for (let i = level; i < config.blinds.length; i++) {
      if (warningMs > 0 && warningMs < levelMs()) playAt("warning", levelEndFromNow - warningMs);
      playAt("countdown", levelEndFromNow - COUNTDOWN_LEAD_SECONDS * 1000);
      levelEndFromNow += levelMs();
    }
  }

  // ---------------------------------------------------------------- wake lock

  let wakeLock = null;

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || wakeLock || document.visibilityState !== "visible") return;
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    } catch (e) {
      console.info("Screen wake lock not available", e);
    }
  }

  function releaseWakeLock() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  // ---------------------------------------------------------------- timer view

  const $ = (id) => document.getElementById(id);
  const els = {
    level: $("level-label"),
    small: $("small-blind"),
    big: $("big-blind"),
    time: $("time-left"),
    playPause: $("play-pause"),
    prev: $("prev"),
    next: $("next"),
  };

  function formatTime(ms) {
    const total = Math.ceil(ms / 1000);
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }

  function render() {
    const ms = remaining();
    const small = config.blinds[level];
    const time = formatTime(ms);
    const warningMs = config.minPerWarning * 60 * 1000;

    els.level.textContent = `Level ${level + 1} / ${config.blinds.length}`;
    els.small.textContent = small;
    els.big.textContent = small * 2;
    els.time.textContent = time;
    els.time.classList.toggle("countdown", ms <= COUNTDOWN_LEAD_SECONDS * 1000);
    els.time.classList.toggle("warning", warningMs > 0 && warningMs < levelMs() && ms <= warningMs && ms > COUNTDOWN_LEAD_SECONDS * 1000);
    els.playPause.textContent = running ? "Pause" : "Play";
    els.playPause.classList.toggle("running", running);
    els.playPause.setAttribute("aria-pressed", String(running));
    els.prev.disabled = level === 0;
    els.next.disabled = level >= config.blinds.length - 1;
    document.title = running ? `${time} · ${small}/${small * 2} · VSCP` : "VSCP Poker Timer";
  }

  /** Call after every change of the timer or the config. */
  function changed() {
    render();
    renderRoundsHighlight();
    scheduleSounds();
    saveState();
  }

  els.playPause.addEventListener("click", () => (running ? pause() : start()));
  els.prev.addEventListener("click", () => jumpLevel(-1));
  els.next.addEventListener("click", () => jumpLevel(1));

  document.addEventListener("keydown", (e) => {
    if (settingsDialog.open || e.target.closest("input, button, textarea, select")) return;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      running ? pause() : start();
    } else if (e.key === "ArrowLeft") {
      jumpLevel(-1);
    } else if (e.key === "ArrowRight") {
      jumpLevel(1);
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (running) requestWakeLock();
      tick();
    } else {
      saveState();
    }
  });
  window.addEventListener("pagehide", saveState);

  // ---------------------------------------------------------------- settings view

  const settingsDialog = $("settings");
  const minPerRoundInput = $("min-per-round");
  const minPerWarningInput = $("min-per-warning");
  const soundEnabledInput = $("sound-enabled");
  const roundsList = $("rounds");
  const removeRoundButton = $("remove-round");

  /** Same step sizes as the +/- buttons in the app. */
  function increaseStep(small) {
    if (small < 50) return 1;
    if (small < 100) return 5;
    if (small < 500) return 10;
    if (small < 1000) return 50;
    return 100;
  }

  function fillCommonSettings() {
    minPerRoundInput.value = config.minPerRound;
    minPerWarningInput.value = config.minPerWarning;
    soundEnabledInput.checked = config.soundEnabled;
  }

  function setBlind(index, value) {
    config.blinds[index] = Math.max(1, value);
    saveConfig();
    updateRoundRow(index);
    markDuplicates();
    changed();
  }

  function createRoundRow(index) {
    const li = document.createElement("li");
    li.className = "round";

    const id = document.createElement("span");
    id.className = "round-id";

    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "btn step";
    minus.textContent = "\u2212";
    minus.addEventListener("click", () => {
      const small = config.blinds[index];
      setBlind(index, small - increaseStep(small));
    });

    const input = document.createElement("input");
    input.type = "number";
    input.min = "1";
    input.step = "1";
    input.inputMode = "numeric";
    input.addEventListener("input", () => {
      const value = Number.parseInt(input.value, 10);
      if (Number.isFinite(value) && value >= 1) setBlind(index, value);
    });
    input.addEventListener("change", () => updateRoundRow(index)); // restores an invalid entry

    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "btn step";
    plus.textContent = "+";
    plus.addEventListener("click", () => {
      const small = config.blinds[index];
      setBlind(index, small + increaseStep(small));
    });

    const sep = document.createElement("span");
    sep.className = "sep";
    sep.textContent = "/";

    const big = document.createElement("span");
    big.className = "big";

    li.append(id, minus, input, plus, sep, big);
    return li;
  }

  function updateRoundRow(index) {
    const li = roundsList.children[index];
    if (!li) return;
    const padLength = Math.ceil(config.blinds.length / 10) + 1; // as in the app
    const small = config.blinds[index];
    li.querySelector(".round-id").textContent = `Round ${String(index + 1).padStart(padLength, "0")}`;
    const input = li.querySelector("input");
    if (document.activeElement !== input || Number.parseInt(input.value, 10) !== small) input.value = small;
    input.setAttribute("aria-label", `Small blind of round ${index + 1}`);
    li.querySelector(".big").textContent = small * 2;
  }

  function markDuplicates() {
    Array.from(roundsList.children).forEach((li, index) => {
      const small = config.blinds[index];
      const duplicate = config.blinds.filter((b) => b === small).length > 1;
      const input = li.querySelector("input");
      input.classList.toggle("duplicate", duplicate);
      input.title = duplicate ? "Duplicate blind value" : "";
    });
  }

  function renderRoundsHighlight() {
    Array.from(roundsList.children).forEach((li, index) => li.classList.toggle("current", index === level));
  }

  function renderRounds() {
    roundsList.replaceChildren(...config.blinds.map((_, index) => createRoundRow(index)));
    config.blinds.forEach((_, index) => updateRoundRow(index));
    markDuplicates();
    renderRoundsHighlight();
    removeRoundButton.disabled = config.blinds.length <= 1;
  }

  function blindsChanged() {
    if (level >= config.blinds.length) {
      level = config.blinds.length - 1;
      setRemaining(levelMs());
    }
    saveConfig();
    renderRounds();
    changed();
  }

  $("add-round").addEventListener("click", () => {
    const last = config.blinds[config.blinds.length - 1];
    config.blinds.push(last ? last * 2 : 1);
    blindsChanged();
    roundsList.lastElementChild?.scrollIntoView({ block: "nearest" });
  });

  removeRoundButton.addEventListener("click", () => {
    if (config.blinds.length <= 1) return;
    config.blinds.pop();
    blindsChanged();
  });

  minPerRoundInput.addEventListener("change", () => {
    const newMin = toPositiveInt(minPerRoundInput.value, config.minPerRound, 1);
    const oldMin = config.minPerRound;
    minPerRoundInput.value = newMin;
    if (newMin === oldMin) return;
    config.minPerRound = newMin;
    // same rule as the app: more time extends the running level, less time restarts it
    setRemaining(newMin > oldMin ? remaining() + (newMin - oldMin) * 60 * 1000 : levelMs());
    saveConfig();
    changed();
  });

  minPerWarningInput.addEventListener("change", () => {
    config.minPerWarning = toPositiveInt(minPerWarningInput.value, config.minPerWarning, 0);
    minPerWarningInput.value = config.minPerWarning;
    saveConfig();
    changed();
  });

  soundEnabledInput.addEventListener("change", () => {
    config.soundEnabled = soundEnabledInput.checked;
    if (config.soundEnabled) unlockAudio();
    saveConfig();
    changed();
  });

  $("reset-defaults").addEventListener("click", () => {
    if (!window.confirm("Reset round minutes, warning minutes and all blind levels to the defaults?")) return;
    config.minPerRound = DEFAULT_CONFIG.minPerRound;
    config.minPerWarning = DEFAULT_CONFIG.minPerWarning;
    config.soundEnabled = DEFAULT_CONFIG.soundEnabled;
    config.blinds = [...DEFAULT_CONFIG.blinds];
    level = Math.min(level, config.blinds.length - 1);
    setRemaining(levelMs());
    fillCommonSettings();
    blindsChanged();
  });

  $("open-settings").addEventListener("click", () => {
    fillCommonSettings();
    renderRounds();
    settingsDialog.showModal();
  });

  // ---------------------------------------------------------------- boot

  render();
  setInterval(tick, 250);
})();

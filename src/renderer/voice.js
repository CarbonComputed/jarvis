'use strict';

(function () {
  const synth = window.speechSynthesis;

  const STATE = {
    OFF: 'off',
    LOADING: 'loading',
    LISTENING: 'listening',
    HOT: 'hot',
    TRANSCRIBING: 'transcribing',
    ERROR: 'error',
  };

  let state = STATE.OFF;
  let wakeWord = 'jarvis';
  let activated = false;
  let activationTimeoutId = null;
  let vad = null;
  let transcriber = null;
  let transcriberPromise = null;
  let suppressDuringSpeak = false;
  let lastError = null;

  const ACTIVATION_WINDOW_MS = 8000;
  const VAD_BASE = new URL('./voice-assets/', document.baseURI).href;
  const ORT_BASE_VAD = new URL('./voice-assets/ort-vad/', document.baseURI).href;
  const ORT_BASE_TRANSFORMERS = new URL('./voice-assets/ort-transformers/', document.baseURI).href;
  const WHISPER_MODEL = 'onnx-community/whisper-tiny.en';

  const labelEl = () => document.getElementById('voice-label');
  const transcriptEl = () => document.getElementById('voice-transcript');
  const dotEl = () => document.getElementById('voice-dot');

  function setStatus(text, color) {
    const l = labelEl();
    if (l) l.textContent = text;
    const d = dotEl();
    if (d && color) {
      d.style.background = color;
      d.style.boxShadow = `0 0 8px ${color}`;
    }
  }

  function setTranscript(text) {
    const t = transcriptEl();
    if (t) t.textContent = text || '';
  }

  function renderProbBar(p) {
    const n = Math.max(0, Math.min(10, Math.round(p * 10)));
    return '█'.repeat(n) + '░'.repeat(10 - n);
  }

  function setState(next, msg, color) {
    state = next;
    if (msg !== undefined) setStatus(msg, color);
  }

  function speak(text) {
    if (!synth) return;
    try {
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 1.05;
      u.pitch = 1.0;
      u.volume = 0.9;
      suppressDuringSpeak = true;
      u.onend = () => {
        setTimeout(() => { suppressDuringSpeak = false; }, 300);
      };
      u.onerror = () => { suppressDuringSpeak = false; };
      synth.speak(u);
    } catch (_) {
      suppressDuringSpeak = false;
    }
  }

  function waitForTransformers() {
    return new Promise((resolve, reject) => {
      if (window.transformers) return resolve(window.transformers);
      const t = setTimeout(
        () => reject(new Error('Transformers.js failed to load (timeout).')),
        15000
      );
      window.addEventListener(
        'transformers-ready',
        () => {
          clearTimeout(t);
          resolve(window.transformers);
        },
        { once: true }
      );
    });
  }

  async function loadTranscriber(onProgress) {
    if (transcriber) return transcriber;
    if (transcriberPromise) return transcriberPromise;

    transcriberPromise = (async () => {
      const tf = await waitForTransformers();
      tf.env.allowLocalModels = false;
      tf.env.allowRemoteModels = true;
      tf.env.useBrowserCache = true;
      try {
        if (tf.env.backends && tf.env.backends.onnx && tf.env.backends.onnx.wasm) {
          tf.env.backends.onnx.wasm.wasmPaths = ORT_BASE_TRANSFORMERS;
          tf.env.backends.onnx.wasm.numThreads = 1;
        }
      } catch (e) {
        console.warn('[voice] could not set ORT wasmPaths', e);
      }

      const t = await tf.pipeline('automatic-speech-recognition', WHISPER_MODEL, {
        dtype: 'fp32',
        device: 'wasm',
        progress_callback: (p) => {
          if (!p) return;
          if (p.status === 'progress' && typeof p.progress === 'number') {
            onProgress && onProgress(p.progress, p.file || '');
          } else if (p.status === 'done') {
            onProgress && onProgress(100, p.file || '');
          } else if (p.status === 'ready') {
            onProgress && onProgress(100, '');
          }
        },
      });
      transcriber = t;
      return t;
    })();

    return transcriberPromise;
  }

  function loadVad() {
    if (!window.vad) throw new Error('VAD library not loaded');
    return window.vad;
  }

  async function start(settings) {
    if (state !== STATE.OFF) return;
    wakeWord = ((settings && settings.voiceWakeWord) || 'jarvis').toLowerCase();

    setState(STATE.LOADING, 'Loading voice engine…', '#fcd34d');

    try {
      await loadTranscriber((pct, file) => {
        const f = file ? ` ${file.split('/').pop()}` : '';
        setStatus(`Downloading model${f}: ${Math.round(pct)}%`, '#fcd34d');
      });
    } catch (e) {
      lastError = e;
      console.error('[voice] transcriber load failed', e);
      setState(STATE.ERROR, `Model load failed: ${e.message || e}`, '#fca5a5');
      return;
    }

    try {
      const vadMod = loadVad();
      let speechStartedAt = 0;
      let lastFrameLog = 0;

      vad = await vadMod.MicVAD.new({
        baseAssetPath: VAD_BASE,
        onnxWASMBasePath: ORT_BASE_VAD,
        model: 'v5',
        positiveSpeechThreshold: 0.5,
        negativeSpeechThreshold: 0.35,
        minSpeechFrames: 3,
        redemptionFrames: 12,
        preSpeechPadFrames: 6,
        onFrameProcessed: (probs) => {
          if (!probs) return;
          const p = probs.isSpeech;
          const now = Date.now();
          const t = transcriptEl();
          const cur = t ? t.textContent || '' : '';
          if (
            (state === STATE.LISTENING || state === STATE.HOT) &&
            (!cur || /^[█░]/.test(cur))
          ) {
            setTranscript(`${renderProbBar(p)} ${p.toFixed(2)}`);
          }
          if (p > 0.3 && now - lastFrameLog > 500) {
            lastFrameLog = now;
            console.log(`[voice] VAD frame prob=${p.toFixed(3)}`);
          }
          if (speechStartedAt && now - speechStartedAt > 12000) {
            console.warn('[voice] VAD stuck on speech for 12s — forcing reset');
            speechStartedAt = 0;
            try { vad.pause(); vad.start(); } catch (_) {}
            setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
          }
        },
        onSpeechStart: () => {
          speechStartedAt = Date.now();
          console.log('[voice] VAD speechStart');
          if (suppressDuringSpeak) return;
          if (state === STATE.LISTENING || state === STATE.HOT) {
            const label = activated ? '● Recording…' : '● Hearing speech…';
            setStatus(label, activated ? '#7aa2ff' : '#a6c1ff');
          }
        },
        onSpeechRealStart: () => {
          console.log('[voice] VAD speechRealStart (passed minSpeechFrames)');
        },
        onSpeechEnd: async (audio) => {
          const samples = audio ? audio.length : 0;
          const seconds = (samples / 16000).toFixed(2);
          console.log(`[voice] VAD speechEnd (${samples} samples, ${seconds}s)`);
          speechStartedAt = 0;
          if (suppressDuringSpeak) return;
          await transcribeAndHandle(audio);
        },
        onVADMisfire: () => {
          console.log('[voice] VAD misfire (speech too short, ignored)');
          speechStartedAt = 0;
          if (state === STATE.LISTENING || state === STATE.HOT) {
            const label = activated ? '✓ Yes?' : `Listening for "${wakeWord}…"`;
            const color = activated ? '#7aa2ff' : '#6ee7b7';
            setStatus(label, color);
          }
        },
      });
      await vad.start();
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
    } catch (e) {
      lastError = e;
      console.error('[voice] VAD failed', e);
      const msg = (e && e.message) || String(e);
      if (/Permission|NotAllowed|denied/i.test(msg)) {
        setState(STATE.ERROR, 'Microphone permission denied', '#fca5a5');
      } else {
        setState(STATE.ERROR, `Mic error: ${msg}`, '#fca5a5');
      }
    }
  }

  async function transcribeAndHandle(audioFloat32) {
    if (!transcriber) {
      console.warn('[voice] transcribeAndHandle called but transcriber not loaded yet');
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }
    const samples = audioFloat32 ? audioFloat32.length : 0;
    const seconds = (samples / 16000).toFixed(2);
    console.log(`[voice] transcribe start (${samples} samples, ${seconds}s)`);
    setState(STATE.TRANSCRIBING, `… transcribing ${seconds}s`, '#a6c1ff');
    const t0 = performance.now();
    let result;
    try {
      result = await transcriber(audioFloat32, {
        chunk_length_s: 30,
        stride_length_s: 0,
        return_timestamps: false,
      });
    } catch (e) {
      console.error('[voice] transcribe error', e);
      setState(STATE.ERROR, `Transcribe error: ${e.message || e}`, '#fca5a5');
      setTimeout(() => {
        setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      }, 2500);
      return;
    }
    const dt = ((performance.now() - t0) / 1000).toFixed(2);
    console.log(`[voice] transcribe done in ${dt}s →`, JSON.stringify(result));

    let text = (result && result.text ? String(result.text) : '').trim();
    text = text.replace(/^[\s.,!?-]+|[\s.,!?-]+$/g, '');
    if (!text) {
      console.log('[voice] transcribe returned empty text');
      setStatus(`(no speech) — Listening for "${wakeWord}…"`, '#6ee7b7');
      state = STATE.LISTENING;
      return;
    }
    console.log(`[voice] heard text: "${text}" (activated=${activated}, wake="${wakeWord}")`);

    const lowered = text.toLowerCase();
    setTranscript(text);

    if (!activated) {
      const idx = findWakeWord(lowered);
      console.log(`[voice] wake-word search idx=${idx}`);
      if (idx >= 0) {
        const tail = lowered.slice(idx + wakeWord.length).replace(/^[\s.,!?-]+/, '');
        console.log(`[voice] wake-word matched, tail="${tail}"`);
        activate();
        if (tail) {
          handleCommand(tail);
        } else {
          setStatus('✓ Yes?', '#7aa2ff');
        }
      } else {
        console.log(`[voice] no wake word in "${lowered}" — ignoring`);
        setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      }
      return;
    }

    const stripped = stripWakePrefix(lowered);
    console.log(`[voice] activated branch, stripped="${stripped}"`);
    handleCommand(stripped);
  }

  function findWakeWord(text) {
    const idx = text.indexOf(wakeWord);
    if (idx >= 0) return idx;
    const fuzz = text.match(/\b(?:jar+v?is|jarvi|jarvas|jarbis|jervis|driver-?s)\b/);
    if (fuzz) return text.indexOf(fuzz[0]);
    return -1;
  }

  function stripWakePrefix(text) {
    text = text.replace(/^[\s.,!?-]+/, '');
    if (text.startsWith(wakeWord)) return text.slice(wakeWord.length).replace(/^[\s.,!?-]+/, '');
    return text;
  }

  function activate() {
    activated = true;
    setState(STATE.HOT, '✓ Yes?', '#7aa2ff');
    if (activationTimeoutId) clearTimeout(activationTimeoutId);
    activationTimeoutId = setTimeout(() => {
      activated = false;
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
    }, ACTIVATION_WINDOW_MS);
  }

  async function stop() {
    if (vad) {
      try { vad.pause(); } catch (_) {}
      try { await vad.destroy(); } catch (_) {}
      vad = null;
    }
    activated = false;
    if (activationTimeoutId) clearTimeout(activationTimeoutId);
    setState(STATE.OFF, 'Voice off', '#6b7280');
    setTranscript('');
  }

  async function applySettings(s) {
    if (!s) return;
    const newWake = (s.voiceWakeWord || 'jarvis').toLowerCase();
    wakeWord = newWake;
    if (s.voiceEnabled && state === STATE.OFF) {
      await start(s);
    } else if (!s.voiceEnabled && state !== STATE.OFF) {
      await stop();
    } else if (s.voiceEnabled && (state === STATE.LISTENING || state === STATE.HOT)) {
      setStatus(`Listening for "${wakeWord}…"`, '#6ee7b7');
    }
  }

  function announceCompletion(workspaceLabel) {
    speak(`${workspaceLabel} just finished.`);
  }

  function similarity(a, b) {
    a = (a || '').toLowerCase();
    b = (b || '').toLowerCase();
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.includes(b) || b.includes(a)) return 0.9;
    const aWords = new Set(a.split(/[\s_-]+/));
    const bWords = new Set(b.split(/[\s_-]+/));
    let common = 0;
    for (const w of aWords) if (bWords.has(w)) common++;
    return common / Math.max(aWords.size, bWords.size, 1);
  }

  function findWorkspace(query) {
    const wss = (window.JarvisRenderer && window.JarvisRenderer.getWorkspaces()) || [];
    if (!query) return null;
    let best = null;
    let bestScore = 0;
    for (const ws of wss) {
      const candidates = [ws.label, ...(ws.folders || []).map((f) => f.split('/').pop())];
      for (const c of candidates) {
        const s = similarity(c, query);
        if (s > bestScore) {
          bestScore = s;
          best = ws;
        }
      }
    }
    return bestScore > 0.45 ? best : null;
  }

  function extractMode(text) {
    let mode = null;
    const ideRe = /\b(?:in\s+chat|in\s+the\s+(?:chat|sidebar|ide)|via\s+chat)\b/i;
    const bgRe = /\b(?:in\s+(?:the\s+)?background|in\s+headless|silently)\b/i;
    if (ideRe.test(text)) {
      mode = 'ide';
      text = text.replace(ideRe, '').replace(/\s{2,}/g, ' ').trim();
    } else if (bgRe.test(text)) {
      mode = 'headless';
      text = text.replace(bgRe, '').replace(/\s{2,}/g, ' ').trim();
    }
    return { text, mode };
  }

  function parseDispatch(text) {
    const { text: cleanText, mode } = extractMode(text);
    let m =
      cleanText.match(/^(?:tell|ask)\s+(.+?)\s+(?:to\s+)?(.+)$/i) ||
      cleanText.match(/^in\s+(.+?)[,:]\s+(.+)$/i) ||
      cleanText.match(/^(?:in|on)\s+(.+?)\s+(.+)$/i) ||
      cleanText.match(/^(.+?)[,:]\s+(.+)$/);
    if (!m) {
      console.log(`[voice] parseDispatch: no regex matched "${cleanText}"`);
      return null;
    }
    const wsName = m[1].trim();
    const prompt = m[2].trim();
    if (!wsName || !prompt) {
      console.log(`[voice] parseDispatch: empty wsName or prompt (ws="${wsName}", prompt="${prompt}")`);
      return null;
    }
    const ws = findWorkspace(wsName);
    if (!ws) {
      console.log(`[voice] parseDispatch: no workspace match for "${wsName}"`);
      return null;
    }
    console.log(`[voice] parseDispatch matched: ws=${ws.label}, prompt="${prompt}", mode=${mode || 'default'}`);
    return { ws, prompt, mode };
  }

  function dispatchToAgent(ws, prompt, mode) {
    const where = mode === 'ide' ? `${ws.label} chat` : ws.label;
    console.log(`[voice] dispatchToAgent → ws.label=${ws.label}, folder=${ws.primaryFolder}, mode=${mode || 'default'}`);
    speak(`Sending to ${where}.`);
    window.JarvisRenderer.setFooter(`→ ${where}: "${prompt}"`, 6000);
    setTranscript(`→ ${where}: ${prompt}`);
    const opts = mode ? { mode } : {};
    window.jarvis.sendToAgent(ws.primaryFolder, prompt, opts).then((r) => {
      console.log(`[voice] sendToAgent returned`, JSON.stringify(r));
      if (!r || !r.ok) {
        const err = (r && r.error) || 'unknown error';
        const usedMode = (r && r.mode) || mode || 'unknown';
        console.error('[voice] sendToAgent failed', r);
        window.JarvisRenderer.setFooter(
          `✗ Agent dispatch failed (${usedMode}): ${err}`,
          14000,
        );
        if (r && r.needsAccessibility) {
          speak(`I need accessibility access. I'll open System Settings now.`);
          window.jarvis.openAccessibilitySettings();
        } else if (/not logged in/i.test(err)) {
          speak(
            `Cursor agent isn't logged in. Switch to IDE mode in settings, or click the amber banner to log in.`,
          );
        } else if (/not found/i.test(err) || /CLI/i.test(err)) {
          speak(
            `The cursor agent CLI isn't installed. Switch to IDE mode in settings, or install it first.`,
          );
        } else if (/focus failed/i.test(err)) {
          speak(
            `I couldn't focus the ${ws.label} window. Make sure Cursor is running with that workspace open.`,
          );
        } else if (/keystroke failed/i.test(err)) {
          speak(
            `Cursor accepted focus but the keystroke failed. Check accessibility for Jarvis.`,
          );
        } else {
          speak(`Sorry, I couldn't reach ${ws.label}. ${err}`);
        }
      }
    });
    activated = false;
    setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
  }

  function handleCommand(text) {
    console.log(`[voice] handleCommand("${text}")`);
    if (!text) {
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }
    text = text.replace(/[?!.,]+$/, '').trim();
    if (!text) {
      console.log('[voice] handleCommand: text empty after trim');
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }

    if (/^(?:hide|hide yourself|hide hud|disappear)$/i.test(text)) {
      window.jarvis.hide();
      speak('Hiding.');
      activated = false;
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }
    if (/^(?:list|status|what.*workspaces?)$/i.test(text)) {
      const wss = window.JarvisRenderer.getWorkspaces();
      const names = wss.slice(0, 5).map((w) => w.label).join(', ');
      speak(`I'm watching ${wss.length} workspaces. ${names}.`);
      activated = false;
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }
    if (/^(?:quiet|stop listening|stop|never mind|nevermind|sleep)$/i.test(text)) {
      window.jarvis.setSetting('voiceEnabled', false);
      speak('Going quiet.');
      return;
    }

    const dispatch = parseDispatch(text);
    if (dispatch) {
      dispatchToAgent(dispatch.ws, dispatch.prompt, dispatch.mode);
      return;
    }

    const focusMatch =
      text.match(/^(?:open|switch to|go to|jump to|focus|show)\s+(.+)$/i) ||
      text.match(/^(.+)\s+(?:please)$/i);
    if (focusMatch) {
      const target = focusMatch[1].trim();
      const ws = findWorkspace(target);
      if (ws) {
        speak(`Opening ${ws.label}.`);
        window.JarvisRenderer.jumpTo(ws);
        activated = false;
        setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
        return;
      }
      speak(`I didn't find a workspace matching ${target}.`);
      activated = false;
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }

    const wsMatch = findWorkspace(text);
    if (wsMatch) {
      speak(`Opening ${wsMatch.label}.`);
      window.JarvisRenderer.jumpTo(wsMatch);
      activated = false;
      setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
      return;
    }

    const { text: cleanText, mode: bareMode } = extractMode(text);
    const active = pickActiveWorkspace();
    if (active) {
      dispatchToAgent(active, cleanText, bareMode);
      return;
    }

    speak(`I didn't catch a workspace. Try "in repo, do something".`);
    activated = false;
    setState(STATE.LISTENING, `Listening for "${wakeWord}…"`, '#6ee7b7');
  }

  function pickActiveWorkspace() {
    const wss = (window.JarvisRenderer && window.JarvisRenderer.getWorkspaces()) || [];
    if (!wss.length) return null;
    return wss[0];
  }

  window.JarvisVoice = {
    start,
    stop,
    applySettings,
    announceCompletion,
    speak,
    getState: () => state,
    getError: () => lastError,
  };
})();

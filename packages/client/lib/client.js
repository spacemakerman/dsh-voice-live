/* deepseek-voice-mode UI — Antigravity-inspired Live Voice adapted to DeepSeek Harness composer. */
window.__ModuleLoader__.load({
  id: "deepseek-voice-mode",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    require("react");
    var inject = ["slots", "timer"];

    function apply(ctx) {
      var React = require("react");
      if (!React) { console.error('[dsvm] missing react'); return; }

      /* ============ reactive store ============ */
      var listeners = [];
      function createStore(init) {
        var v = init;
        return {
          get: function () { return v; },
          set: function (patch) {
            var changed = false;
            for (var k in patch) {
              if (Object.prototype.hasOwnProperty.call(patch, k) && v[k] !== patch[k]) {
                v[k] = patch[k];
                changed = true;
              }
            }
            if (!changed) return;
            for (var i = 0; i < listeners.length; i++) {
              try { listeners[i](v); } catch (e) {}
            }
          },
        };
      }
      function subscribe(fn) {
        listeners.push(fn);
        return function () {
          var i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      }
      var store = createStore({
        phase: 'disconnected',   // disconnected|ready|connecting|listening|thinking|speaking
        liveActive: false,       // true while user is inside an active live voice call
        callStartedAt: 0,        // timestamp (ms) when current live call started
        callElapsedSec: 0,       // integer seconds for call timer display
        powered: null,           // null = unknown until first state.get
        helperReady: false,
        muted: false,            // host engine muted/disabled
        userMuted: false,        // mic paused during live call (call stays open)
        partial: '',
        lastCommitted: '',
        captions: [],
        threads: [],
        speakingText: '',
        speakProgress: 0,        // 0..1 synchronized with AudioContext playback
        level: 0,                // 0..1 live mic or playback level
        hotkey: '',
        models: { stt: 'gemini-transcribe-live-1', tts: 'gemini-3.8-flash-lite-tts', voice: 'Kore' },
        activeSessionId: '',     // chat sessionId currently bound to live call
        errorText: '',
        drawerOpen: false,       // expandable captions/threads drawer inside dock
        dockCount: 0,            // how many conversation.input.dock instances are mounted
      });

      var lastLocalTransitionAt = 0;
      var liveGen = 0;
      var callTimerDisposer = null;
      var waveBarsRef = [];      // DOM refs for smooth rAF waveform bars (no React churn)
      var miniWaveBarsRef = [];  // DOM refs for compact button mini-waveform
      var glowTargetRef = null;  // LiveVoiceDock wrapper for audio-reactive aurora glow
      var cardRef = null;        // DSH composer card for ambient lit border
      var animRaf = 0;
      var speakSync = { active: false, ctxStart: 0, duration: 0, text: '' };
      var wavePhase = 0;

      function markLocal(patch) {
        lastLocalTransitionAt = Date.now();
        store.set(patch);
      }

      /* ============ HTTP RPC transport ============ */
      function rpc(method, args) {
        if (typeof fetch !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'no_fetch', message: 'fetch недоступен' } });
        }
        return fetch('/__dsh-voice/rpc/' + method, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: args === undefined ? '{}' : JSON.stringify(args),
        }).then(function (r) { return r.json(); }).catch(function (e) {
          return { ok: false, error: { code: 'network', message: String(e && e.message || e) } };
        });
      }

      /* ============ capability probes ============ */
      var probed = null;
      function probe() {
        if (probed) return probed;
        var problems = [];
        try {
          if (!globalThis.navigator || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) problems.push('микрофон');
          if (typeof globalThis.WebSocket !== 'function') problems.push('WebSocket');
          if (!globalThis.AudioContext && !globalThis.webkitAudioContext) problems.push('AudioContext');
          if (!globalThis.Blob || !globalThis.URL || !URL.createObjectURL) problems.push('AudioWorklet');
        } catch (e) { problems.push('проверка браузера'); }
        probed = problems;
        if (problems.length) store.set({ errorText: 'Требуется: ' + problems.join(', ') });
        return problems;
      }

      /* ============ call duration timer ============ */
      function startCallTimer() {
        stopCallTimer();
        var started = Date.now();
        store.set({ callStartedAt: started, callElapsedSec: 0 });
        callTimerDisposer = ctx.interval(function () {
          if (!store.get().liveActive) { stopCallTimer(); return; }
          store.set({ callElapsedSec: Math.max(0, Math.floor((Date.now() - started) / 1000)) });
        }, 1000);
      }
      function stopCallTimer() {
        if (callTimerDisposer) { try { callTimerDisposer(); } catch (e) {} callTimerDisposer = null; }
        store.set({ callStartedAt: 0, callElapsedSec: 0 });
      }
      function formatDuration(sec) {
        var s = Math.max(0, Math.floor(sec || 0));
        var m = Math.floor(s / 60);
        var r = s % 60;
        return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
      }

      /* ============ WebSocket session (audio leg) ============ */
      var net = { ws: null, backoffMs: 500, closedByUs: false, pingDisposer: null, waiters: [], helloToken: '' };
      function wsSend(obj) {
        if (net.ws && net.ws.readyState === 1) {
          try { net.ws.send(JSON.stringify(obj)); } catch (e) {}
        }
      }
      // DSH Desktop serves the page from dsh-app://app/ (host "app" is not a
      // network address). Its injected transport advertises the real loopback
      // host; Electron's main process adds the private auth cookie to this
      // WS://127.0.0.1 request. Plain Web-hosted DSH keeps using location.host.
      function voiceWsUrl(token) {
        var transport = globalThis.__DSH_TRANSPORT__;
        if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl) {
          try {
            var base = new URL(transport.streamBaseUrl);
            var scheme = base.protocol === 'https:' ? 'wss:' : 'ws:';
            return scheme + '//' + base.host + '/__dsh-voice/ws?t=' + encodeURIComponent(token);
          } catch (e) {}
        }
        var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
        return proto + location.host + '/__dsh-voice/ws?t=' + encodeURIComponent(token);
      }
      function resolveWaiters(ok) {
        var w = net.waiters;
        net.waiters = [];
        for (var i = 0; i < w.length; i++) {
          try { w[i](ok); } catch (e) {}
        }
      }
      function wsReady(timeoutMs) {
        if (net.ws && net.ws.readyState === 1) return Promise.resolve(true);
        var wait = timeoutMs || 5000;
        return new Promise(function (resolve) {
          net.waiters.push(resolve);
          connectWs();
          ctx.timeout(function () {
            var i = net.waiters.indexOf(resolve);
            if (i >= 0) {
              net.waiters.splice(i, 1);
              resolve(false);
            }
          }, wait);
        });
      }
      function connectWs() {
        var problems = probe();
        if (problems.length || typeof WebSocket !== 'function') {
          resolveWaiters(false);
          return;
        }
        if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
        net.closedByUs = false;
        rpc('voice.handshake').then(function (res) {
          if (!res || !res.ok || !res.token) {
            scheduleReconnect();
            return;
          }
          var ws;
          try { ws = new WebSocket(voiceWsUrl(res.token)); }
          catch (e) { scheduleReconnect(); return; }
          net.ws = ws;
          net.helloToken = res.token;
          ws.onopen = function () {
            net.backoffMs = 500;
            if (!store.get().liveActive && store.get().phase === 'disconnected') {
              store.set({ phase: 'ready' });
            }
            wsSend({ type: 'hello', proto: 1, token: net.helloToken });
            wsSend({ type: 'ping', ts: Date.now() });
            resolveWaiters(true);
            if (net.pingDisposer) net.pingDisposer();
            net.pingDisposer = ctx.interval(function () {
              wsSend({ type: 'ping', ts: Date.now() });
            }, 10000);
          };
          ws.onmessage = function (ev) {
            var msg = null;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            handleServer(msg);
          };
          ws.onclose = function () {
            if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
            net.ws = null;
            stopMic();
            resetPlayback();
            if (!net.closedByUs) {
              if (store.get().liveActive) {
                store.set({ phase: 'connecting', errorText: 'Связь прервалась, переподключаюсь…' });
              }
              scheduleReconnect();
            } else {
              refreshState();
            }
          };
          ws.onerror = function () {};
        });
      }
      function disconnectWs() {
        net.closedByUs = true;
        resolveWaiters(false);
        if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
        if (net.ws) { try { net.ws.close(1000, 'power off'); } catch (e) {} net.ws = null; }
        stopMic();
        resetPlayback();
      }
      function scheduleReconnect() {
        if (!store.get().liveActive) store.set({ phase: 'disconnected' });
        var delay = net.backoffMs;
        net.backoffMs = Math.min(net.backoffMs * 2, 8000);
        ctx.timeout(function () {
          refreshState().then(function (st) {
            if (st && st.helperReady) connectWs();
          });
        }, delay);
      }

      /* ============ server message handler ============ */
      function resumeListeningAfterSpeech() {
        var st = store.get();
        speakSync.active = false;
        speakSync.duration = 0;
        if (st.liveActive && !st.userMuted) {
          markLocal({ phase: 'listening', speakingText: '', speakProgress: 0 });
          if (!mic.stream) startMic();
        } else if (st.liveActive && st.userMuted) {
          markLocal({ phase: 'ready', speakingText: '', speakProgress: 0 });
        } else {
          markLocal({ phase: st.helperReady ? 'ready' : 'disconnected', speakingText: '', speakProgress: 0 });
        }
      }
      function handleServer(msg) {
        if (!msg || typeof msg.type !== 'string') return;
        var st = store.get();
        switch (msg.type) {
          case 'ready':
            if (!st.liveActive && st.phase !== 'connecting') {
              store.set({ phase: 'ready' });
            }
            break;
          case 'session.state':
            if (msg.state === 'listening') {
              if (!st.userMuted && st.phase !== 'speaking') {
                markLocal({ phase: 'listening', partial: st.partial || '' });
              }
            } else if (msg.state === 'idle') {
              if (play.activeCount <= 0 && st.phase !== 'thinking' && !st.liveActive) {
                store.set({ phase: 'ready', speakingText: '', speakProgress: 0 });
              }
            }
            break;
          case 'stt.partial':
            if (store.get().phase === 'speaking') bargeIn();
            store.set({ partial: typeof msg.text === 'string' ? msg.text : '', errorText: '' });
            break;
          case 'stt.committed':
            markLocal({
              lastCommitted: msg.text || '',
              partial: '',
              errorText: '',
              phase: store.get().liveActive ? 'thinking' : 'ready',
            });
            break;
          case 'stt.error': {
            var sttDetail = String(msg.message || msg.code || 'ошибка распознавания');
            if (msg.code === 'stt_net') {
              store.set({ errorText: 'STT: переподключение… (' + sttDetail + ')' });
            } else {
              stopMic();
              stopCallTimer();
              markLocal({
                liveActive: false,
                userMuted: false,
                phase: 'ready',
                errorText: 'Ошибка микрофона / STT: ' + sttDetail,
              });
            }
            break;
          }
          case 'call.ended':
            endLiveLocal();
            break;
          case 'tts.start':
            mic.suppress = true;
            speakSync.active = true;
            speakSync.text = typeof msg.text === 'string' ? msg.text : '';
            speakSync.ctxStart = 0;
            speakSync.duration = 0;
            markLocal({
              phase: 'speaking',
              speakingText: speakSync.text || store.get().speakingText,
              speakProgress: 0,
              errorText: '',
            });
            break;
          case 'tts.audio':
            playChunk(msg.id, msg.b64, msg.done === true);
            break;
          case 'tts.canceled':
            cancelPlayback(msg.id);
            if (play.activeCount <= 0) {
              mic.suppress = false;
              resumeListeningAfterSpeech();
            }
            break;
          case 'tts.error': {
            mic.suppress = false; // playback pipeline failed: never stay muted
            resetPlayback();
            var ttsMsg = String(msg.message || msg.code || 'ошибка синтеза речи');
            store.set({ errorText: 'Озвучка недоступна: ' + ttsMsg });
            resumeListeningAfterSpeech();
            break;
          }
          case 'error':
            console.error('[dsvm]', msg.code, msg.message);
            if (msg.message) store.set({ errorText: String(msg.message) });
            break;
          default:
            break;
        }
      }

      /* ============ state refresh + power ============ */
      function waitForHelperReady(maxMs) {
        var deadline = Date.now() + (maxMs || 8000);
        return new Promise(function (resolve) {
          function check() {
            rpc('voice.state.get').then(function (res) {
              var st = res && res.ok ? res.state : null;
              if (st && st.helper && st.helper.running && st.helper.ready) {
                store.set({ powered: st.enabled === true, helperReady: true });
                resolve(true);
                return;
              }
              if (Date.now() >= deadline) { resolve(false); return; }
              ctx.timeout(check, 250);
            }).catch(function () {
              if (Date.now() >= deadline) { resolve(false); return; }
              ctx.timeout(check, 300);
            });
          }
          check();
        });
      }
      function refreshState() {
        if (typeof fetch !== 'function') return Promise.resolve(null);
        return rpc('voice.state.get').then(function (res) {
          var st = res && res.ok ? res.state : null;
          if (!st) return null;
          var cur = store.get();
          var patch = {
            powered: st.enabled === true,
            helperReady: !!(st.helper && st.helper.running && st.helper.ready),
            muted: st.muted === true,
            captions: Array.isArray(st.captions) ? st.captions : cur.captions,
            models: (st.models && typeof st.models === 'object') ? st.models : cur.models,
          };
          var withinLocalGuard = (Date.now() - lastLocalTransitionAt) < 2500;
          if (!withinLocalGuard && cur.phase !== 'connecting') {
            if (play.activeCount > 0) {
              patch.phase = 'speaking';
            } else if (cur.liveActive) {
              if (st.phase === 'thinking' || st.phase === 'speaking' || st.phase === 'listening') {
                patch.phase = cur.userMuted && st.phase === 'listening' ? 'ready' : st.phase;
              } else if (st.phase === 'disconnected' && !st.enabled) {
                patch.liveActive = false;
                patch.phase = 'disconnected';
              }
            } else {
              patch.phase = st.phase || 'disconnected';
            }
            if (typeof st.speaking === 'string' && st.speaking && !cur.speakingText) {
              patch.speakingText = st.speaking;
            }
            if (typeof st.partial === 'string' && st.partial !== '' && cur.phase === 'listening') {
              patch.partial = st.partial;
            }
            if (typeof st.lastError === 'string' && st.lastError && !cur.errorText) {
              patch.errorText = st.lastError;
            }
          }
          store.set(patch);
          return rpc('voice.config.get').then(function (cres) {
            if (cres && cres.ok && cres.config) store.set({ hotkey: cres.config.hotkey || '' });
            return store.get();
          });
        }).catch(function () { return null; });
      }
      function powerOn() {
        return rpc('voice.config.set', { patch: { enabled: true } }).then(function () {
          return waitForHelperReady(9000);
        }).then(function (ready) {
          if (ready) { connectWs(); refreshThreads(); }
          return ready;
        });
      }
      function powerOff() {
        liveGen++;
        stopCallTimer();
        stopMic();
        resetPlayback();
        return rpc('voice.call.stop').then(function () {
          return rpc('voice.config.set', { patch: { enabled: false } });
        }).then(function () {
          disconnectWs();
          markLocal({
            powered: false,
            helperReady: false,
            liveActive: false,
            userMuted: false,
            phase: 'disconnected',
            speakingText: '',
            speakProgress: 0,
            partial: '',
            threads: [],
          });
        });
      }
      function refreshThreads() {
        return rpc('voice.threads.list').then(function (res) {
          if (res && res.ok && Array.isArray(res.threads)) store.set({ threads: res.threads });
        });
      }
      function bindActiveSession(sessionId) {
        if (!sessionId || store.get().activeSessionId === sessionId) return;
        store.set({ activeSessionId: sessionId });
        if (store.get().liveActive) {
          rpc('voice.session.bind', { sessionId: sessionId });
        }
      }

      /* ============ mic capture + real-time analyser ============ */
      var mic = { stream: null, ctxA: null, node: null, analyser: null, freqBuf: null, lastLevelTs: 0, suppress: false };
      var WORKLET_SRC =
        'class DsvmTap extends AudioWorkletProcessor {' +
        ' constructor(){super();this.buf=new Float32Array(4096);this.n=0;}' +
        ' process(inputs){var ch=inputs[0]&&inputs[0][0];if(!ch)return true;' +
        ' for(var i=0;i<ch.length;i++){this.buf[this.n++]=ch[i];if(this.n>=4096){this.port.postMessage(this.buf.slice(0,this.n));this.n=0;}}' +
        ' return true;}}' +
        'registerProcessor("dsvm-tap",DsvmTap);';
      function floatToInt16(f32) {
        var out = new Int16Array(f32.length);
        for (var i = 0; i < f32.length; i++) {
          var s = Math.max(-1, Math.min(1, f32[i]));
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return out;
      }
      function workletSrcUrl() {
        try { return URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' })); }
        catch (e) { return null; }
      }
      function workletDataUrl() {
        try { return 'data:text/javascript;base64,' + btoa(WORKLET_SRC); } catch (e) { return null; }
      }
      function ensureWorklet(ctxA) {
        var urls = [];
        var b = workletSrcUrl(); if (b) urls.push(b);
        var d = workletDataUrl(); if (d) urls.push(d);
        urls.push('/__dsh-voice/worklet.js');
        var i = 0;
        function next() {
          if (i >= urls.length) return Promise.reject(new Error('AudioWorklet не поддерживается'));
          var url = urls[i++];
          return ctxA.audioWorklet.addModule(url).catch(function (err) {
            console.warn('[dsvm] worklet attempt failed:', err && err.message || err);
            return next();
          });
        }
        return next();
      }
      function startMic() {
        var problems = probe();
        if (problems.length) return Promise.resolve(false);
        if (mic.stream) return Promise.resolve(true);
        var myGen = liveGen;
        return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
          .then(function (stream) {
            if (myGen !== liveGen || !store.get().liveActive || store.get().userMuted) {
              stream.getTracks().forEach(function (t) { t.stop(); });
              return false;
            }
            var AC = globalThis.AudioContext || globalThis.webkitAudioContext;
            var ctxA;
            try { ctxA = new AC({ sampleRate: 16000 }); } catch (e) { ctxA = new AC(); }
            mic.stream = stream;
            mic.ctxA = ctxA;
            var src = ctxA.createMediaStreamSource(stream);
            try {
              var analyser = ctxA.createAnalyser();
              analyser.fftSize = 64;
              analyser.smoothingTimeConstant = 0.72;
              src.connect(analyser);
              mic.analyser = analyser;
              mic.freqBuf = new Uint8Array(analyser.frequencyBinCount);
            } catch (e) { mic.analyser = null; }
            return ensureWorklet(ctxA).then(function () {
              if (myGen !== liveGen || !mic.stream) return false;
              var node = new AudioWorkletNode(ctxA, 'dsvm-tap');
              node.port.onmessage = function (ev) {
                var f32 = ev.data;
                var now = Date.now();
                if (now - mic.lastLevelTs > 60) {
                  mic.lastLevelTs = now;
                  var sum = 0;
                  for (var i = 0; i < f32.length; i += 8) sum += f32[i] * f32[i];
                  store.set({ level: Math.min(1, Math.sqrt(sum / (f32.length / 8)) * 4.2) });
                }
                if (mic.suppress || store.get().userMuted) return; // never echo TTS back into STT
                if (!(net.ws && net.ws.readyState === 1)) return;
                var targetRate = 16000;
                var pcm = f32;
                if (ctxA.sampleRate !== targetRate) {
                  var ratio = ctxA.sampleRate / targetRate;
                  var n = Math.floor(f32.length / ratio);
                  pcm = new Float32Array(n);
                  for (var j = 0; j < n; j++) pcm[j] = f32[Math.floor(j * ratio)];
                }
                try { net.ws.send(floatToInt16(pcm).buffer); } catch (e) {}
              };
              src.connect(node);
              node.connect(ctxA.destination);
              try { node.disconnect(); } catch (e2) {} // silent tap
              mic.node = node;
              return true;
            });
          }).catch(function (err) {
            console.error('[dsvm] mic failed:', err && err.message);
            store.set({ errorText: 'Нет доступа к микрофону: ' + String(err && err.message || err) });
            stopMic();
            return false;
          });
      }
      function stopMic() {
        mic.analyser = null;
        mic.freqBuf = null;
        if (mic.node) { try { mic.node.port.onmessage = null; mic.node.disconnect(); } catch (e) {} mic.node = null; }
        if (mic.ctxA) { try { mic.ctxA.close(); } catch (e) {} mic.ctxA = null; }
        if (mic.stream) { mic.stream.getTracks().forEach(function (t) { t.stop(); }); mic.stream = null; }
        store.set({ level: 0 });
      }

      /* ============ live call lifecycle (Antigravity one-click UX) ============ */
      function startLive(sessionId) {
        seedPlayCtx(); // real user gesture: unlock AudioContext for TTS playback
        if (sessionId) store.set({ activeSessionId: sessionId });
        var problems = probe();
        if (problems.length) return;
        var myGen = ++liveGen;
        markLocal({
          liveActive: true,
          userMuted: false,
          phase: 'connecting',
          partial: '',
          speakingText: '',
          speakProgress: 0,
          errorText: '',
        });
        ensureWaveformLoop();
        var prep = (store.get().powered && store.get().helperReady)
          ? Promise.resolve(true)
          : powerOn();
        prep.then(function (okHelper) {
          if (myGen !== liveGen) return false;
          if (!okHelper) {
            markLocal({ liveActive: false, phase: 'disconnected', errorText: 'Голосовой модуль не запустился. Проверьте ключ API.' });
            return false;
          }
          return wsReady(5000);
        }).then(function (okWs) {
          if (myGen !== liveGen || okWs === false) return false;
          if (!okWs) {
            markLocal({ liveActive: false, phase: 'ready', errorText: 'Не удалось подключиться к голосовому каналу.' });
            return false;
          }
          return startMic();
        }).then(function (okMic) {
          if (myGen !== liveGen || okMic === false) return;
          if (!okMic) {
            markLocal({ liveActive: false, phase: 'ready' });
            return;
          }
          startCallTimer();
          var targetSid = store.get().activeSessionId || '';
          rpc('voice.listen.start', { mode: 'live', commit: 'vad', sessionId: targetSid }).then(function (res) {
            if (myGen !== liveGen) return;
            if (!res || !res.ok) {
              var errMsg = (res && res.error && res.error.message) || 'Не удалось начать прослушивание';
              stopMic();
              stopCallTimer();
              markLocal({ liveActive: false, phase: 'ready', errorText: errMsg });
              return;
            }
            markLocal({ phase: 'listening', partial: '', errorText: '' });
            refreshThreads();
          });
        });
      }
      function endLiveLocal() {
        liveGen++;
        stopCallTimer();
        stopMic();
        resetPlayback();
        speakSync.active = false;
        speakSync.duration = 0;
        markLocal({
          liveActive: false,
          userMuted: false,
          partial: '',
          speakingText: '',
          speakProgress: 0,
          phase: store.get().helperReady ? 'ready' : 'disconnected',
        });
      }
      function stopLive() {
        endLiveLocal();
        rpc('voice.call.stop');
      }
      function toggleLive(sessionId) {
        if (store.get().liveActive) stopLive();
        else startLive(sessionId);
      }
      function toggleUserMute() {
        var st = store.get();
        if (!st.liveActive) return;
        seedPlayCtx();
        if (!st.userMuted) {
          store.set({ userMuted: true, level: 0 });
          stopMic();
          if (st.phase === 'listening') markLocal({ phase: 'ready' });
        } else {
          store.set({ userMuted: false });
          if (play.activeCount <= 0) {
            markLocal({ phase: 'listening' });
            startMic();
          }
        }
      }
      function interruptSpeech() {
        seedPlayCtx();
        bargeIn();
        rpc('voice.error.clear');
        resumeListeningAfterSpeech();
      }
      function dismissError() {
        store.set({ errorText: '' });
        rpc('voice.error.clear');
      }

      /* ============ playback engine + AnalyserNode + word sync ============ */
      var play = { ctxP: null, analyser: null, freqBuf: null, utts: {}, activeCount: 0 };
      function ensurePlayCtx() {
        if (!play.ctxP) {
          var AC = globalThis.AudioContext || globalThis.webkitAudioContext;
          if (!AC) return null;
          try {
            play.ctxP = new AC();
            var analyser = play.ctxP.createAnalyser();
            analyser.fftSize = 64;
            analyser.smoothingTimeConstant = 0.72;
            analyser.connect(play.ctxP.destination);
            play.analyser = analyser;
            play.freqBuf = new Uint8Array(analyser.frequencyBinCount);
          } catch (e) { play.ctxP = null; play.analyser = null; }
        }
        if (play.ctxP && play.ctxP.state === 'suspended') {
          try { var p = play.ctxP.resume(); if (p && typeof p.catch === 'function') p.catch(function () {}); } catch (e) {}
        }
        return play.ctxP;
      }
      function seedPlayCtx() { ensurePlayCtx(); }
      function b64ToBytes(b64) {
        var bin = atob(b64);
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      function bargeIn() {
        wsSend({ type: 'tts.cancel' });
        Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
      }
      function finishPlayback(id) {
        var u = play.utts[id];
        if (!u) return;
        if (play.activeCount > 0) play.activeCount--;
        delete play.utts[id];
        if (play.activeCount <= 0) {
          mic.suppress = false;
          resumeListeningAfterSpeech();
        }
      }
      function cancelPlayback(id) {
        var u = play.utts[id];
        if (!u) return;
        u.sources.forEach(function (s) { try { s.stop(); } catch (e) {} });
        finishPlayback(id);
      }
      function resetPlayback() {
        Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
        play.activeCount = 0;
        mic.suppress = false;
        speakSync.active = false;
        speakSync.duration = 0;
      }
      function playChunk(id, b64, done) {
        if (!b64 && !done) return;
        var u = play.utts[id];
        if (!u) {
          u = play.utts[id] = { chunks: [], sources: [], nextAt: 0 };
          play.activeCount++;
          mic.suppress = true;
        }
        if (b64) u.chunks.push(b64);
        if (!done) return;
        var ctxP = ensurePlayCtx();
        if (!ctxP) { cancelPlayback(id); return; }
        var buffers = [];
        var chain = Promise.resolve();
        u.chunks.forEach(function (b) {
          chain = chain.then(function () {
            return ctxP.decodeAudioData(b64ToBytes(b).buffer.slice(0));
          }).then(function (buf) { buffers.push(buf); }).catch(function () {});
        });
        chain.then(function () {
          if (play.utts[id] !== u) return;
          if (buffers.length === 0) {
            finishPlayback(id);
            store.set({ phase: store.get().liveActive ? 'listening' : 'ready', speakingText: '', speakProgress: 0 });
            return;
          }
          var totalDur = 0;
          for (var d = 0; d < buffers.length; d++) totalDur += buffers[d].duration;
          var startAt = Math.max(ctxP.currentTime + 0.02, u.nextAt || 0);
          speakSync.active = true;
          speakSync.ctxStart = startAt;
          speakSync.duration = totalDur;
          var dest = play.analyser || ctxP.destination;
          var at = startAt;
          buffers.forEach(function (buf, i) {
            var src = ctxP.createBufferSource();
            src.buffer = buf;
            src.connect(dest);
            src.start(at);
            u.sources.push(src);
            if (i === buffers.length - 1) src.onended = function () {
              finishPlayback(id);
            };
            at += buf.duration;
          });
          u.nextAt = at;
          ensureWaveformLoop();
        });
      }

      /* ============ smooth 60fps waveform + word-sync loop ============ */
      var WAVE_COUNT = 20;
      var MINI_COUNT = 4;
      function ensureWaveformLoop() {
        if (animRaf || typeof requestAnimationFrame !== 'function') return;
        var lastWordTick = 0;
        function tick(ts) {
          var st = store.get();
          var active = st.liveActive || st.phase === 'speaking' || st.phase === 'listening' || st.phase === 'connecting' || st.phase === 'thinking';
          if (!active) { animRaf = 0; return; }
          wavePhase += 0.09;
          var useMic = st.phase === 'listening' && !st.userMuted && mic.analyser && mic.freqBuf;
          var usePlay = st.phase === 'speaking' && play.analyser && play.freqBuf;
          var bins = null;
          if (usePlay) { play.analyser.getByteFrequencyData(play.freqBuf); bins = play.freqBuf; }
          else if (useMic) { mic.analyser.getByteFrequencyData(mic.freqBuf); bins = mic.freqBuf; }

          for (var i = 0; i < waveBarsRef.length; i++) {
            var node = waveBarsRef[i];
            if (!node) continue;
            var centerDist = Math.abs(i - (WAVE_COUNT - 1) / 2) / ((WAVE_COUNT - 1) / 2);
            var env = Math.max(0.28, 1 - centerDist * 0.72);
            var h = 3;
            if (st.userMuted && st.phase !== 'speaking') {
              h = 3;
            } else if (bins) {
              var bi = Math.min(bins.length - 1, Math.floor(centerDist * (bins.length * 0.6)));
              var energy = bins[bi] / 255;
              h = 3 + Math.round(energy * 21 * env + (energy > 0.05 ? Math.sin(wavePhase + i * 0.6) * 2 : 0));
            } else if (st.phase === 'connecting' || st.phase === 'thinking') {
              h = 4 + Math.round((Math.sin(wavePhase * 1.15 - i * 0.42) * 0.5 + 0.5) * 10 * env);
            } else if (st.phase === 'listening') {
              var lvl = Math.max(0.08, st.level);
              h = 3 + Math.round((Math.sin(wavePhase * 1.2 + i * 0.55) * 0.5 + 0.5) * 16 * lvl * env);
            } else {
              h = 3;
            }
            node.style.height = Math.max(3, Math.min(26, h)) + 'px';
          }

          for (var m = 0; m < miniWaveBarsRef.length; m++) {
            var mn = miniWaveBarsRef[m];
            if (!mn) continue;
            var mh = 4;
            if (bins) {
              var mbi = Math.min(bins.length - 1, m * 2 + 1);
              mh = 4 + Math.round((bins[mbi] / 255) * 11);
            } else {
              mh = 4 + Math.round((Math.sin(wavePhase * 1.3 + m * 1.1) * 0.5 + 0.5) * 8);
            }
            mn.style.height = Math.max(4, Math.min(16, mh)) + 'px';
          }

          var avgEnergy = 0;
          if (bins) {
            var eSum = 0;
            var eCount = Math.min(bins.length, 12);
            for (var eb = 0; eb < eCount; eb++) eSum += bins[eb];
            avgEnergy = eCount > 0 ? Math.min(1, (eSum / eCount) / 140) : 0;
          } else if (st.phase === 'listening' && !st.userMuted) {
            avgEnergy = Math.min(1, st.level * 1.1);
          } else if (st.phase === 'thinking' || st.phase === 'connecting') {
            avgEnergy = 0.28 + 0.16 * (Math.sin(wavePhase * 1.1) * 0.5 + 0.5);
          } else if (st.phase === 'speaking') {
            avgEnergy = 0.48 + 0.22 * (Math.sin(wavePhase * 1.4) * 0.5 + 0.5);
          }
          var glowVal = (st.userMuted && st.phase !== 'speaking') ? 0.18 : (0.38 + avgEnergy * 0.62);
          if (glowTargetRef && glowTargetRef.style) {
            glowTargetRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            glowTargetRef.style.setProperty('--dsvm-energy', avgEnergy.toFixed(3));
          }
          if (cardRef && cardRef.style) {
            cardRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            cardRef.style.setProperty('--dsvm-energy', avgEnergy.toFixed(3));
          }

          // Update word-by-word highlight progress (~20Hz) synced to AudioContext.
          if (st.phase === 'speaking' && speakSync.active && speakSync.duration > 0 && play.ctxP && ts - lastWordTick > 50) {
            lastWordTick = ts;
            var elapsed = Math.max(0, play.ctxP.currentTime - speakSync.ctxStart);
            var prog = Math.min(1, elapsed / speakSync.duration);
            if (Math.abs(prog - st.speakProgress) > 0.01) {
              store.set({ speakProgress: prog });
            }
          }
          animRaf = requestAnimationFrame(tick);
        }
        animRaf = requestAnimationFrame(tick);
      }

      /* ============ React hook + helpers ============ */
      function useStore() {
        var tick = React.useState(0)[1];
        React.useEffect(function () {
          return subscribe(function () { tick(function (n) { return n + 1; }); });
        }, []);
        return store.get();
      }
      function el(type, props) {
        var kids = Array.prototype.slice.call(arguments, 2);
        return React.createElement.apply(React, [type, props || null].concat(kids));
      }

      /* ============ crisp inline SVG icons ============ */
      function svg(viewBox, size, kids, extraClass) {
        return el('svg', {
          viewBox: viewBox || '0 0 16 16',
          width: size || 16,
          height: size || 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          className: extraClass || undefined,
          'aria-hidden': 'true',
        }, kids);
      }
      function IconWave(size) {
        return svg('0 0 16 16', size || 16, [
          el('path', { key: '1', d: 'M2 6.5v3' }),
          el('path', { key: '2', d: 'M5 4v8' }),
          el('path', { key: '3', d: 'M8 2.2v11.6' }),
          el('path', { key: '4', d: 'M11 4.5v7' }),
          el('path', { key: '5', d: 'M14 6.5v3' }),
        ]);
      }
      function IconMic(size) {
        return svg('0 0 16 16', size || 15, [
          el('rect', { key: '1', x: 5.5, y: 2, width: 5, height: 8, rx: 2.5 }),
          el('path', { key: '2', d: 'M3.2 7.8a4.8 4.8 0 0 0 9.6 0' }),
          el('path', { key: '3', d: 'M8 12.6V14.5' }),
        ]);
      }
      function IconMicOff(size) {
        return svg('0 0 16 16', size || 15, [
          el('path', { key: '1', d: 'M10.5 7.5V4.5a2.5 2.5 0 0 0-4.7-1.2' }),
          el('path', { key: '2', d: 'M5.5 6.8V7.5a2.5 2.5 0 0 0 4.3 1.7' }),
          el('path', { key: '3', d: 'M3.2 7.8a4.8 4.8 0 0 0 7.7 3.8' }),
          el('path', { key: '4', d: 'M12.8 7.8a4.7 4.7 0 0 1-.6 2.3' }),
          el('path', { key: '5', d: 'M8 12.6V14.5' }),
          el('path', { key: '6', d: 'M2.2 2.2l11.6 11.6' }),
        ]);
      }
      function IconStop(size) {
        return el('svg', {
          viewBox: '0 0 16 16', width: size || 14, height: size || 14, fill: 'currentColor', 'aria-hidden': 'true',
        }, el('rect', { x: 4, y: 4, width: 8, height: 8, rx: 1.8 }));
      }
      function IconClose(size) {
        return svg('0 0 16 16', size || 14, [
          el('path', { key: '1', d: 'M4 4l8 8' }),
          el('path', { key: '2', d: 'M12 4l-8 8' }),
        ]);
      }
      function IconHistory(size) {
        return svg('0 0 16 16', size || 14, [
          el('path', { key: '1', d: 'M3 4.5h10' }),
          el('path', { key: '2', d: 'M3 8h7' }),
          el('path', { key: '3', d: 'M3 11.5h5' }),
        ]);
      }
      function IconSkip(size) {
        return svg('0 0 16 16', size || 14, [
          el('path', { key: '1', d: 'M3.5 3.8l6 4.2-6 4.2z', fill: 'currentColor', stroke: 'none' }),
          el('path', { key: '2', d: 'M12 3.8v8.4' }),
        ]);
      }
      function IconSpinner(size) {
        return el('svg', {
          viewBox: '0 0 16 16',
          width: size || 16,
          height: size || 16,
          fill: 'none',
          className: 'dsvm-spin',
          style: { width: (size || 16) + 'px', height: (size || 16) + 'px', flex: 'none' },
          'aria-hidden': 'true',
        }, [
          el('circle', { key: 'bg', cx: 8, cy: 8, r: 5.5, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.28, strokeWidth: 1.8 }),
          el('path', { key: 'arc', d: 'M8 2.5a5.5 5.5 0 0 1 5.5 5.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
        ]);
      }

      /* ============ phase metadata ============ */
      var PHASE_LABEL = {
        disconnected: 'Выключено',
        ready: 'Готово',
        connecting: 'Подключение…',
        listening: 'Слушаю…',
        thinking: 'Думаю…',
        speaking: 'Говорю…',
      };
      function phaseKeyOf(s) {
        if (s.errorText && !s.liveActive) return 'error';
        if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'muted';
        return s.phase || 'disconnected';
      }
      function phaseLabelOf(s) {
        if (s.errorText && !s.liveActive) return 'Ошибка';
        if (s.liveActive && s.userMuted && s.phase !== 'speaking') return 'Микрофон выкл.';
        return PHASE_LABEL[s.phase] || s.phase;
      }

      /* ============ word-by-word Antigravity caption renderer ============ */
      function SpokenCaption(props) {
        var text = props.text || '';
        var progress = props.progress || 0;
        if (!text) return el('div', { className: 'dsvm-caption dsvm-caption-muted' }, 'Воспроизвожу ответ…');
        var words = text.split(/\s+/).filter(Boolean);
        var activeIdx = progress <= 0 ? 0 : Math.min(words.length - 1, Math.floor(progress * words.length));
        return el('div', { className: 'dsvm-caption dsvm-caption-speak' },
          words.map(function (w, i) {
            var cls = i < activeIdx ? 'dsvm-word dsvm-word-done' : (i === activeIdx ? 'dsvm-word dsvm-word-now' : 'dsvm-word dsvm-word-next');
            return el('span', { key: i, className: cls }, w + (i < words.length - 1 ? ' ' : ''));
          })
        );
      }

      /* ============ LiveVoiceDock (directly above DSH composer card) ============ */
      function LiveVoiceDock(props) {
        var s = useStore();
        var sessionId = props && props.sessionId ? String(props.sessionId) : '';
        var wrapRef = React.useRef(null);
        React.useEffect(function () {
          store.set({ dockCount: store.get().dockCount + 1 });
          if (sessionId) bindActiveSession(sessionId);
          return function () {
            store.set({ dockCount: Math.max(0, store.get().dockCount - 1) });
          };
        }, [sessionId]);
        React.useEffect(function () {
          if (s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking') {
            ensureWaveformLoop();
          }
        }, [s.liveActive, s.phase]);
        // Compensate negative margin-bottom from preceding QueueDock so panels
        // stack cleanly with zero overlap above InputBar.
        React.useEffect(function () {
          var node = wrapRef.current;
          if (!node || typeof getComputedStyle !== 'function') return;
          var syncGap = function () {
            var prev = node.previousElementSibling;
            if (!prev) { node.style.marginTop = ''; return; }
            var mb = parseFloat(getComputedStyle(prev).marginBottom || '0');
            if (isFinite(mb) && mb < 0) node.style.marginTop = (-mb + 2) + 'px';
            else node.style.marginTop = '';
          };
          syncGap();
          var parent = node.parentElement;
          if (!parent || typeof MutationObserver !== 'function') return;
          var mo = new MutationObserver(syncGap);
          mo.observe(parent, { childList: true });
          return function () { mo.disconnect(); };
        });

        var visible = s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen || !!s.errorText;
        if (!visible) return null;

        var pk = phaseKeyOf(s);
        var label = phaseLabelOf(s);
        var glowPhase = pk;

        var bars = [];
        for (var i = 0; i < WAVE_COUNT; i++) {
          (function (idx) {
            bars.push(el('span', {
              key: idx,
              className: 'dsvm-wbar',
              ref: function (n) { waveBarsRef[idx] = n; },
            }));
          })(i);
        }

        // Caption block — prominent Antigravity-style typography
        var captionNode = null;
        if (s.phase === 'speaking') {
          captionNode = el(SpokenCaption, { text: s.speakingText, progress: s.speakProgress });
        } else if (s.phase === 'thinking') {
          captionNode = el('div', { className: 'dsvm-caption dsvm-caption-think' },
            s.lastCommitted ? el('span', { className: 'dsvm-committed' }, s.lastCommitted) : null,
            el('span', { className: 'dsvm-shimmer' }, 'Формулирую ответ…')
          );
        } else if (s.liveActive && s.userMuted) {
          captionNode = el('div', { className: 'dsvm-caption dsvm-caption-muted' }, 'Микрофон на паузе — нажмите на иконку микрофона, чтобы продолжить.');
        } else if (s.phase === 'connecting') {
          captionNode = el('div', { className: 'dsvm-caption dsvm-caption-muted' }, 'Подключаю Gemini Live и микрофон…');
        } else if (s.liveActive) {
          captionNode = s.partial
            ? el('div', { className: 'dsvm-caption dsvm-caption-live' },
                s.partial,
                el('span', { className: 'dsvm-caret' }))
            : el('div', { className: 'dsvm-caption dsvm-caption-muted' },
                s.lastCommitted ? el('span', { className: 'dsvm-last-dim' }, s.lastCommitted + ' · ') : null,
                'Говорите — я слушаю…');
        }

        var drawerNode = null;
        if (s.drawerOpen) {
          var capRows = s.captions.slice(-20).map(function (c, i) {
            var roleLabel = c.level === 'transcript' ? 'Вы' : (c.level === 'tts' ? 'ИИ' : (c.level === 'error' ? 'Ошибка' : 'Статус'));
            return el('div', { key: i, className: 'dsvm-hist-row dsvm-hist-' + c.level },
              el('span', { className: 'dsvm-hist-role' }, roleLabel),
              el('span', { className: 'dsvm-hist-text' }, String(c.text || ''))
            );
          });
          var threadRows = s.threads.slice(0, 6).map(function (t) {
            return el('div', { key: t.id, className: 'dsvm-thread-row' },
              el('span', { className: 'dsvm-thread-title' }, t.title || t.id),
              el('span', { className: 'dsvm-thread-badge' }, String(t.status || '?')),
              el('button', {
                type: 'button',
                className: 'dsvm-icon-btn dsvm-icon-btn-sm',
                title: 'Остановить тред',
                onClick: function () { rpc('voice.thread.interrupt', { id: t.id }); },
              }, IconStop(11))
            );
          });
          drawerNode = el('div', { className: 'dsvm-drawer' },
            el('div', { className: 'dsvm-drawer-section' },
              el('div', { className: 'dsvm-drawer-label' }, 'История диалога'),
              capRows.length ? el('div', { className: 'dsvm-hist-list' }, capRows) : el('div', { className: 'dsvm-drawer-empty' }, 'Пока пусто')
            ),
            threadRows.length ? el('div', { className: 'dsvm-drawer-section' },
              el('div', { className: 'dsvm-drawer-label' }, 'Активные треды'),
              threadRows
            ) : null,
            el('div', { className: 'dsvm-drawer-footer' },
              el('div', { className: 'dsvm-model-row' },
                el('span', { className: 'dsvm-model-label' }, 'TTS:'),
                el('select', {
                  className: 'dsvm-model-select',
                  value: (s.models && s.models.tts) || 'gemini-3.8-flash-lite-tts',
                  onChange: function (e) {
                    var val = e.target && e.target.value;
                    if (!val) return;
                    store.set({ models: Object.assign({}, store.get().models || {}, { tts: val }) });
                    rpc('voice.config.set', { patch: { ttsModel: val } });
                  },
                },
                  el('option', { value: 'gemini-3.8-flash-lite-tts' }, '3.8 Flash Lite (быстрая)'),
                  el('option', { value: 'gemini-3.8-flash-tts' }, '3.8 Flash (качество)'),
                  el('option', { value: 'gemini-3.1-flash-tts-preview' }, '3.1 Flash Preview')
                )
              ),
              el('div', { className: 'dsvm-drawer-footer-actions' },
                el('button', {
                  type: 'button',
                  className: 'dsvm-text-btn',
                  onClick: function () { s.powered ? powerOff() : powerOn(); },
                }, s.powered ? 'Выключить движок' : 'Включить движок'),
                s.hotkey ? el('span', { className: 'dsvm-hotkey-chip' }, s.hotkey) : null
              ),
              el('div', { className: 'dsvm-model-meta' },
                'STT: ' + ((s.models && s.models.stt) || 'gemini-transcribe-live-1') +
                ' · Голос: ' + ((s.models && s.models.voice) || 'Kore')
              )
            )
          );
        }

        return el('div', {
          className: 'dsvm-dock-wrap',
          ref: function (n) { wrapRef.current = n; glowTargetRef = n; },
          'data-dsvm-phase': glowPhase,
        },
          el('div', { className: 'dsvm-dock-panel' },
            el('div', { className: 'dsvm-aurora', 'aria-hidden': 'true' }),
            el('div', { className: 'dsvm-aurora-2', 'aria-hidden': 'true' }),
            el('div', { className: 'dsvm-dock-head' },
              el('div', { className: 'dsvm-status-group' },
                el('span', { className: 'dsvm-dots dsvm-dots-' + pk, 'aria-hidden': 'true' },
                  el('span', { key: 'a', className: 'dsvm-dot-p' }),
                  el('span', { key: 'b', className: 'dsvm-dot-p' }),
                  el('span', { key: 'c', className: 'dsvm-dot-p' })
                ),
                el('span', { className: 'dsvm-status-label' }, label),
                s.liveActive ? el('span', { className: 'dsvm-timer' }, formatDuration(s.callElapsedSec)) : null
              ),
              el('div', { className: 'dsvm-wave dsvm-wave-' + pk, 'aria-hidden': 'true' }, bars),
              el('div', { className: 'dsvm-actions' },
                s.phase === 'speaking' ? el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn dsvm-btn-interrupt',
                  title: 'Перебить ответ',
                  'aria-label': 'Перебить ответ',
                  onClick: interruptSpeech,
                }, IconSkip(14)) : null,
                s.liveActive ? el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn' + (s.userMuted ? ' dsvm-icon-btn-muted' : ''),
                  title: s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
                  'aria-label': s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
                  onClick: toggleUserMute,
                }, s.userMuted ? IconMicOff(14) : IconMic(14)) : null,
                el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn' + (s.drawerOpen ? ' dsvm-icon-btn-active' : ''),
                  title: 'История, модели и треды',
                  'aria-label': 'История, модели и треды',
                  onClick: function () {
                    var next = !store.get().drawerOpen;
                    store.set({ drawerOpen: next });
                    if (next) refreshThreads();
                  },
                }, IconHistory(14)),
                s.liveActive ? el('span', { className: 'dsvm-vsep', 'aria-hidden': 'true' }) : null,
                s.liveActive ? el('button', {
                  type: 'button',
                  className: 'dsvm-end-pill',
                  title: 'Завершить лайв-чат',
                  'aria-label': 'Завершить лайв-чат',
                  onClick: stopLive,
                }, IconClose(12), el('span', null, 'Стоп')) : el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn',
                  title: 'Скрыть панель',
                  'aria-label': 'Скрыть панель',
                  onClick: function () { store.set({ drawerOpen: false, errorText: '' }); },
                }, IconClose(14))
              )
            ),
            captionNode,
            s.errorText ? el('div', { className: 'dsvm-error-bar' },
              el('span', { className: 'dsvm-error-text' }, s.errorText),
              !s.liveActive ? el('button', {
                type: 'button',
                className: 'dsvm-text-btn',
                onClick: function () { startLive(sessionId); },
              }, 'Повторить') : null,
              el('button', {
                type: 'button',
                className: 'dsvm-icon-btn dsvm-icon-btn-sm',
                title: 'Закрыть',
                onClick: dismissError,
              }, IconClose(12))
            ) : null,
            drawerNode
          )
        );
      }

      /* ============ Composer Live Call Button (Antigravity: replaces Send when draft empty) ============ */
      function LiveCallButton(props) {
        var s = useStore();
        var sessionId = props && props.sessionId ? String(props.sessionId) : '';
        var btnRef = React.useRef(null);
        React.useEffect(function () {
          if (sessionId && s.liveActive) bindActiveSession(sessionId);
        }, [sessionId, s.liveActive]);

        // Attach to DSH InputBar trailing toolbar so our button occupies the
        // exact far-right Send button slot when the draft is empty and hides
        // automatically while typing (or when Stop/Sending is active).
        // Also marks the enclosing composer card for Antigravity ambient glow.
        React.useEffect(function () {
          var btn = btnRef.current;
          if (!btn || typeof MutationObserver !== 'function') return;

          function isSendOrStopButton(el) {
            if (!el || el.tagName !== 'BUTTON' || el === btn || el.classList.contains('dsvm-call-btn')) return false;
            if (el.hasAttribute('aria-busy') || el.hasAttribute('data-sending')) return true;
            var al = (el.getAttribute('aria-label') || '').toLowerCase();
            if (/отправ|останов|продолж|send|stop|continue/.test(al)) return true;
            return false;
          }
          function findSendBtn(container) {
            var kids = container.children;
            for (var i = 0; i < kids.length; i++) {
              if (isSendOrStopButton(kids[i])) return kids[i];
            }
            return null;
          }

          // Walk up until parent is the real InputBar `.trailing` containing Send/Stop.
          // NOTE: Do NOT match the model picker button inside `standardControls`.
          var slotItem = btn;
          var std = btn.parentElement;
          while (std && std.parentElement) {
            if (findSendBtn(std.parentElement)) break;
            slotItem = std;
            std = std.parentElement;
          }
          var trailing = std && std.parentElement;
          if (!trailing || !std || !findSendBtn(trailing)) return;

          // Locate the enclosing InputBar card (row parent -> card).
          var card = trailing.parentElement && trailing.parentElement.parentElement;
          if (card) { cardRef = card; }

          std.setAttribute('data-dsvm-std', '1');
          slotItem.setAttribute('data-dsvm-slot-item', '1');
          trailing.setAttribute('data-dsvm-trailing', '1');

          var markSiblings = function () {
            var kids = std.children;
            for (var i = 0; i < kids.length; i++) {
              if (kids[i] !== slotItem && !kids[i].hasAttribute('data-dsvm-model-item')) {
                kids[i].setAttribute('data-dsvm-model-item', '1');
              }
            }
          };

          var sync = function () {
            markSiblings();
            var hasEnabledAction = false;
            var hasDisabledSend = false;
            var kids = trailing.children;
            for (var i = 0; i < kids.length; i++) {
              var b = kids[i];
              if (!isSendOrStopButton(b)) continue;
              var isSending = b.hasAttribute('data-sending');
              if (!b.disabled || isSending) hasEnabledAction = true;
              else hasDisabledSend = true;
            }
            var emptyDraft = hasDisabledSend && !hasEnabledAction;
            var st = store.get();
            trailing.setAttribute('data-dsvm-empty', emptyDraft ? '1' : '0');
            trailing.setAttribute('data-dsvm-live', st.liveActive ? '1' : '0');
            if (card) {
              if (st.liveActive || st.phase === 'speaking' || st.phase === 'connecting') {
                card.setAttribute('data-dsvm-card-live', phaseKeyOf(st));
              } else {
                card.removeAttribute('data-dsvm-card-live');
                card.style.removeProperty('--dsvm-glow');
                card.style.removeProperty('--dsvm-energy');
              }
            }
          };

          sync();
          var mo = new MutationObserver(sync);
          mo.observe(trailing, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['disabled', 'data-sending', 'aria-busy', 'aria-label', 'hidden'],
          });
          var unsub = subscribe(sync);
          return function () {
            unsub();
            mo.disconnect();
            trailing.removeAttribute('data-dsvm-trailing');
            trailing.removeAttribute('data-dsvm-empty');
            trailing.removeAttribute('data-dsvm-live');
            std.removeAttribute('data-dsvm-std');
            slotItem.removeAttribute('data-dsvm-slot-item');
            if (card) {
              card.removeAttribute('data-dsvm-card-live');
              card.style.removeProperty('--dsvm-glow');
              card.style.removeProperty('--dsvm-energy');
              if (cardRef === card) cardRef = null;
            }
          };
        }, []);

        var pk = phaseKeyOf(s);
        var active = s.liveActive;
        var connecting = s.phase === 'connecting';
        var tip = active
          ? ('Завершить лайв-чат' + (s.hotkey ? ' (' + s.hotkey + ')' : ''))
          : ('Начать голосовой лайв-чат' + (s.hotkey ? ' (' + s.hotkey + ')' : ''));

        var content;
        if (connecting) {
          content = IconSpinner(16);
        } else if (active && s.userMuted && s.phase !== 'speaking') {
          content = IconMicOff(15);
        } else if (active) {
          var mbars = [];
          for (var i = 0; i < MINI_COUNT; i++) {
            (function (idx) {
              mbars.push(el('span', {
                key: idx,
                className: 'dsvm-mbar',
                ref: function (n) { miniWaveBarsRef[idx] = n; },
              }));
            })(i);
          }
          content = el('span', { className: 'dsvm-mbars', 'aria-hidden': 'true' }, mbars);
        } else {
          content = IconWave(16);
        }

        var cls = 'dsvm-call-btn';
        if (connecting) cls += ' dsvm-call-connecting';
        else if (active) cls += ' dsvm-call-active dsvm-call-' + pk;

        return el('button', {
          ref: btnRef,
          type: 'button',
          className: cls,
          title: tip,
          'aria-label': tip,
          'aria-pressed': active ? 'true' : 'false',
          onMouseDown: function (e) { e.preventDefault(); },
          onClick: function () { toggleLive(sessionId); },
        }, content);
      }

      /* ============ Sidebar footer power button ============ */
      function SidebarToggle() {
        var s = useStore();
        var off = s.powered === false || (!s.powered && s.phase === 'disconnected');
        return el('button', {
          type: 'button',
          className: 'dsvm-sidebar-btn' + (off ? ' dsvm-sidebar-off' : '') + (s.liveActive ? ' dsvm-sidebar-live' : ''),
          title: off ? 'Включить голосовой движок' : 'Выключить голосовой движок',
          'aria-label': off ? 'Включить голосовой движок' : 'Выключить голосовой движок',
          onClick: function () { s.powered ? powerOff() : powerOn(); },
        },
          el('span', { className: 'dsvm-sidebar-icon' }, off ? IconMicOff(15) : IconMic(15)),
          s.liveActive ? el('span', { className: 'dsvm-sidebar-dot' }) : null
        );
      }

      /* ============ Off-chat fallback pill (ONLY when dock is not mounted) ============ */
      function FallbackPill() {
        var s = useStore();
        if (s.dockCount > 0) return null;
        if (!s.liveActive && !s.errorText) return null;
        var pk = phaseKeyOf(s);
        return el('div', { className: 'dsvm-float-pill', 'data-dsvm-phase': pk },
          el('span', { className: 'dsvm-orb dsvm-orb-' + pk }),
          el('span', { className: 'dsvm-float-label' }, s.errorText ? s.errorText : (phaseLabelOf(s) + (s.liveActive ? ' · ' + formatDuration(s.callElapsedSec) : ''))),
          s.liveActive ? el('button', {
            type: 'button',
            className: 'dsvm-icon-btn dsvm-btn-end',
            title: 'Завершить лайв-чат',
            onClick: stopLive,
          }, IconClose(12)) : el('button', {
            type: 'button',
            className: 'dsvm-icon-btn',
            title: 'Закрыть',
            onClick: dismissError,
          }, IconClose(12))
        );
      }

      /* ============ hotkey ============ */
      var hk = { listeners: null, installedCombo: '' };
      function parseCombo(combo, e) {
        var parts = String(combo || '').split('+').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
        if (!parts.length) return false;
        var needAlt = parts.indexOf('alt') >= 0, needCtrl = parts.indexOf('ctrl') >= 0 || parts.indexOf('control') >= 0;
        var needShift = parts.indexOf('shift') >= 0, needMeta = parts.indexOf('meta') >= 0 || parts.indexOf('cmd') >= 0;
        var codePart = parts.filter(function (p) { return ['alt', 'ctrl', 'control', 'shift', 'meta', 'cmd'].indexOf(p) < 0; })[0];
        if (!codePart) return false;
        var code = 'Key' + codePart.toUpperCase();
        if (code.length <= 4 && /^[0-9]$/.test(codePart)) code = 'Digit' + codePart;
        return e.altKey === needAlt && e.ctrlKey === needCtrl && e.shiftKey === needShift && e.metaKey === needMeta && e.code === code;
      }
      function installHotkey() {
        var combo = store.get().hotkey;
        if (combo === hk.installedCombo) return;
        uninstallHotkey();
        if (!combo || !document || typeof document.addEventListener !== 'function') return;
        var onKey = function (e) {
          if (!parseCombo(combo, e)) return;
          e.preventDefault();
          if (e.repeat) return;
          toggleLive(store.get().activeSessionId);
        };
        document.addEventListener('keydown', onKey);
        hk.listeners = { down: onKey };
        hk.installedCombo = combo;
      }
      function uninstallHotkey() {
        if (hk.listeners && document) {
          document.removeEventListener('keydown', hk.listeners.down);
        }
        hk.listeners = null;
        hk.installedCombo = '';
      }

      /* ============ DSH-native stylesheet (light & dark tokens) ============ */
      function insertCss(cssText) {
        if (typeof document === 'undefined') return;
        var prev = document.querySelector('style[data-dsvm]');
        if (prev) prev.remove();
        var tag = document.createElement('style');
        tag.setAttribute('data-dsvm', '1');
        tag.textContent = cssText;
        document.head.appendChild(tag);
      }
      insertCss([
        /* Shared typography & reset */
        '.dsvm-dock-wrap,.dsvm-call-btn,.dsvm-sidebar-btn,.dsvm-float-pill{font-family:var(--dsw-font-family,inherit);box-sizing:border-box;}',

        /* Composer Live Call Button (colored accent, far-right edge replacing Send when empty) */
        '.dsvm-call-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;padding:0;border:0;border-radius:999px;corner-shape:round;background:linear-gradient(135deg,var(--dsw-alias-button-info-fill,#4d6bfe),#6b85ff);color:var(--dsw-alias-label-on-color,#fff);box-shadow:0 2px 10px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 35%,transparent);cursor:pointer;transition:background-color .16s ease,color .16s ease,box-shadow .2s ease,transform .12s ease;}',
        '.dsvm-call-btn svg{width:16px;height:16px;flex:none;display:block;}',
        '.dsvm-call-btn:hover{background:linear-gradient(135deg,var(--dsw-alias-button-info-hover,#5d78ff),#7c94ff);box-shadow:0 3px 14px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 50%,transparent);transform:translateY(-0.5px);}',
        '.dsvm-call-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px;}',
        '.dsvm-call-active{background:linear-gradient(135deg,var(--dsw-alias-button-info-fill,#4d6bfe),#38bdf8);color:var(--dsw-alias-label-on-color,#fff);box-shadow:0 0 16px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 52%,transparent);}',
        '.dsvm-call-active:hover{background:linear-gradient(135deg,var(--dsw-alias-button-info-hover,#5d78ff),#60a5fa);color:var(--dsw-alias-label-on-color,#fff);}',
        '.dsvm-call-connecting{background:var(--dsw-alias-state-business-tertiary,rgba(77,107,254,.18));color:var(--dsw-alias-state-business-primary,#4d6bfe);box-shadow:none;}',
        '.dsvm-call-connecting:hover{background:var(--dsw-alias-state-business-tertiary,rgba(77,107,254,.26));color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-call-listening{background:linear-gradient(135deg,#18a957,#eab308);color:#fff;box-shadow:0 0 0 0 color-mix(in srgb,#22c55e 48%,transparent);animation:dsvmCallRipple 1.8s ease-out infinite;}',
        '.dsvm-call-listening:hover{background:linear-gradient(135deg,#22c55e,#facc15);color:#fff;}',
        '.dsvm-call-thinking{background:linear-gradient(135deg,#f59e0b,#6366f1);color:#fff;box-shadow:0 0 14px rgba(245,158,11,.38);}',
        '.dsvm-call-thinking:hover{background:linear-gradient(135deg,#fbbf24,#818cf8);color:#fff;}',
        '.dsvm-call-muted{background:var(--dsw-specific-selector,rgba(128,128,128,.22));color:var(--dsw-alias-label-secondary,#81858c);box-shadow:none;}',
        '.dsvm-call-muted:hover{background:var(--dsw-alias-interactive-bg-hover-solid,rgba(128,128,128,.3));}',
        '@keyframes dsvmCallRipple{0%{box-shadow:0 0 0 0 color-mix(in srgb,#22c55e 45%,transparent)}70%{box-shadow:0 0 0 8px transparent}100%{box-shadow:0 0 0 0 transparent}}',

        /* Antigravity slot swap: occupy exact far-right Send slot when draft is empty;
           hide while user types (unless a live call is active). */
        '[data-dsvm-trailing] > [data-dsvm-std]:not([hidden]){display:contents;}',
        '[data-dsvm-trailing] [data-dsvm-model-item]{order:1;}',
        '[data-dsvm-trailing] > :not([data-dsvm-std]){order:5;}',
        '[data-dsvm-trailing] [data-dsvm-slot-item]{order:99;margin-left:0;}',
        '[data-dsvm-trailing][data-dsvm-empty="1"] > button:not(.dsvm-call-btn):disabled:not([data-sending]){display:none!important;}',
        '[data-dsvm-trailing][data-dsvm-empty="0"][data-dsvm-live="0"] [data-dsvm-slot-item]{display:none!important;}',

        /* Antigravity iridescent glow halo around the composer card during live call */
        '[data-dsvm-card-live]{transition:box-shadow .35s ease,border-color .35s ease;--dsvm-glow:0.45;}',
        '[data-dsvm-card-live="listening"]{box-shadow:0 0 0 1px rgba(212,186,62,calc(0.28 + var(--dsvm-glow)*0.32)),0 6px 32px rgba(186,162,48,calc(0.16 + var(--dsvm-glow)*0.22)),0 0 56px rgba(34,197,94,calc(0.08 + var(--dsvm-glow)*0.16))!important;}',
        '[data-dsvm-card-live="speaking"]{box-shadow:0 0 0 1px rgba(77,148,255,calc(0.32 + var(--dsvm-glow)*0.35)),0 6px 36px rgba(37,99,235,calc(0.22 + var(--dsvm-glow)*0.28)),0 0 60px rgba(56,189,248,calc(0.10 + var(--dsvm-glow)*0.18))!important;}',
        '[data-dsvm-card-live="thinking"],[data-dsvm-card-live="connecting"]{box-shadow:0 0 0 1px rgba(114,137,255,calc(0.28 + var(--dsvm-glow)*0.28)),0 6px 32px rgba(99,102,241,calc(0.18 + var(--dsvm-glow)*0.22))!important;}',

        /* Mini equalizer inside composer call button */
        '.dsvm-mbars{display:inline-flex;align-items:center;gap:2px;height:16px;}',
        '.dsvm-mbar{width:2.2px;height:5px;border-radius:999px;background:currentColor;transition:height 60ms linear;}',

        /* Docked Live Voice Panel — Antigravity-style glass card with flowing aurora glow */
        '.dsvm-dock-wrap{box-sizing:border-box;flex:none;position:relative;z-index:2;width:calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,912px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px));margin:0 auto 4px;padding:0 var(--dsh-composer-dock-inset,8px);--dsvm-glow:0.45;--dsvm-energy:0.2;animation:dsvmDockIn .2s cubic-bezier(.2,.8,.2,1);}',
        '@keyframes dsvmDockIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}',
        '.dsvm-dock-panel{position:relative;isolation:isolate;overflow:hidden;width:100%;box-sizing:border-box;border-radius:var(--dsw-radius-lg,18px);padding:10px 14px 12px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary,#e8eaed);box-shadow:0 8px 28px rgba(0,0,0,.22);}',
        '.dsvm-dock-panel::before{content:"";position:absolute;inset:0;z-index:-2;border-radius:inherit;background:var(--dsw-specific-menu,rgba(22,24,30,.92));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px));pointer-events:none;}',
        '.dsvm-dock-panel::after{content:"";position:absolute;inset:0;z-index:1;border:0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));border-radius:inherit;pointer-events:none;}',

        /* Iridescent flowing aurora layers (Antigravity live voice glow) */
        '.dsvm-aurora,.dsvm-aurora-2{position:absolute;inset:-20% -15% -40%;z-index:-1;pointer-events:none;border-radius:inherit;filter:blur(34px);opacity:calc(var(--dsvm-glow,0.45)*0.85);transition:background .6s ease,opacity .25s ease;will-change:transform,opacity;}',
        '.dsvm-aurora{animation:dsvmAuroraDriftA 6.5s ease-in-out infinite alternate;}',
        '.dsvm-aurora-2{animation:dsvmAuroraDriftB 8.2s ease-in-out infinite alternate;opacity:calc(var(--dsvm-glow,0.45)*0.6);}',
        '@keyframes dsvmAuroraDriftA{0%{transform:translate3d(-12%,10%,0) scale(1)}50%{transform:translate3d(6%,2%,0) scale(1.08)}100%{transform:translate3d(14%,12%,0) scale(0.98)}}',
        '@keyframes dsvmAuroraDriftB{0%{transform:translate3d(12%,16%,0) scale(1.02)}50%{transform:translate3d(-8%,6%,0) scale(1.1)}100%{transform:translate3d(-14%,14%,0) scale(0.96)}}',
        '[data-dsvm-phase="listening"] .dsvm-aurora{background:radial-gradient(60% 75% at 50% 95%,rgba(234,179,8,.58),rgba(34,197,94,.26) 45%,transparent 75%);}',
        '[data-dsvm-phase="listening"] .dsvm-aurora-2{background:radial-gradient(50% 65% at 32% 95%,rgba(163,230,53,.42),rgba(250,204,21,.2) 50%,transparent 78%);}',
        '[data-dsvm-phase="speaking"] .dsvm-aurora{background:radial-gradient(62% 78% at 50% 95%,rgba(59,130,246,.72),rgba(56,189,248,.34) 46%,transparent 76%);}',
        '[data-dsvm-phase="speaking"] .dsvm-aurora-2{background:radial-gradient(52% 68% at 68% 95%,rgba(99,102,241,.5),rgba(14,165,233,.28) 50%,transparent 78%);}',
        '[data-dsvm-phase="thinking"] .dsvm-aurora,[data-dsvm-phase="connecting"] .dsvm-aurora{background:radial-gradient(60% 75% at 50% 95%,rgba(99,102,241,.55),rgba(77,107,254,.3) 48%,transparent 76%);}',
        '[data-dsvm-phase="thinking"] .dsvm-aurora-2,[data-dsvm-phase="connecting"] .dsvm-aurora-2{background:radial-gradient(52% 66% at 38% 95%,rgba(56,189,248,.42),rgba(168,85,247,.25) 50%,transparent 78%);}',
        '[data-dsvm-phase="muted"] .dsvm-aurora,[data-dsvm-phase="muted"] .dsvm-aurora-2{background:radial-gradient(50% 60% at 50% 95%,rgba(148,163,184,.22),transparent 75%);opacity:.35;}',
        '[data-dsvm-phase="error"] .dsvm-aurora{background:radial-gradient(55% 70% at 50% 95%,rgba(239,68,68,.38),transparent 75%);}',
        '[data-dsvm-phase="error"] .dsvm-aurora-2{opacity:0;}',

        /* Top strip: 3-dot indicator + label + timer | live waveform | controls + End pill */
        '.dsvm-dock-head{display:flex;align-items:center;gap:12px;min-height:30px;}',
        '.dsvm-status-group{display:flex;align-items:center;gap:8px;flex:none;min-width:0;}',
        '.dsvm-dots{display:inline-flex;align-items:center;gap:3px;flex:none;}',
        '.dsvm-dot-p{width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#4d6bfe);opacity:.85;}',
        '.dsvm-dots-listening .dsvm-dot-p{background:#eab308;animation:dsvmDotBounce 1.1s ease-in-out infinite;}',
        '.dsvm-dots-speaking .dsvm-dot-p{background:#38bdf8;animation:dsvmDotBounce .85s ease-in-out infinite;}',
        '.dsvm-dots-thinking .dsvm-dot-p,.dsvm-dots-connecting .dsvm-dot-p{background:#818cf8;animation:dsvmDotBounce 1s ease-in-out infinite;}',
        '.dsvm-dots-muted .dsvm-dot-p{background:var(--dsw-alias-label-caption,#81858c);animation:none;}',
        '.dsvm-dots-error .dsvm-dot-p{background:var(--dsw-alias-state-error-primary,#ef4444);animation:none;}',
        '.dsvm-dots .dsvm-dot-p:nth-child(2){animation-delay:.16s;}',
        '.dsvm-dots .dsvm-dot-p:nth-child(3){animation-delay:.32s;}',
        '@keyframes dsvmDotBounce{0%,100%{transform:translateY(0);opacity:.55}50%{transform:translateY(-2px);opacity:1}}',
        '.dsvm-orb{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary,#6b7280);transition:background-color .16s ease;}',
        '.dsvm-orb-connecting,.dsvm-orb-speaking{background:#38bdf8;animation:dsvmOrbPulse 1s ease-in-out infinite;}',
        '.dsvm-orb-listening{background:#eab308;animation:dsvmOrbPulse 1.3s ease-in-out infinite;}',
        '.dsvm-orb-thinking{background:#818cf8;animation:dsvmOrbPulse 1s ease-in-out infinite;}',
        '.dsvm-orb-muted{background:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-orb-error{background:var(--dsw-alias-state-error-primary,#ef4444);}',
        '@keyframes dsvmOrbPulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.28);opacity:.65}}',
        '.dsvm-status-label{font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;}',
        '.dsvm-timer{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);font-variant-numeric:tabular-nums;white-space:nowrap;}',

        /* 20-bar symmetrical live waveform */
        '.dsvm-wave{flex:1;display:flex;align-items:center;justify-content:center;gap:2.5px;height:26px;min-width:60px;overflow:hidden;color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-wave-listening{color:#facc15;}',
        '.dsvm-wave-thinking{color:#818cf8;}',
        '.dsvm-wave-speaking{color:#38bdf8;}',
        '.dsvm-wave-muted,.dsvm-wave-ready,.dsvm-wave-disconnected,.dsvm-wave-error{color:var(--dsw-alias-label-caption,#81858c);opacity:.45;}',
        '.dsvm-wbar{width:2.5px;height:3px;border-radius:999px;background:currentColor;opacity:.88;transition:height 55ms linear;}',

        /* Inline controls + Antigravity End pill */
        '.dsvm-actions{display:flex;align-items:center;gap:6px;flex:none;}',
        '.dsvm-vsep{width:1px;height:16px;background:var(--dsw-alias-border-l2,rgba(255,255,255,.16));margin:0 2px;}',
        '.dsvm-end-pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 11px;border:0;border-radius:999px;background:#cf3a3a;color:#fff;font-size:12.5px;font-weight:600;cursor:pointer;transition:background-color .14s ease,transform .12s ease;}',
        '.dsvm-end-pill:hover{background:#e04646;}',
        '.dsvm-end-pill svg{width:12px;height:12px;flex:none;}',
        '.dsvm-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:999px;corner-shape:round;background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14)) 100%,transparent);color:var(--dsw-alias-label-secondary,#9aa0a6);cursor:pointer;transition:background-color .12s ease,color .12s ease;}',
        '.dsvm-icon-btn:hover{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.24));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-icon-btn-sm{width:22px;height:22px;background:transparent;}',
        '.dsvm-icon-btn-active{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.22));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-icon-btn-muted{color:#f59e0b;}',
        '.dsvm-btn-interrupt{color:#38bdf8;}',
        '.dsvm-btn-interrupt:hover{background:rgba(56,189,248,.18);color:#7dd3fc;}',
        '.dsvm-btn-end:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.15));color:var(--dsw-alias-state-error-primary,#ef4444);}',

        /* Live transcript & Antigravity word-by-word highlighting */
        '.dsvm-caption{font-size:14.5px;line-height:22px;padding:4px 2px 6px;max-height:120px;overflow-y:auto;word-break:break-word;font-weight:450;}',
        '.dsvm-caption-live{color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-caption-muted{color:var(--dsw-alias-label-tertiary,#9aa0a6);font-size:13.5px;font-weight:400;}',
        '.dsvm-last-dim{color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-caption-think{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;color:var(--dsw-alias-label-secondary,#9aa0a6);font-size:13.5px;}',
        '.dsvm-committed{color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-shimmer{color:var(--dsw-alias-label-tertiary,#9aa0a6);animation:dsvmShimmer 1.4s ease-in-out infinite;}',
        '@keyframes dsvmShimmer{0%,100%{opacity:.55}50%{opacity:1}}',
        '.dsvm-caret{display:inline-block;width:2px;height:14px;margin-left:3px;vertical-align:-2px;border-radius:1px;background:#eab308;animation:dsvmBlink .95s steps(1) infinite;}',
        '@keyframes dsvmBlink{0%,50%{opacity:1}51%,100%{opacity:0}}',
        '.dsvm-word{transition:color .09s ease;}',
        '.dsvm-word-done{color:var(--dsw-alias-label-primary,inherit);font-weight:500;}',
        '.dsvm-word-now{color:#7dd3fc;font-weight:600;}',
        '.dsvm-word-next{color:var(--dsw-alias-label-caption,#81858c);font-weight:400;}',

        /* Error inline bar */
        '.dsvm-error-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.12));color:var(--dsw-alias-state-error-primary,#ef4444);font-size:12px;line-height:16px;}',
        '.dsvm-error-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',

        /* Expandable compact drawer inside the dock */
        '.dsvm-drawer{border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));margin-top:2px;padding-top:8px;display:flex;flex-direction:column;gap:8px;max-height:200px;overflow-y:auto;}',
        '.dsvm-drawer-section{display:flex;flex-direction:column;gap:3px;}',
        '.dsvm-drawer-label{font-size:11px;font-weight:500;text-transform:uppercase;letter-spacing:.03em;color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-drawer-empty{font-size:12px;color:var(--dsw-alias-label-caption,#81858c);padding:2px 0;}',
        '.dsvm-hist-list{display:flex;flex-direction:column;gap:3px;}',
        '.dsvm-hist-row{display:flex;align-items:baseline;gap:6px;font-size:12px;line-height:16px;}',
        '.dsvm-hist-role{flex:none;font-size:10.5px;font-weight:500;min-width:40px;color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-hist-transcript .dsvm-hist-role{color:var(--dsw-alias-state-success-primary,#18a957);}',
        '.dsvm-hist-tts .dsvm-hist-role{color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-hist-error .dsvm-hist-role,.dsvm-hist-error .dsvm-hist-text{color:var(--dsw-alias-state-error-primary,#ef4444);}',
        '.dsvm-hist-text{flex:1;min-width:0;color:var(--dsw-alias-label-secondary,inherit);word-break:break-word;}',
        '.dsvm-thread-row{display:flex;align-items:center;gap:6px;font-size:12px;padding:2px 0;}',
        '.dsvm-thread-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.dsvm-thread-badge{font-size:10px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16));color:var(--dsw-alias-label-tertiary,#9aa0a6);}',
        '.dsvm-drawer-footer{display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));}',
        '.dsvm-drawer-footer-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
        '.dsvm-model-row{display:flex;align-items:center;gap:6px;font-size:11.5px;}',
        '.dsvm-model-label{color:var(--dsw-alias-label-tertiary,#9aa0a6);flex:none;}',
        '.dsvm-model-select{flex:1;min-width:0;height:24px;padding:0 6px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-specific-selector,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit);font-size:11.5px;outline:none;cursor:pointer;}',
        '.dsvm-model-meta{font-size:10.5px;color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-text-btn{padding:3px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit);font-size:11.5px;cursor:pointer;}',
        '.dsvm-text-btn:hover{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.22));}',
        '.dsvm-hotkey-chip{font-size:10.5px;padding:1px 6px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));color:var(--dsw-alias-label-tertiary,#9aa0a6);}',

        /* Sidebar power icon button */
        '.dsvm-sidebar-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,#9aa0a6);cursor:pointer;transition:background-color .12s ease,color .12s ease;}',
        '.dsvm-sidebar-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-sidebar-off{opacity:.48;}',
        '.dsvm-sidebar-live{color:var(--dsw-alias-state-success-primary,#18a957);opacity:1;}',
        '.dsvm-sidebar-dot{position:absolute;top:4px;right:4px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#18a957);}',

        /* Off-chat compact fallback pill */
        '.dsvm-float-pill{position:fixed;right:18px;bottom:18px;z-index:9999;display:flex;align-items:center;gap:8px;padding:6px 8px 6px 12px;border-radius:999px;background:var(--dsw-specific-menu,rgba(36,38,44,.92));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(14px));border:0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));color:var(--dsw-alias-label-primary,#e8eaed);box-shadow:0 6px 20px rgba(0,0,0,.22);font-size:12.5px;}',
        '.dsvm-float-label{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',

        /* Spinner + reduced motion */
        '.dsvm-spin{animation:dsvmSpin .8s linear infinite;}',
        '@keyframes dsvmSpin{to{transform:rotate(360deg)}}',
        '@media (prefers-reduced-motion: reduce){.dsvm-orb,.dsvm-dot-p,.dsvm-aurora,.dsvm-aurora-2,.dsvm-call-listening,.dsvm-shimmer,.dsvm-caret,.dsvm-spin,.dsvm-dock-wrap{animation:none!important}}',
      ].join('\n'));

      /* ============ slot registrations ============ */
      var slots = ctx.slots;
      if (!slots) { console.error('[dsvm] slots service absent'); return; }

      // Docked Antigravity-style live voice panel directly above the composer card
      slots.inject('conversation.input.dock', function () {
        return slots.register({
          name: 'conversation.input.dock',
          id: 'dsh-voice-dock',
          order: 50,
          inject: function (sessionId) { return { sessionId: sessionId || '' }; },
        }, LiveVoiceDock);
      });

      // Live Call button right in the composer trailing toolbar (next to model & send)
      slots.inject('conversation.input.right', function () {
        return slots.register({
          name: 'conversation.input.right',
          id: 'dsh-voice-call',
          order: 10,
          inject: function (sessionId) { return { sessionId: sessionId || '' }; },
        }, LiveCallButton);
      });

      // Subtle sidebar footer power toggle
      slots.inject('sidebar.footer.action', function () {
        return slots.register({
          name: 'sidebar.footer.action',
          id: 'dsh-voice-toggle',
        }, SidebarToggle);
      });

      // Off-chat fallback pill (hidden whenever composer dock is mounted)
      slots.inject('shell.overlay', function () {
        return slots.register({
          name: 'shell.overlay',
          id: 'dsh-voice-pill',
          order: 50,
        }, FallbackPill);
      });

      /* ============ fiber lifecycle ============ */
      ctx.effect(function () {
        refreshState().then(function (st) {
          installHotkey();
          if (st && st.powered && st.helperReady) connectWs();
        });
        var poll = ctx.interval(function () {
          refreshState();
          installHotkey();
        }, 4000);
        var onGesture = function () { seedPlayCtx(); };
        if (document && typeof document.addEventListener === 'function') {
          document.addEventListener('pointerdown', onGesture, true);
          document.addEventListener('keydown', onGesture, true);
        }
        return function () {
          poll();
          stopCallTimer();
          if (animRaf && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(animRaf);
            animRaf = 0;
          }
          if (document && typeof document.removeEventListener === 'function') {
            document.removeEventListener('pointerdown', onGesture, true);
            document.removeEventListener('keydown', onGesture, true);
          }
          uninstallHotkey();
          disconnectWs();
          stopMic();
          Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
          if (play.ctxP) { try { play.ctxP.close(); } catch (e) {} play.ctxP = null; }
        };
      });

      console.log('[dsvm] client half activated (Antigravity live UI)');
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});

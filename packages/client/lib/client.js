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
        ttsVoices: null,          // full Cartesia catalog: [{id,name,language,gender}] (null = not loaded yet)
        ttsVoicesLoading: false,
        ttsVoicesError: '',
        agentProgress: null,     // { sessionId, step, tool, text, busy, updatedAt }
        chatProgress: null,      // { text, startedAt } — fast voice-chat generation
        activeSessionId: '',     // chat sessionId currently bound to live call
        errorText: '',
        switchStatus: '',        // neutral non-error notice while a model/voice switch reconnects
        drawerOpen: false,       // expandable settings/threads/history drawer inside dock
        secTtsOpen: true,        // TTS model section (top, expanded by default)
        ttsGenderFilter: 'all',  // 'all' | 'female' | 'male'
        providers: { gemini: true, cartesia: true, elevenlabs: false },
        secThreadsOpen: false,   // Threads section (middle, collapsed by default)
        secHistoryOpen: false,   // Dialogue history section (bottom, collapsed by default)
        dockCount: 0,            // how many conversation.input.dock instances are mounted
      });

      var lastLocalTransitionAt = 0;
      var liveGen = 0;
      var callTimerDisposer = null;
      var IDLE_WARN_MS = 3 * 60 * 1000;   // 3 min silence -> spoken check-in
      var IDLE_DROP_MS = 2 * 60 * 1000;   // +2 min after check-in -> auto hang-up
      var idleLastActivityAt = 0;
      var idleWarnedAt = 0;
      var idleNotice = '';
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

      // Switching the TTS model/voice/language restarts the helper, which
      // briefly drops the audio socket. Present that as a neutral status
      // notice (switchStatus -> grey info bar) rather than as an error: the
      // red danger bar stays reserved for real failures and quota exhaustion.
      function switchVoiceConfig(patch, notice) {
        var live = store.get().liveActive;
        if (live) {
          markLocal({ errorText: '', switchStatus: notice || 'Переключаю модель…' });
          rpc('voice.error.clear');
        }
        return rpc('voice.config.set', { patch: patch }).then(function (res) {
          if (!res || !res.ok) {
            var message = (res && res.error && res.error.message) || 'Не удалось применить настройки озвучки.';
            store.set({ switchStatus: '', errorText: message });
            return res;
          }
          return res;
        }, function (err) {
          var message = 'Не удалось применить настройки озвучки: ' + String(err && err.message || err);
          store.set({ switchStatus: '', errorText: message });
          return { ok: false, error: { message: message } };
        });
      }

      // Load the complete Cartesia voice library through the host RPC. The
      // host reads the API key server-side, follows /voices pagination (100
      // per page) and returns all languages; no `language=` query is sent.
      // Filtering happens locally in the drawer, so «Авто» shows every voice.
      function loadTtsVoices(refresh) {
        if (store.get().ttsVoicesLoading) return Promise.resolve(null);
        store.set({ ttsVoicesLoading: true, ttsVoicesError: '' });
        return rpc('voice.tts.voices', {
          provider: 'cartesia',
          model: (store.get().models && store.get().models.tts) || '',
          refresh: !!refresh,
        }).then(function (res) {
          if (!res || !res.ok) {
            var message = (res && res.error && res.error.message) || 'Не удалось загрузить голоса Cartesia.';
            store.set({ ttsVoicesLoading: false, ttsVoicesError: message });
            return null;
          }
          var voices = Array.isArray(res.voices) ? res.voices.filter(function (v) {
            return v && typeof v.id === 'string' && v.id.length;
          }).map(function (v) {
            return {
              id: v.id,
              name: (typeof v.name === 'string' && v.name.trim()) ? v.name.trim() : v.id,
              language: typeof v.language === 'string' ? v.language : '',
              gender: typeof v.gender === 'string' ? v.gender : '',
            };
          }) : [];
          store.set({ ttsVoicesLoading: false, ttsVoices: voices, ttsVoicesError: '' });
          // If the filter was changed while the catalog was still loading,
          // reconcile the active voice with the now-visible (filtered) list.
          var stNow = store.get();
          var curModel = (stNow.models && stNow.models.tts) || '';
          if (voices.length && curModel.indexOf('cartesia:') === 0) {
            var langNow = (stNow.models && stNow.models.language) || 'ru';
            var gNow = stNow.ttsGenderFilter || 'all';
            var pool = voices;
            if (langNow !== 'auto') {
              pool = pool.filter(function (v) {
                var l = String(v.language || '').toLowerCase();
                return !l || l === langNow || l.indexOf(langNow + '-') === 0;
              });
            }
            if (gNow !== 'all') pool = pool.filter(function (v) { return v.gender === gNow; });
            var curVoice = (stNow.models && stNow.models.voice) || '';
            var hasVoice = pool.some(function (v) { return v.id === curVoice; });
            if (!hasVoice && pool.length) {
              var picked = pool[0].id;
              store.set({ models: Object.assign({}, stNow.models || {}, { voice: picked }) });
              switchVoiceConfig({ voiceName: picked }, 'Применяю настройки озвучки…');
            }
          }
          return voices;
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

      function markActivity() {
        idleLastActivityAt = Date.now();
        idleWarnedAt = 0;
        if (idleNotice) {
          idleNotice = '';
          if (store.get().errorText === 'Лайв-чат отключён из-за неактивности.') {
            store.set({ errorText: '' });
          }
        }
      }
      function formatVoiceError(code, rawMessage) {
        var msg = String(rawMessage || code || '').trim();
        var lower = (String(code || '') + ' ' + msg).toLowerCase();
        if (
          /429|resource_exhausted|quota|rate.?limit|too many requests|per.?day|per.?minute|exceeded.*limit/.test(lower)
        ) {
          return 'Достигнут лимит запросов или квоты модели Gemini. Подождите немного или смените TTS-модель в меню (≡).';
        }
        if (
          /token|credit|balance|billing|insufficient|payment|fund|depleted/.test(lower)
        ) {
          return 'Закончились токены или квота аккаунта модели. Проверьте баланс/тариф API или выберите другую модель.';
        }
        if (
          /tts_auth|stt_auth|api[ _-]?key|unauthenticated|permission_denied|401|403/.test(lower)
        ) {
          return 'Ошибка доступа к Gemini API (проверьте GEMINI_API_KEY / GOOGLE_API_KEY).';
        }
        if (/the operation was aborted|1008/.test(lower)) {
          return 'Соединение с Gemini Live сброшено, переподключаюсь…';
        }
        return msg || 'Неизвестная ошибка голосового модуля';
      }

      /* ============ call duration + inactivity monitor ============ */
      function startCallTimer() {
        stopCallTimer();
        var started = Date.now();
        idleLastActivityAt = started;
        idleWarnedAt = 0;
        store.set({ callStartedAt: started, callElapsedSec: 0 });
        callTimerDisposer = ctx.interval(function () {
          var st = store.get();
          if (!st.liveActive) { stopCallTimer(); return; }
          var now = Date.now();
          store.set({ callElapsedSec: Math.max(0, Math.floor((now - started) / 1000)) });
          // Only warn when waiting on the user (not while muted, thinking, or speaking).
          if (st.userMuted || st.phase !== 'listening') return;
          if (!idleWarnedAt && now - idleLastActivityAt >= IDLE_WARN_MS) {
            idleWarnedAt = now;
            var checkInText = 'Вы ещё здесь? Если нет, я отключусь через пару минут.';
            store.set({ lastCommitted: '', partial: '', speakingText: checkInText, speakProgress: 0 });
            rpc('voice.tts.say', { text: checkInText, priority: 1 });
          } else if (idleWarnedAt && now - idleWarnedAt >= IDLE_DROP_MS) {
            idleNotice = 'Лайв-чат отключён из-за неактивности.';
            endLiveLocal();
            store.set({ errorText: idleNotice });
            rpc('voice.call.stop');
          }
        }, 1000);
      }
      function stopCallTimer() {
        if (callTimerDisposer) { try { callTimerDisposer(); } catch (e) {} callTimerDisposer = null; }
        idleLastActivityAt = 0;
        idleWarnedAt = 0;
        store.set({ callStartedAt: 0, callElapsedSec: 0 });
      }
      function formatDuration(sec) {
        var s = Math.max(0, Math.floor(sec || 0));
        var m = Math.floor(s / 60);
        var r = s % 60;
        return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
      }

      /* ============ WebSocket session (audio leg) ============ */
      var net = {
        ws: null, backoffMs: 500, closedByUs: false, pingDisposer: null, waiters: [], helloToken: '',
        autoResume: false,     // next successful open is a reconnect during an active live call
        reconnectPending: false,
      };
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
            if (net.autoResume) {
              net.autoResume = false;
              if (store.get().liveActive) resumeLiveAfterReconnect(ws);
            }
          };
          ws.onmessage = function (ev) {
            var msg = null;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            handleServer(msg);
          };
          ws.onclose = function () {
            if (net.ws !== ws) return;
            if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
            net.ws = null;
            stopMic();
            resetPlayback();
            if (!net.closedByUs) {
              if (store.get().liveActive) {
                // A model/voice switch intentionally restarts the helper. That
                // is a neutral transition, not an error: do not put it into
                // errorText (which renders the red danger strip). Genuine
                // connection losses keep the red error notice.
                if (store.get().switchStatus) {
                  store.set({ phase: 'connecting', errorText: '' });
                } else {
                  store.set({ phase: 'connecting', errorText: 'Связь прервалась, переподключаюсь…' });
                }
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
        net.autoResume = false;
        net.reconnectPending = false;
        resolveWaiters(false);
        if (net.pingDisposer) { net.pingDisposer(); net.pingDisposer = null; }
        if (net.ws) { try { net.ws.close(1000, 'power off'); } catch (e) {} net.ws = null; }
        stopMic();
        resetPlayback();
      }
      function scheduleReconnect() {
        if (!store.get().liveActive) store.set({ phase: 'disconnected' });
        if (net.reconnectPending) return;
        net.reconnectPending = true;
        var delay = net.backoffMs;
        net.backoffMs = Math.min(net.backoffMs * 2, 8000);
        var myGen = liveGen;
        ctx.timeout(function () {
          net.reconnectPending = false;
          if (myGen !== liveGen || !store.get().liveActive || net.closedByUs) return;
          if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
          refreshState().then(function (st) {
            if (myGen !== liveGen || !store.get().liveActive || net.closedByUs) return;
            if (net.ws && (net.ws.readyState === 0 || net.ws.readyState === 1)) return;
            if (st && st.helperReady) {
              // connectWs itself is also used for the initial startLive(true)
              // call; only reconnect attempts resume an already active call.
              net.autoResume = true;
              connectWs();
            } else {
              // The replacement helper can take longer than one backoff tick
              // to spawn (model change restarts it). Keep retrying instead of
              // giving up after the first not-ready poll.
              scheduleReconnect();
            }
          });
        }, delay);
      }

      // Called from ws.onopen only after an automatic reconnect. The server
      // side has already torn down the old helper on a model/config change, so
      // the new WebSocket must re-open the audio leg explicitly: restart the
      // microphone tap and send voice.listen.start again. Without this the dock
      // stayed in «Подключение…» forever even though the socket was healthy.
      function resumeLiveAfterReconnect(socket) {
        var myGen = liveGen;
        if (!store.get().liveActive) return;
        if (store.get().userMuted) {
          markLocal({ phase: 'ready', errorText: '', switchStatus: '' });
          return;
        }
        markLocal({ phase: 'connecting' });
        startMic().then(function (okMic) {
          if (myGen !== liveGen || net.ws !== socket) return;
          if (!okMic) {
            if (store.get().liveActive) {
              markLocal({ phase: 'connecting', errorText: 'Не удалось снова включить микрофон после переподключения.', switchStatus: '' });
            }
            return;
          }
          return rpc('voice.listen.start', {
            mode: 'live',
            commit: 'vad',
            sessionId: store.get().activeSessionId || '',
          }).then(function (res) {
            if (myGen !== liveGen || net.ws !== socket) return;
            if (!res || !res.ok) {
              var errMsg = (res && res.error && res.error.message) || 'Не удалось возобновить прослушивание';
              markLocal({ phase: 'connecting', errorText: errMsg, switchStatus: '' });
              // Force ws.onclose -> scheduleReconnect so a transient server
              // rejection retries the whole resume sequence.
              try { socket.close(1011, 'resume failed'); } catch (e) {}
              return;
            }
            markLocal({ phase: 'listening', partial: '', errorText: '', switchStatus: '' });
            refreshThreads();
          });
        });
      }

      /* ============ server message handler ============ */
      function resumeListeningAfterSpeech() {
        var st = store.get();
        speakSync.active = false;
        speakSync.duration = 0;
        if (st.liveActive && !st.userMuted) {
          if (!idleWarnedAt) markActivity();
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
            markActivity();
            if (store.get().phase === 'speaking') bargeIn();
            store.set({ partial: typeof msg.text === 'string' ? msg.text : '', errorText: '' });
            break;
          case 'stt.committed':
            markActivity();
            markLocal({
              lastCommitted: msg.text || '',
              partial: '',
              errorText: '',
              chatProgress: null,
              phase: store.get().liveActive ? 'thinking' : 'ready',
            });
            break;
          case 'stt.error': {
            if (store.get().userMuted && msg.code === 'stt_net') break; // expected idle close while paused
            var friendlyStt = formatVoiceError(msg.code, msg.message);
            if (msg.code === 'stt_net') {
              store.set({ errorText: friendlyStt });
            } else {
              stopMic();
              stopCallTimer();
              markLocal({
                liveActive: false,
                userMuted: false,
                phase: 'ready',
                errorText: friendlyStt,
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
            var friendlyTts = formatVoiceError(msg.code, msg.message);
            store.set({ errorText: 'Озвучка недоступна: ' + friendlyTts });
            resumeListeningAfterSpeech();
            break;
          }
          case 'error':
            console.error('[dsvm]', msg.code, msg.message);
            if (msg.message) store.set({ errorText: formatVoiceError(msg.code, msg.message) });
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
            providers: (st.providers && typeof st.providers === 'object') ? st.providers : cur.providers,
            agentProgress: (st.agentProgress && typeof st.agentProgress === 'object') ? st.agentProgress : null,
            chatProgress: (st.chatProgress && typeof st.chatProgress === 'object') ? st.chatProgress : null,
          };
          if (st.filters && typeof st.filters.gender === 'string') patch.ttsGenderFilter = st.filters.gender;
          var withinLocalGuard = (Date.now() - lastLocalTransitionAt) < 2500;
          if (!withinLocalGuard && cur.phase !== 'connecting') {
            if (play.activeCount > 0) {
              patch.phase = 'speaking';
            } else if (cur.liveActive) {
              if (st.phase === 'thinking' || st.phase === 'speaking' || st.phase === 'listening') {
                patch.phase = cur.userMuted && st.phase === 'listening' ? 'ready' : st.phase;
              } else if (st.phase === 'ready' && cur.phase === 'thinking' && !st.agentProgress && !st.chatProgress) {
                // Host already exited `thinking` (e.g. empty turn, error, cancel):
                // return smoothly to listening so the dock never hangs forever.
                patch.phase = cur.userMuted ? 'ready' : 'listening';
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
            if (typeof st.lastError === 'string' && st.lastError && !cur.errorText && !cur.userMuted && !cur.switchStatus) {
              patch.errorText = formatVoiceError('', st.lastError);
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
        net.autoResume = false;
        net.reconnectPending = false;
        markLocal({
          liveActive: true,
          userMuted: false,
          phase: 'connecting',
          partial: '',
          speakingText: '',
          speakProgress: 0,
          errorText: '',
          switchStatus: '',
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
            markLocal({ phase: 'listening', partial: '', errorText: '', switchStatus: '' });
            refreshThreads();
          });
        });
      }
      function endLiveLocal() {
        liveGen++;
        net.autoResume = false;
        net.reconnectPending = false;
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
          switchStatus: '',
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
          store.set({ userMuted: true, level: 0, errorText: '' });
          stopMic();
          // Cleanly pause upstream STT so Gemini Live doesn't abort the idle WS after 30s.
          rpc('voice.listen.pause');
          if (st.phase === 'listening') markLocal({ phase: 'ready' });
        } else {
          markActivity();
          store.set({ userMuted: false, errorText: '' });
          if (play.activeCount <= 0) {
            markLocal({ phase: 'listening' });
            startMic().then(function (ok) {
              if (ok && store.get().liveActive && !store.get().userMuted) {
                rpc('voice.listen.start', {
                  mode: 'live',
                  commit: 'vad',
                  sessionId: store.get().activeSessionId || '',
                });
              }
            });
          }
        }
      }
      function interruptSpeech() {
        seedPlayCtx();
        markActivity();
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

      /* ============ smooth 60fps directional aurora + word-sync loop ============ */
      function ensureWaveformLoop() {
        if (animRaf || typeof requestAnimationFrame !== 'function') return;
        var lastWordTick = 0;
        var smoothEnergy = 0;
        function tick(ts) {
          var st = store.get();
          var active = st.liveActive || st.phase === 'speaking' || st.phase === 'listening' || st.phase === 'connecting' || st.phase === 'thinking';
          if (!active) { animRaf = 0; return; }
          wavePhase += 0.06;
          var useMic = st.phase === 'listening' && !st.userMuted && mic.analyser && mic.freqBuf;
          var usePlay = st.phase === 'speaking' && play.analyser && play.freqBuf;
          var bins = null;
          if (usePlay) { play.analyser.getByteFrequencyData(play.freqBuf); bins = play.freqBuf; }
          else if (useMic) { mic.analyser.getByteFrequencyData(mic.freqBuf); bins = mic.freqBuf; }

          var rawEnergy = 0;
          if (bins) {
            var eSum = 0;
            var eCount = Math.min(bins.length, 14);
            for (var eb = 0; eb < eCount; eb++) eSum += bins[eb];
            rawEnergy = eCount > 0 ? Math.min(1, (eSum / eCount) / 115) : 0;
          } else if (st.phase === 'listening' && !st.userMuted) {
            rawEnergy = Math.min(1, st.level * 1.25);
          } else if (st.phase === 'thinking' || st.phase === 'connecting') {
            rawEnergy = 0.25 + 0.14 * (Math.sin(wavePhase * 1.1) * 0.5 + 0.5);
          } else if (st.phase === 'speaking') {
            rawEnergy = 0.42 + 0.2 * (Math.sin(wavePhase * 1.3) * 0.5 + 0.5);
          }
          // Smooth attack/release so the light beam breathes organically with voice volume.
          smoothEnergy += (rawEnergy - smoothEnergy) * (rawEnergy > smoothEnergy ? 0.32 : 0.12);
          var glowVal = (st.userMuted && st.phase !== 'speaking') ? 0.14 : (0.32 + smoothEnergy * 0.68);
          var glowScale = (0.94 + smoothEnergy * 0.28).toFixed(3);
          if (glowTargetRef && glowTargetRef.style) {
            glowTargetRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            glowTargetRef.style.setProperty('--dsvm-energy', smoothEnergy.toFixed(3));
            glowTargetRef.style.setProperty('--dsvm-scale', glowScale);
          }
          if (cardRef && cardRef.style) {
            cardRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            cardRef.style.setProperty('--dsvm-energy', smoothEnergy.toFixed(3));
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
      function IconChevron(open, size) {
        return svg('0 0 16 16', size || 13, [
          el('path', { key: '1', d: 'M6 4l4 4-4 4' }),
        ], 'dsvm-chev' + (open ? ' dsvm-chev-open' : ''));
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
        // Preload the Cartesia voice catalog once (when the provider is
        // configured). The host fetches every page of /voices, so selecting
        // «Авто» can list voices of all languages instead of the old
        // five-voice Russian-only stub.
        React.useEffect(function () {
          if (s.providers && s.providers.cartesia && s.ttsVoices === null && !s.ttsVoicesLoading && !s.ttsVoicesError) {
            loadTtsVoices(false);
          }
        }, [s.providers && s.providers.cartesia, s.drawerOpen]);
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

        var visible = s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.drawerOpen || !!s.errorText || !!s.switchStatus;
        if (!visible) return null;

        var pk = phaseKeyOf(s);
        var label = phaseLabelOf(s);
        var glowPhase = pk;

        // Caption block — prominent Antigravity-style typography (no bar graph)
        var captionNode = null;
        if (s.phase === 'speaking') {
          captionNode = el(SpokenCaption, { text: s.speakingText, progress: s.speakProgress });
        } else if (s.phase === 'thinking') {
          var progText = (s.chatProgress && s.chatProgress.text)
            ? s.chatProgress.text
            : ((s.agentProgress && s.agentProgress.text) ? s.agentProgress.text : 'Формулирую ответ…');
          captionNode = el('div', { className: 'dsvm-caption dsvm-caption-think' },
            s.lastCommitted ? el('span', { className: 'dsvm-committed' }, s.lastCommitted) : null,
            el('span', { className: 'dsvm-shimmer' }, progText),
            el('button', {
              type: 'button',
              className: 'dsvm-text-btn',
              title: 'Остановить текущий шаг агента',
              onClick: function () {
                rpc('voice.agent.cancel', { id: sessionId || s.activeSessionId });
                markLocal({ phase: s.userMuted ? 'ready' : 'listening', agentProgress: null, chatProgress: null });
              },
            }, 'Прервать')
          );
        } else if (s.liveActive && s.userMuted) {
          captionNode = el('div', { className: 'dsvm-caption dsvm-caption-muted' }, 'Микрофон на паузе — нажмите на иконку микрофона, чтобы продолжить.');
        } else if (s.phase === 'connecting') {
          captionNode = el('div', { className: 'dsvm-caption dsvm-caption-muted' }, s.switchStatus ? 'Подключаюсь…' : 'Подключаю Gemini Live и микрофон…');
        } else if (s.liveActive) {
          captionNode = s.partial
            ? el('div', { className: 'dsvm-caption dsvm-caption-live' },
                s.partial,
                el('span', { className: 'dsvm-caret' }))
            : el('div', { className: 'dsvm-caption dsvm-caption-muted' },
                s.speakingText
                  ? s.speakingText
                  : [
                      s.lastCommitted ? el('span', { key: 'l', className: 'dsvm-last-dim' }, s.lastCommitted + ' · ') : null,
                      'Говорите — я слушаю…',
                    ]);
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
          function accordionHead(title, count, isOpen, onToggle) {
            return el('button', {
              type: 'button',
              className: 'dsvm-acc-head',
              'aria-expanded': isOpen ? 'true' : 'false',
              onClick: onToggle,
            },
              el('span', { className: 'dsvm-drawer-label' }, title),
              count !== null && count !== undefined
                ? el('span', { className: 'dsvm-acc-count' }, String(count))
                : null,
              el('span', { className: 'dsvm-acc-spacer' }),
              el('span', { className: 'dsvm-acc-toggle', title: isOpen ? 'Свернуть' : 'Развернуть' },
                IconChevron(isOpen, 13))
            );
          }
          drawerNode = el('div', { className: 'dsvm-drawer' },
            // 1. TTS model & engine settings (top)
            el('div', { className: 'dsvm-drawer-section' },
              accordionHead('TTS-модель', null, s.secTtsOpen, function () {
                store.set({ secTtsOpen: !store.get().secTtsOpen });
              }),
              s.secTtsOpen ? (function () {
                var rawCurrentModel = (s.models && s.models.tts) || 'gemini-3.8-flash-lite-tts';
                var currentModel = (rawCurrentModel === 'cartesia:sonic-2' || rawCurrentModel === 'cartesia:sonic-latest' ||
                  rawCurrentModel === 'cartesia:sonic-turbo' || rawCurrentModel === 'cartesia:sonic')
                  ? 'cartesia:sonic-3.6' : rawCurrentModel;
                var isCartesia = currentModel.indexOf('cartesia:') === 0;
                var geminiVoices = [
                  { value: 'Kore', label: 'Kore (женский)', gender: 'female' },
                  { value: 'Aoede', label: 'Aoede (женский)', gender: 'female' },
                  { value: 'Zephyr', label: 'Zephyr (женский)', gender: 'female' },
                  { value: 'Puck', label: 'Puck (мужской)', gender: 'male' },
                  { value: 'Charon', label: 'Charon (мужской)', gender: 'male' },
                  { value: 'Fenrir', label: 'Fenrir (мужской)', gender: 'male' }
                ];
                // These five Russian voices are only an offline fallback
                // while the complete Cartesia catalog is loading / unavailable.
                // The real list comes from voice.tts.voices (all languages).
                var cartesiaFallbackVoices = [
                  { value: '7a62541e-5492-410e-95ff-3abd096fce87', label: 'Natalia (RU, женский)', gender: 'female', language: 'ru' },
                  { value: '25b7aaa6-1670-42dc-b791-419322400803', label: 'Daria (RU, женский)', gender: 'female', language: 'ru' },
                  { value: '064b17af-d36b-4bfb-b003-be07dba1b649', label: 'Tatiana (RU, женский)', gender: 'female', language: 'ru' },
                  { value: '1e4176b1-3db9-44d6-a601-4fe68b041942', label: 'Sergei (RU, мужской)', gender: 'male', language: 'ru' },
                  { value: '069ff31a-5524-4945-a403-f746ee617507', label: 'Alexei (RU, мужской)', gender: 'male', language: 'ru' }
                ];
                var cartesiaCatalogVoices = [];
                if (Array.isArray(s.ttsVoices)) {
                  for (var vi = 0; vi < s.ttsVoices.length; vi++) {
                    var cv = s.ttsVoices[vi];
                    if (!cv || typeof cv.id !== 'string' || !cv.id) continue;
                    var cl = String(cv.language || '').toLowerCase();
                    var cg = cv.gender === 'female' ? 'женский' : (cv.gender === 'male' ? 'мужской' : (cv.gender === 'neutral' ? 'нейтральный' : ''));
                    var cmeta = [];
                    if (cl) cmeta.push(cl.toUpperCase());
                    if (cg) cmeta.push(cg);
                    var cname = (typeof cv.name === 'string' && cv.name) ? cv.name : cv.id;
                    cartesiaCatalogVoices.push({
                      value: cv.id,
                      label: cname + (cmeta.length ? ' (' + cmeta.join(', ') + ')' : ''),
                      gender: cv.gender || '',
                      language: cl,
                    });
                  }
                }
                var voiceCatalogReady = cartesiaCatalogVoices.length > 0;
                var cartesiaVoices = voiceCatalogReady ? cartesiaCatalogVoices : cartesiaFallbackVoices;
                var allVoices = isCartesia ? cartesiaVoices : geminiVoices;
                var genderFilter = s.ttsGenderFilter || 'all';
                var languageFilter = (s.models && s.models.language) || 'ru';
                var applyVoiceFilters = function (pool, g, lang) {
                  var langPool = pool;
                  if (isCartesia && lang !== 'auto' && voiceCatalogReady) {
                    langPool = pool.filter(function (v) {
                      return !v.language || v.language === lang || v.language.indexOf(lang + '-') === 0;
                    });
                  }
                  return g === 'all' ? langPool : langPool.filter(function (v) { return v.gender === g; });
                };
                var filteredVoices = applyVoiceFilters(allVoices, genderFilter, languageFilter);
                var currentVoice = (s.models && s.models.voice) || (allVoices[0] ? allVoices[0].value : 'Kore');
                var hasCurrent = filteredVoices.some(function (v) { return v.value === currentVoice; });
                var effectiveVoice = hasCurrent ? currentVoice : (filteredVoices[0] ? filteredVoices[0].value : '');
                return el('div', { className: 'dsvm-acc-body' },
                  el('div', { className: 'dsvm-model-row' },
                    el('span', { className: 'dsvm-model-label' }, 'Модель'),
                    el('select', {
                      className: 'dsvm-model-select',
                      value: currentModel,
                      onChange: function (e) {
                        var val = e.target && e.target.value;
                        if (!val) return;
                        var nextIsCartesia = val.indexOf('cartesia:') === 0;
                        var nextPool = nextIsCartesia ? cartesiaVoices : geminiVoices;
                        var stNow = store.get();
                        var g = stNow.ttsGenderFilter || 'all';
                        var langNow = (stNow.models && stNow.models.language) || 'ru';
                        var nextLangPool = nextPool;
                        if (nextIsCartesia && langNow !== 'auto' && voiceCatalogReady) {
                          nextLangPool = nextPool.filter(function (v) {
                            return !v.language || v.language === langNow || v.language.indexOf(langNow + '-') === 0;
                          });
                        }
                        var nextFiltered = g === 'all' ? nextLangPool : nextLangPool.filter(function (v) { return v.gender === g; });
                        if (!nextFiltered.length) nextFiltered = nextPool;
                        var nextVoice = (nextFiltered[0] && nextFiltered[0].value) || (nextPool[0] && nextPool[0].value) || 'Kore';
                        var curVoice = (stNow.models && stNow.models.voice) || '';
                        var keepVoice = nextPool.some(function (v) { return v.value === curVoice; });
                        var patch = { ttsModel: val };
                        var nextModels = Object.assign({}, stNow.models || {}, { tts: val });
                        if (!keepVoice) {
                          patch.voiceName = nextVoice;
                          nextModels.voice = nextVoice;
                        }
                        store.set({ models: nextModels });
                        switchVoiceConfig(patch, 'Переключаю модель…');
                        if (nextIsCartesia && !voiceCatalogReady) loadTtsVoices(false);
                      },
                    },
                      el('option', { value: 'gemini-3.8-flash-lite-tts' }, 'Gemini 3.8 Flash Lite (быстрая)'),
                      el('option', { value: 'gemini-3.8-flash-tts' }, 'Gemini 3.8 Flash (качество)'),
                      el('option', { value: 'gemini-3.1-flash-tts-preview' }, 'Gemini 3.1 Flash Preview'),
                      el('option', { value: 'gemini-2.5-flash-preview-tts' }, 'Gemini 2.5 Flash Preview (ранняя)'),
                      el('option', { value: 'gemini-2.5-pro-preview-tts' }, 'Gemini 2.5 Pro Preview (ранняя)'),
                      (s.providers && s.providers.cartesia)
                        ? el('option', { value: 'cartesia:sonic-3.6' }, 'Cartesia Sonic 3.6 (новая)')
                        : null,
                      (s.providers && s.providers.cartesia)
                        ? el('option', { value: 'cartesia:sonic-3.5' }, 'Cartesia Sonic 3.5')
                        : null,
                      (s.providers && s.providers.cartesia)
                        ? el('option', { value: 'cartesia:sonic-3' }, 'Cartesia Sonic 3 (стабильная)')
                        : null,
                      (s.providers && s.providers.elevenlabs)
                        ? el('option', { value: 'elevenlabs:eleven_multilingual_v2' }, 'ElevenLabs Multilingual v2')
                        : null
                    )
                  ),
                  isCartesia && s.ttsVoicesLoading ? el('div', { className: 'dsvm-model-meta' }, 'Загружаю все голоса Cartesia…') : null,
                  isCartesia && s.ttsVoicesError ? el('div', { className: 'dsvm-model-meta' },
                    'Не удалось загрузить голоса: ' + String(s.ttsVoicesError).slice(0, 180) + ' ',
                    el('button', {
                      type: 'button',
                      className: 'dsvm-text-btn',
                      onClick: function () { loadTtsVoices(true); },
                    }, 'Повторить')
                  ) : null,
                  isCartesia && voiceCatalogReady ? el('div', { className: 'dsvm-model-meta' },
                    'Голосов: ' + filteredVoices.length + ' из ' + allVoices.length + ' · ' +
                    (languageFilter === 'auto' ? 'все языки' : String(languageFilter).toUpperCase())
                  ) : null,
                  el('div', { className: 'dsvm-model-row' },
                    el('span', { className: 'dsvm-model-label' }, 'Фильтр'),
                    el('div', { style: { display: 'flex', gap: '6px', flex: '1', minWidth: '0' } },
                      el('select', {
                        className: 'dsvm-model-select',
                        style: { flex: '1', minWidth: '0' },
                        value: genderFilter,
                        onChange: function (e) {
                          var g = (e.target && e.target.value) || 'all';
                          var stNow = store.get();
                          var langNow = (stNow.models && stNow.models.language) || 'ru';
                          var nextList = applyVoiceFilters(allVoices, g, langNow);
                          var cur = (stNow.models && stNow.models.voice) || 'Kore';
                          var keep = nextList.some(function (v) { return v.value === cur; });
                          if (!keep && nextList[0]) {
                            store.set({
                              ttsGenderFilter: g,
                              models: Object.assign({}, store.get().models || {}, { voice: nextList[0].value }),
                            });
                            switchVoiceConfig({ voiceName: nextList[0].value, ttsGenderFilter: g }, 'Применяю настройки озвучки…');
                          } else {
                            store.set({ ttsGenderFilter: g });
                            // Persist the filter even when the active voice
                            // already satisfies it (no helper restart needed).
                            rpc('voice.config.set', { patch: { ttsGenderFilter: g } });
                          }
                        },
                      },
                        el('option', { value: 'all' }, 'Все'),
                        el('option', { value: 'female' }, 'Женский'),
                        el('option', { value: 'male' }, 'Мужской')
                      ),
                      el('select', {
                        className: 'dsvm-model-select',
                        style: { flex: '1', minWidth: '0' },
                        value: (s.models && s.models.language) || 'ru',
                        onChange: function (e) {
                          var val = e.target && e.target.value;
                          if (!val) return;
                          var stNow = store.get();
                          var nextModels = Object.assign({}, stNow.models || {}, { language: val });
                          var patch = { language: val };
                          if (isCartesia && voiceCatalogReady) {
                            var nextList = applyVoiceFilters(allVoices, stNow.ttsGenderFilter || 'all', val);
                            var cur = nextModels.voice || '';
                            var keep = nextList.some(function (v) { return v.value === cur; });
                            if (!keep && nextList[0]) {
                              nextModels.voice = nextList[0].value;
                              patch.voiceName = nextList[0].value;
                            }
                          }
                          store.set({ models: nextModels });
                          switchVoiceConfig(patch, 'Применяю настройки озвучки…');
                          if (isCartesia && !voiceCatalogReady) loadTtsVoices(false);
                        },
                      },
                        el('option', { value: 'ru' }, 'Русский (ru)'),
                        el('option', { value: 'en' }, 'English (en)'),
                        el('option', { value: 'auto' }, 'Авто (все голоса)')
                      )
                    )
                  ),
                  el('div', { className: 'dsvm-model-row' },
                    el('span', { className: 'dsvm-model-label' }, 'Голос'),
                    el('select', {
                      className: 'dsvm-model-select',
                      value: effectiveVoice,
                      onChange: function (e) {
                        var val = e.target && e.target.value;
                        if (!val) return;
                        store.set({ models: Object.assign({}, store.get().models || {}, { voice: val }) });
                        switchVoiceConfig({ voiceName: val }, 'Применяю настройки озвучки…');
                      },
                    },
                      filteredVoices.length
                        ? filteredVoices.map(function (v) {
                            return el('option', { key: v.value, value: v.value }, v.label);
                          })
                        : el('option', { value: '' }, 'Нет голосов под фильтр')
                    ),
                    el('button', {
                      type: 'button',
                      className: 'dsvm-text-btn',
                      title: 'Проиграть пример голоса',
                      style: { padding: '3px 8px', flexShrink: '0' },
                      onClick: function () {
                        rpc('voice.tts.say', { text: 'Привет! Вот так звучит этот голос.', priority: 1 });
                      },
                    }, '▶')
                  )
                );
              })() : null
            ),
            // 2. Active threads (middle)
            el('div', { className: 'dsvm-drawer-section dsvm-acc-sep' },
              accordionHead('Активные треды', threadRows.length, s.secThreadsOpen, function () {
                store.set({ secThreadsOpen: !store.get().secThreadsOpen });
              }),
              s.secThreadsOpen ? el('div', { className: 'dsvm-acc-body' },
                threadRows.length ? threadRows : el('div', { className: 'dsvm-drawer-empty' }, 'Активных тредов нет')
              ) : null
            ),
            // 3. Dialogue history (bottom, collapsed by default)
            el('div', { className: 'dsvm-drawer-section dsvm-acc-sep' },
              accordionHead('История диалога', capRows.length, s.secHistoryOpen, function () {
                store.set({ secHistoryOpen: !store.get().secHistoryOpen });
              }),
              s.secHistoryOpen ? el('div', { className: 'dsvm-acc-body' },
                capRows.length ? el('div', { className: 'dsvm-hist-list' }, capRows) : el('div', { className: 'dsvm-drawer-empty' }, 'Пока пусто')
              ) : null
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
              el('div', { className: 'dsvm-spacer', 'aria-hidden': 'true' }),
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
            s.switchStatus && !s.errorText ? el('div', { className: 'dsvm-switch-bar', role: 'status', 'aria-live': 'polite' },
              el('span', { className: 'dsvm-switch-dot', 'aria-hidden': 'true' }),
              el('span', { className: 'dsvm-switch-text' }, s.switchStatus)
            ) : null,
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

        // Force LiveCallButton to the exact far-right edge (Send button spot)
        // using inline flex ordering and `display: contents` on intermediate
        // wrappers so neither DSH CSS Module specificity nor slot wrappers can
        // keep it left of the model selector.
        React.useEffect(function () {
          var btn = btnRef.current;
          if (!btn || typeof MutationObserver !== 'function') return;

          function isSendOrStopButton(node) {
            if (!node || node.tagName !== 'BUTTON' || node === btn || node.classList.contains('dsvm-call-btn')) return false;
            if (node.hasAttribute('aria-busy') || node.hasAttribute('data-sending')) return true;
            var al = (node.getAttribute('aria-label') || '').toLowerCase();
            if (/отправ|останов|продолж|send|stop|continue/.test(al)) return true;
            return false;
          }
          function findSendBtn(container) {
            if (!container || !container.children) return null;
            for (var i = 0; i < container.children.length; i++) {
              if (isSendOrStopButton(container.children[i])) return container.children[i];
            }
            return null;
          }

          var chain = [];
          var cur = btn.parentElement;
          while (cur && cur.parentElement && chain.length < 6) {
            if (findSendBtn(cur.parentElement)) break;
            chain.push(cur);
            cur = cur.parentElement;
          }
          var std = cur;
          var trailing = std && std.parentElement;
          if (!trailing || !std || !findSendBtn(trailing)) return;

          // Locate the enclosing InputBar card for ambient directional glow.
          var card = trailing.parentElement && trailing.parentElement.parentElement;
          if (card) { cardRef = card; }

          var sync = function () {
            // Unwrap slot wrappers + standardControls (unless hidden by DSH) so btn
            // participates directly in `.trailing` flex ordering.
            var stdHidden = !!std.hidden;
            if (!stdHidden) std.style.setProperty('display', 'contents', 'important');
            else std.style.removeProperty('display');

            for (var ci = 0; ci < chain.length; ci++) {
              chain[ci].style.setProperty('display', 'contents', 'important');
            }

            // Order model picker left (1), activity/Send/Stop middle (5), voice btn far right (99).
            var modelAnchor = chain.length ? chain[chain.length - 1] : btn;
            for (var si = 0; si < std.children.length; si++) {
              var sk = std.children[si];
              if (sk === modelAnchor) continue;
              sk.style.setProperty('order', '1', 'important');
            }

            var hasEnabledAction = false;
            var hasDisabledSend = false;
            var sendNodes = [];
            for (var ti = 0; ti < trailing.children.length; ti++) {
              var tk = trailing.children[ti];
              if (tk === std) continue;
              tk.style.setProperty('order', '5', 'important');
              if (isSendOrStopButton(tk)) {
                sendNodes.push(tk);
                var isSending = tk.hasAttribute('data-sending');
                if (!tk.disabled || isSending) hasEnabledAction = true;
                else hasDisabledSend = true;
              }
            }

            var emptyDraft = hasDisabledSend && !hasEnabledAction;
            var st = store.get();
            btn.style.setProperty('order', '99', 'important');
            btn.style.setProperty('margin-left', '0', 'important');

            if (emptyDraft) {
              // Empty draft: hide disabled Send arrow, show Live Voice in its exact spot.
              for (var hi = 0; hi < sendNodes.length; hi++) {
                sendNodes[hi].style.setProperty('display', 'none', 'important');
              }
              btn.style.removeProperty('display');
            } else {
              // Typing or generating: restore Send/Stop; hide voice btn unless call is active.
              for (var ri = 0; ri < sendNodes.length; ri++) {
                sendNodes[ri].style.removeProperty('display');
              }
              if (st.liveActive) btn.style.removeProperty('display');
              else btn.style.setProperty('display', 'none', 'important');
            }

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
            std.style.removeProperty('display');
            for (var ci = 0; ci < chain.length; ci++) chain[ci].style.removeProperty('display');
            btn.style.removeProperty('order');
            btn.style.removeProperty('margin-left');
            btn.style.removeProperty('display');
            for (var si = 0; si < std.children.length; si++) std.children[si].style.removeProperty('order');
            for (var ti = 0; ti < trailing.children.length; ti++) {
              trailing.children[ti].style.removeProperty('order');
              if (isSendOrStopButton(trailing.children[ti])) trailing.children[ti].style.removeProperty('display');
            }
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
        '.dsvm-dock-wrap,.dsvm-call-btn,.dsvm-float-pill{font-family:var(--dsw-font-family,inherit);box-sizing:border-box;}',

        /* Composer Live Call Button — Monochrome White (idle) / DeepSeek Blue (active) */
        '.dsvm-call-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;padding:0;border:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:999px;corner-shape:round;background:#ffffff;color:#151821;box-shadow:0 1px 4px rgba(0,0,0,.12);cursor:pointer;transition:background-color .16s ease,color .16s ease,box-shadow .2s ease,transform .12s ease;}',
        '.dsvm-call-btn svg{width:16px;height:16px;flex:none;display:block;}',
        '.dsvm-call-btn:hover{background:#f1f5ff;box-shadow:0 2px 10px rgba(77,107,254,.22);transform:translateY(-0.5px);}',
        '.dsvm-call-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px;}',
        '.dsvm-call-active{border-color:transparent;background:var(--dsw-alias-button-info-fill,#4d6bfe);color:#ffffff;box-shadow:0 0 16px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 45%,transparent);}',
        '.dsvm-call-active:hover{background:var(--dsw-alias-button-info-hover,#5d78ff);color:#ffffff;}',
        '.dsvm-call-connecting{border-color:transparent;background:color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 20%,transparent);color:var(--dsw-alias-state-business-primary,#4d6bfe);box-shadow:none;}',
        '.dsvm-call-connecting:hover{background:color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 28%,transparent);}',
        '.dsvm-call-listening{background:var(--dsw-alias-button-info-fill,#4d6bfe);color:#ffffff;box-shadow:0 0 0 0 color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 45%,transparent);animation:dsvmCallRipple 1.9s ease-out infinite;}',
        '.dsvm-call-thinking{background:var(--dsw-alias-button-info-fill,#4d6bfe);color:#ffffff;opacity:.92;}',
        '.dsvm-call-muted{border-color:var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-specific-selector,rgba(128,128,128,.22));color:var(--dsw-alias-label-secondary,#81858c);box-shadow:none;}',
        '.dsvm-call-muted:hover{background:var(--dsw-alias-interactive-bg-hover-solid,rgba(128,128,128,.3));}',
        '@keyframes dsvmCallRipple{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 45%,transparent)}70%{box-shadow:0 0 0 8px transparent}100%{box-shadow:0 0 0 0 transparent}}',

        /* Directional monochrome white (left: user) / DeepSeek blue (right: AI) halo on composer card */
        '[data-dsvm-card-live]{transition:box-shadow .35s ease;--dsvm-glow:0.45;}',
        'body[data-ds-dark-theme] [data-dsvm-card-live="listening"]{box-shadow:0 0 0 1px rgba(255,255,255,calc(0.18 + var(--dsvm-glow)*0.24)),-14px 4px 36px rgba(255,255,255,calc(0.08 + var(--dsvm-glow)*0.16)),0 6px 28px rgba(77,107,254,0.08)!important;}',
        'body:not([data-ds-dark-theme]) [data-dsvm-card-live="listening"]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 28%,transparent),-10px 4px 26px rgba(100,116,139,calc(0.12 + var(--dsvm-glow)*0.14))!important;}',
        '[data-dsvm-card-live="speaking"]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(30% + var(--dsvm-glow)*32%),transparent),14px 6px 38px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(18% + var(--dsvm-glow)*24%),transparent)!important;}',
        '[data-dsvm-card-live="thinking"],[data-dsvm-card-live="connecting"]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 26%,transparent),0 6px 30px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 14%,transparent)!important;}',

        /* Docked Live Voice Panel — Monochrome White + DeepSeek Blue glass card */
        '.dsvm-dock-wrap{box-sizing:border-box;flex:none;position:relative;z-index:2;width:calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,912px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px));margin:0 auto 4px;padding:0 var(--dsh-composer-dock-inset,8px);--dsvm-glow:0.42;--dsvm-energy:0.2;--dsvm-scale:1;animation:dsvmDockIn .2s cubic-bezier(.2,.8,.2,1);}',
        '@keyframes dsvmDockIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}',
        '.dsvm-dock-panel{position:relative;isolation:isolate;overflow:hidden;width:100%;box-sizing:border-box;border-radius:var(--dsw-radius-lg,18px);padding:10px 14px 12px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary,#e8eaed);box-shadow:0 8px 28px rgba(0,0,0,.16);}',
        '.dsvm-dock-panel::before{content:"";position:absolute;inset:0;z-index:-2;border-radius:inherit;background:var(--dsw-specific-menu,rgba(22,24,30,.92));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px));pointer-events:none;}',
        '.dsvm-dock-panel::after{content:"";position:absolute;inset:0;z-index:1;border:0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));border-radius:inherit;pointer-events:none;}',

        /* Directional background light beam:
           User speaking (listening) => WHITE beam shifted LEFT, scaling with mic volume
           AI speaking (speaking)    => DeepSeek BLUE beam shifted RIGHT, scaling with TTS volume */
        '.dsvm-aurora,.dsvm-aurora-2{position:absolute;inset:-24% -16% -46%;z-index:-1;pointer-events:none;border-radius:inherit;filter:blur(36px);will-change:transform,opacity;transition:background .55s ease,opacity .22s ease;}',
        '.dsvm-aurora{opacity:calc(var(--dsvm-glow,0.42)*0.92);transform:scale(var(--dsvm-scale,1));}',
        '.dsvm-aurora-2{opacity:calc(var(--dsvm-glow,0.42)*0.55);transform:scale(var(--dsvm-scale,1));}',

        /* Dark theme: crisp white glow LEFT for user, DeepSeek blue glow RIGHT for AI */
        'body[data-ds-dark-theme] [data-dsvm-phase="listening"] .dsvm-aurora{background:radial-gradient(54% 78% at 18% 92%,rgba(255,255,255,.52),rgba(226,232,240,.22) 45%,transparent 76%);animation:dsvmBeamLeft 5s ease-in-out infinite alternate;}',
        'body[data-ds-dark-theme] [data-dsvm-phase="listening"] .dsvm-aurora-2{background:radial-gradient(46% 62% at 30% 95%,rgba(255,255,255,.26),rgba(77,107,254,.10) 55%,transparent 78%);animation:dsvmBeamLeft 6.5s ease-in-out infinite alternate-reverse;}',
        /* Light theme: soft cool mist/slate beam LEFT for user so it stays visible on white */
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="listening"] .dsvm-aurora{background:radial-gradient(54% 78% at 18% 92%,rgba(148,163,184,.40),rgba(203,213,225,.24) 48%,transparent 78%);animation:dsvmBeamLeft 5s ease-in-out infinite alternate;}',
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="listening"] .dsvm-aurora-2{background:radial-gradient(42% 60% at 28% 95%,rgba(77,107,254,.16),transparent 76%);animation:dsvmBeamLeft 6.5s ease-in-out infinite alternate-reverse;}',

        /* AI speaking: signature DeepSeek blue shifted RIGHT on both themes */
        '[data-dsvm-phase="speaking"] .dsvm-aurora{background:radial-gradient(56% 80% at 82% 92%,color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 72%,transparent),color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 28%,transparent) 48%,transparent 78%);animation:dsvmBeamRight 4.6s ease-in-out infinite alternate;}',
        '[data-dsvm-phase="speaking"] .dsvm-aurora-2{background:radial-gradient(44% 66% at 68% 95%,rgba(147,197,253,.38),color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 18%,transparent) 52%,transparent 78%);animation:dsvmBeamRight 6.2s ease-in-out infinite alternate-reverse;}',

        /* Thinking / Connecting: calm centered white ↔ DeepSeek blue shimmer */
        '[data-dsvm-phase="thinking"] .dsvm-aurora,[data-dsvm-phase="connecting"] .dsvm-aurora{background:radial-gradient(58% 76% at 50% 94%,color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 46%,transparent),transparent 76%);animation:dsvmBeamCenter 5.8s ease-in-out infinite alternate;}',
        'body[data-ds-dark-theme] [data-dsvm-phase="thinking"] .dsvm-aurora-2,body[data-ds-dark-theme] [data-dsvm-phase="connecting"] .dsvm-aurora-2{background:radial-gradient(44% 64% at 44% 94%,rgba(255,255,255,.22),transparent 74%);animation:dsvmBeamCenter 7.2s ease-in-out infinite alternate-reverse;}',
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="thinking"] .dsvm-aurora-2,body:not([data-ds-dark-theme]) [data-dsvm-phase="connecting"] .dsvm-aurora-2{background:radial-gradient(44% 64% at 44% 94%,rgba(148,163,184,.24),transparent 74%);animation:dsvmBeamCenter 7.2s ease-in-out infinite alternate-reverse;}',

        '[data-dsvm-phase="muted"] .dsvm-aurora,[data-dsvm-phase="muted"] .dsvm-aurora-2{background:radial-gradient(50% 60% at 50% 95%,rgba(148,163,184,.16),transparent 75%);opacity:.3;}',
        '[data-dsvm-phase="error"] .dsvm-aurora{background:radial-gradient(55% 70% at 50% 95%,rgba(239,68,68,.28),transparent 75%);}',
        '[data-dsvm-phase="error"] .dsvm-aurora-2{opacity:0;}',

        '@keyframes dsvmBeamLeft{0%{translate:-5% 4%}100%{translate:6% -2%}}',
        '@keyframes dsvmBeamRight{0%{translate:5% 4%}100%{translate:-6% -2%}}',
        '@keyframes dsvmBeamCenter{0%{translate:-10% 3%}100%{translate:10% -1%}}',

        /* Top strip: 3-dot indicator + label + timer | clean spacer | controls + End pill */
        '.dsvm-dock-head{display:flex;align-items:center;gap:12px;min-height:30px;}',
        '.dsvm-status-group{display:flex;align-items:center;gap:8px;flex:none;min-width:0;}',
        '.dsvm-spacer{flex:1;min-width:12px;}',
        '.dsvm-dots{display:inline-flex;align-items:center;gap:3px;flex:none;}',
        '.dsvm-dot-p{width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-state-business-primary,#4d6bfe);opacity:.85;}',
        '.dsvm-dots-listening .dsvm-dot-p{background:var(--dsw-alias-label-primary,#fff);animation:dsvmDotBounce 1.1s ease-in-out infinite;}',
        '.dsvm-dots-speaking .dsvm-dot-p{background:var(--dsw-alias-state-business-primary,#4d6bfe);animation:dsvmDotBounce .85s ease-in-out infinite;}',
        '.dsvm-dots-thinking .dsvm-dot-p,.dsvm-dots-connecting .dsvm-dot-p{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 70%,var(--dsw-alias-label-primary,#fff));animation:dsvmDotBounce 1s ease-in-out infinite;}',
        '.dsvm-dots-muted .dsvm-dot-p{background:var(--dsw-alias-label-caption,#81858c);animation:none;}',
        '.dsvm-dots-error .dsvm-dot-p{background:var(--dsw-alias-state-error-primary,#ef4444);animation:none;}',
        '.dsvm-dots .dsvm-dot-p:nth-child(2){animation-delay:.16s;}',
        '.dsvm-dots .dsvm-dot-p:nth-child(3){animation-delay:.32s;}',
        '@keyframes dsvmDotBounce{0%,100%{transform:translateY(0);opacity:.55}50%{transform:translateY(-2px);opacity:1}}',
        '.dsvm-orb{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary,#6b7280);transition:background-color .16s ease;}',
        '.dsvm-orb-connecting,.dsvm-orb-speaking,.dsvm-orb-thinking{background:var(--dsw-alias-state-business-primary,#4d6bfe);animation:dsvmOrbPulse 1s ease-in-out infinite;}',
        '.dsvm-orb-listening{background:var(--dsw-alias-label-primary,#fff);animation:dsvmOrbPulse 1.3s ease-in-out infinite;}',
        '.dsvm-orb-muted{background:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-orb-error{background:var(--dsw-alias-state-error-primary,#ef4444);}',
        '@keyframes dsvmOrbPulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.28);opacity:.65}}',
        '.dsvm-status-label{font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;}',
        '.dsvm-timer{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);font-variant-numeric:tabular-nums;white-space:nowrap;}',

        /* Inline controls + clean monochrome End pill */
        '.dsvm-actions{display:flex;align-items:center;gap:6px;flex:none;}',
        '.dsvm-vsep{width:1px;height:16px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.22));margin:0 2px;}',
        '.dsvm-end-pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 11px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary,inherit);font-size:12.5px;font-weight:600;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease;}',
        '.dsvm-end-pill:hover{background:var(--dsw-alias-button-info-fill,#4d6bfe);border-color:transparent;color:#fff;}',
        '.dsvm-end-pill svg{width:12px;height:12px;flex:none;}',
        '.dsvm-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,#9aa0a6);cursor:pointer;transition:background-color .12s ease,color .12s ease;}',
        '.dsvm-icon-btn:hover{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.24));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-icon-btn-sm{width:22px;height:22px;background:transparent;}',
        '.dsvm-icon-btn-active{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.22));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-icon-btn-muted{color:var(--dsw-alias-label-caption,#81858c);opacity:.72;}',
        '.dsvm-btn-interrupt{color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-btn-interrupt:hover{background:color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 18%,transparent);color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-btn-end:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.15));color:var(--dsw-alias-state-error-primary,#ef4444);}',

        /* Live transcript & Antigravity word-by-word highlighting (monochrome + DeepSeek blue) */
        '.dsvm-caption{font-size:14.5px;line-height:22px;padding:4px 2px 6px;max-height:120px;overflow-y:auto;word-break:break-word;font-weight:450;}',
        '.dsvm-caption-live{color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-caption-muted{color:var(--dsw-alias-label-tertiary,#9aa0a6);font-size:13.5px;font-weight:400;}',
        '.dsvm-last-dim{color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-caption-think{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;color:var(--dsw-alias-label-secondary,#9aa0a6);font-size:13.5px;}',
        '.dsvm-committed{color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-shimmer{color:var(--dsw-alias-label-tertiary,#9aa0a6);animation:dsvmShimmer 1.4s ease-in-out infinite;}',
        '@keyframes dsvmShimmer{0%,100%{opacity:.55}50%{opacity:1}}',
        '.dsvm-caret{display:inline-block;width:2px;height:14px;margin-left:3px;vertical-align:-2px;border-radius:1px;background:var(--dsw-alias-label-primary,#fff);animation:dsvmBlink .95s steps(1) infinite;}',
        '@keyframes dsvmBlink{0%,50%{opacity:1}51%,100%{opacity:0}}',
        '.dsvm-word{transition:color .09s ease;}',
        '.dsvm-word-done{color:var(--dsw-alias-label-primary,inherit);font-weight:500;}',
        '.dsvm-word-now{color:var(--dsw-alias-state-business-primary,#4d6bfe);font-weight:600;}',
        '.dsvm-word-next{color:var(--dsw-alias-label-caption,#81858c);font-weight:400;}',

        /* Error inline bar */
        '.dsvm-error-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.12));color:var(--dsw-alias-state-error-primary,#ef4444);font-size:12px;line-height:16px;}',
        '.dsvm-error-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        /* Neutral inline status (model/voice switch). Never use red/danger tokens here. */
        '.dsvm-switch-bar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#9aa0a6);font-size:12px;line-height:16px;}',
        '.dsvm-switch-dot{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor;animation:dsvmOrbPulse 1s ease-in-out infinite;}',
        '.dsvm-switch-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',

        /* Expandable compact drawer with collapsible accordion sections */
        '.dsvm-drawer{border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));margin-top:2px;padding-top:6px;display:flex;flex-direction:column;gap:4px;max-height:260px;overflow-y:auto;}',
        '.dsvm-drawer-section{display:flex;flex-direction:column;gap:4px;}',
        '.dsvm-acc-sep{border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12));padding-top:4px;}',
        '.dsvm-acc-head{display:flex;align-items:center;gap:6px;width:100%;padding:4px 4px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;cursor:pointer;text-align:left;transition:background-color .12s ease;}',
        '.dsvm-acc-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}',
        '.dsvm-acc-count{font-size:10px;line-height:14px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16));color:var(--dsw-alias-label-tertiary,#9aa0a6);font-variant-numeric:tabular-nums;}',
        '.dsvm-acc-spacer{flex:1;}',
        '.dsvm-acc-toggle{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}',
        '.dsvm-chev{transition:transform .16s ease;}',
        '.dsvm-chev-open{transform:rotate(90deg);}',
        '.dsvm-acc-body{display:flex;flex-direction:column;gap:6px;padding:2px 4px 4px;}',
        '.dsvm-drawer-label{font-size:11px;font-weight:500;text-transform:uppercase;letter-spacing:.03em;color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-drawer-empty{font-size:12px;color:var(--dsw-alias-label-caption,#81858c);padding:2px 0;}',
        '.dsvm-hist-list{display:flex;flex-direction:column;gap:3px;}',
        '.dsvm-hist-row{display:flex;align-items:baseline;gap:6px;font-size:12px;line-height:16px;}',
        '.dsvm-hist-role{flex:none;font-size:10.5px;font-weight:500;min-width:40px;color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-hist-transcript .dsvm-hist-role{color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-hist-tts .dsvm-hist-role{color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-hist-error .dsvm-hist-role,.dsvm-hist-error .dsvm-hist-text{color:var(--dsw-alias-state-error-primary,#ef4444);}',
        '.dsvm-hist-text{flex:1;min-width:0;color:var(--dsw-alias-label-secondary,inherit);word-break:break-word;}',
        '.dsvm-thread-row{display:flex;align-items:center;gap:6px;font-size:12px;padding:2px 0;}',
        '.dsvm-thread-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.dsvm-thread-badge{font-size:10px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16));color:var(--dsw-alias-label-tertiary,#9aa0a6);}',
        '.dsvm-drawer-footer{display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));}',
        '.dsvm-drawer-footer-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
        '.dsvm-model-row{display:flex;align-items:center;gap:10px;font-size:11.5px;}',
        '.dsvm-model-label{color:var(--dsw-alias-label-tertiary,#9aa0a6);flex:none;width:54px;min-width:54px;}',
        '.dsvm-model-select{flex:1;min-width:0;height:24px;padding:0 6px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-specific-selector,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit);font-size:11.5px;outline:none;cursor:pointer;}',
        '.dsvm-model-meta{font-size:10.5px;color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-text-btn{padding:3px 8px;border:0;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit);font-size:11.5px;cursor:pointer;}',
        '.dsvm-text-btn:hover{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.22));}',
        '.dsvm-hotkey-chip{font-size:10.5px;padding:1px 6px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));color:var(--dsw-alias-label-tertiary,#9aa0a6);}',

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

      // Live Call button right in the composer trailing toolbar (replaces Send when empty)
      slots.inject('conversation.input.right', function () {
        return slots.register({
          name: 'conversation.input.right',
          id: 'dsh-voice-call',
          order: 10,
          inject: function (sessionId) { return { sessionId: sessionId || '' }; },
        }, LiveCallButton);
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
        // Poll faster while agent is executing tools so live step/tool progress feels instant.
        var fastPoll = ctx.interval(function () {
          if (store.get().phase === 'thinking') refreshState();
        }, 1200);
        var onGesture = function () { seedPlayCtx(); };
        if (document && typeof document.addEventListener === 'function') {
          document.addEventListener('pointerdown', onGesture, true);
          document.addEventListener('keydown', onGesture, true);
        }
        return function () {
          poll();
          fastPoll();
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

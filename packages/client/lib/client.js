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
        speakerMuted: false,     // TTS speaker output muted in dock (captions keep working)
        bargeInEnabled: true,    // local VAD voice interruption during TTS playback
        speechRate: 1,           // TTS playback speed multiplier (0.5..2.5)
        partial: '',
        lastCommitted: '',
        captions: [],
        threads: [],
        speakingText: '',
        speakProgress: 0,        // 0..1 synchronized with AudioContext playback
        level: 0,                // 0..1 live mic or playback level
        hotkey: '',
        models: { stt: 'gemini-transcribe-live-1', tts: 'gemini-3.8-flash-lite-tts', voice: 'Kore', language: 'ru' },
        ttsVoices: null,          // full Cartesia catalog: [{id,name,language,gender}] (null = not loaded yet)
        ttsVoicesLoading: false,
        ttsVoicesError: '',
        agentProgress: null,     // { sessionId, step, tool, text, busy, updatedAt }
        chatProgress: null,      // { text, startedAt } — fast voice-chat generation
        activeSessionId: '',     // chat sessionId currently bound to live call
        errorText: '',
        switchStatus: '',        // neutral non-error notice while a model/voice switch reconnects
        drawerOpen: false,       // expandable settings/threads/history drawer inside dock
        speedOpen: false,        // floating voice-speed slider popover above dock
        secTtsOpen: true,        // TTS model section (top, expanded by default)
        secSttOpen: true,        // STT voice input section (below TTS)
        sttBackend: null,        // { active: 'gemini'|'whisper', model, fallback }
        sttStatus: null,         // result of voice.stt.status
        sttStatusLoading: false,
        sttCopyHint: '',
        ttsGenderFilter: 'all',  // 'all' | 'female' | 'male'
        lastCallSummary: null,   // latest saved call summary (for state sync only; UI is per-chat)
        callSummariesById: {},   // map of callId -> call summary record (never shared across chats in UI)
        callsBySession: {},      // map of sessionId -> array of saved calls strictly for that chat
        callsVersion: 0,         // bumped when any call summary updates so per-chat panels refresh
        sidebarRightReady: false, // true when native DSH right sidebar API is attached
        callSummaryOpen: false,  // deprecated dock toggle kept for backwards compatibility
        glowStyle: (function () {
          try {
            var saved = globalThis.localStorage && globalThis.localStorage.getItem('dsvm.glowStyle');
            return saved === 'aurora' ? 'aurora' : 'hybrid';
          } catch (_) { return 'hybrid'; }
        })(),                    // 'hybrid' (aurora + PixelWhale halftone dots) | 'aurora' (original)
        providers: { gemini: true, cartesia: true, elevenlabs: false },
        dockCount: 0,            // how many conversation.input.dock instances are mounted
      });

      var lastLocalTransitionAt = 0;
      var liveGen = 0;
      var callTimerDisposer = null;
      var IDLE_WARN_MS = 5 * 60 * 1000;   // 5 min silence -> spoken check-in
      var IDLE_DROP_MS = 2 * 60 * 1000;   // +2 min after check-in -> auto hang-up
      var idleLastActivityAt = 0;
      var idleWarnedAt = 0;
      var idleNotice = '';
      var VOICE_SUMMARY_TAB_ID = 'deepseek-voice-mode/call-summary';
      var VOICE_SUMMARY_TAB_KIND = 'voice-call-summary';
      var VOICE_SUMMARY_CONTENT_PREFIX = 'sidebar://' + VOICE_SUMMARY_TAB_KIND + '/content/';
      var sidebarRightApi = null;
      var autoOpenedCallIds = {};
      function cacheCallSummary(summary) {
        if (!summary || typeof summary !== 'object' || !summary.id) return;
        var cur = store.get();
        var prev = cur.callSummariesById || {};
        var next = Object.assign({}, prev);
        next[summary.id] = summary;
        var patch = {
          callSummariesById: next,
          lastCallSummary: summary,
          callsVersion: (cur.callsVersion || 0) + 1,
        };
        if (summary.sessionId) {
          var sid = String(summary.sessionId);
          var prevBySess = cur.callsBySession || {};
          var list = Array.isArray(prevBySess[sid]) ? prevBySess[sid].slice() : [];
          var idx = -1;
          for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].id === summary.id) { idx = i; break; }
          }
          if (idx >= 0) list[idx] = Object.assign({}, list[idx], summary);
          else list.unshift(summary);
          list.sort(function (a, b) { return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0); });
          var nextBySess = Object.assign({}, prevBySess);
          nextBySess[sid] = list;
          patch.callsBySession = nextBySess;
        }
        store.set(patch);
      }
      function loadCallsForSession(sessionId) {
        var sid = sessionId ? String(sessionId) : '';
        if (!sid) return Promise.resolve([]);
        return rpc('voice.calls.list', { sessionId: sid }).then(function (res) {
          if (!res || !res.ok || !Array.isArray(res.calls)) return [];
          var cur = store.get();
          var nextBySess = Object.assign({}, cur.callsBySession || {});
          nextBySess[sid] = res.calls;
          store.set({ callsBySession: nextBySess });
          return res.calls;
        }, function () {
          return [];
        });
      }
      function parseCallMarkerArgs(raw) {
        if (!raw || typeof raw !== 'string') return {};
        try {
          var obj = JSON.parse(raw);
          return (obj && typeof obj === 'object') ? obj : {};
        } catch (e) {
          return {};
        }
      }
      function parseCallIdFromAddress(address) {
        if (typeof address !== 'string') return '';
        if (address.indexOf(VOICE_SUMMARY_CONTENT_PREFIX) !== 0) return '';
        var tail = address.slice(VOICE_SUMMARY_CONTENT_PREFIX.length);
        try { return decodeURIComponent(tail); } catch (e) { return tail; }
      }
      function formatCallClock(ts) {
        var d = new Date(ts || Date.now());
        var p = function (n) { return (n < 10 ? '0' : '') + n; };
        return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
      }
      function formatCallDateTime(ts) {
        var d = new Date(ts || Date.now());
        var p = function (n) { return (n < 10 ? '0' : '') + n; };
        return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ', ' + p(d.getHours()) + ':' + p(d.getMinutes());
      }
      function formatCallDurationLabel(startedAt, endedAt) {
        var dur = Math.max(0, Math.round(((endedAt || 0) - (startedAt || 0)) / 1000));
        return formatDuration(dur);
      }
      function formatCallReasonLabel(reason) {
        if (reason === 'goodbye') return 'по прощанию';
        if (reason === 'stop') return 'вручную';
        return reason ? String(reason) : 'завершён';
      }
      function openVoiceSummaryInSidebar(sessionId, callId) {
        if (!sidebarRightApi) return false;
        var sid = sessionId || store.get().activeSessionId || '';
        var cid = callId ? String(callId) : '';
        try {
          if (cid && typeof sidebarRightApi.openContent === 'function' && (!sid || sid === store.get().activeSessionId)) {
            sidebarRightApi.openContent(VOICE_SUMMARY_TAB_KIND, { callId: cid, sessionId: sid }, { key: cid });
            return true;
          }
          if (typeof sidebarRightApi.openTabIn === 'function' && sid) {
            sidebarRightApi.openTabIn(sid, VOICE_SUMMARY_TAB_KIND, {
              params: cid ? { callId: cid, sessionId: sid } : { mode: 'list', sessionId: sid },
            });
            return true;
          }
          if (typeof sidebarRightApi.openTab === 'function') {
            sidebarRightApi.openTab(VOICE_SUMMARY_TAB_KIND, {
              params: cid ? { callId: cid, sessionId: sid } : { mode: 'list', sessionId: sid },
            });
            return true;
          }
        } catch (err) {
          console.warn('[dsvm] failed to open sidebar summary tab:', err && err.message || err);
        }
        return false;
      }
      var glowTargetRef = null;  // LiveVoiceDock wrapper for audio-reactive aurora glow
      var ambientRef = null;     // Root-level shell.overlay ambient backdrop (outside composer stacking context)
      var dotsCanvasRef = null;  // Optional PixelWhale-style halftone dot-matrix overlay canvas
      var cardRef = null;        // DSH composer card for ambient lit border
      var animRaf = 0;
      var lastDotDraw = 0;
      var speakSync = { active: false, ctxStart: 0, duration: 0, text: '' };
      var wavePhase = 0;
      function setGlowStyle(next) {
        var mode = next === 'aurora' ? 'aurora' : 'hybrid';
        try {
          if (globalThis.localStorage) globalThis.localStorage.setItem('dsvm.glowStyle', mode);
        } catch (_) {}
        var notice = mode === 'hybrid'
          ? 'Стиль свечения: гибрид (точки)'
          : 'Стиль свечения: исходный';
        store.set({ glowStyle: mode, switchStatus: notice });
        ctx.timeout(function () {
          if (store.get().switchStatus === notice) store.set({ switchStatus: '' });
        }, 1600);
        return mode;
      }
      function toggleGlowStyle() {
        return setGlowStyle(store.get().glowStyle === 'aurora' ? 'hybrid' : 'aurora');
      }
      try {
        globalThis.__dsvmSetGlowStyle = setGlowStyle;
        globalThis.__dsvmToggleGlowStyle = toggleGlowStyle;
      } catch (_) {}
      function getGlowAnchor(w, h) {
        var r1 = null;
        var r2 = null;
        try { if (glowTargetRef && glowTargetRef.getBoundingClientRect) r1 = glowTargetRef.getBoundingClientRect(); } catch (_) {}
        try { if (cardRef && cardRef.getBoundingClientRect) r2 = cardRef.getBoundingClientRect(); } catch (_) {}
        if (r1 && (r1.width < 20 || r1.height < 10)) r1 = null;
        if (r2 && (r2.width < 20 || r2.height < 10)) r2 = null;
        if (r1 && r2) {
          var left = Math.min(r1.left, r2.left);
          var right = Math.max(r1.right, r2.right);
          var top = Math.min(r1.top, r2.top);
          var bottom = Math.max(r1.bottom, r2.bottom);
          return { left: left, top: top, width: right - left, height: bottom - top };
        }
        var solo = r2 || r1;
        if (solo) {
          return { left: solo.left, top: solo.top, width: solo.width, height: solo.height };
        }
        return { left: w * 0.2, top: h * 0.58, width: w * 0.6, height: h * 0.34 };
      }
      var lastAlignKey = '';
      var lastAlignNode = null;
      var lastClipKey = '';
      var lastClipNode = null;
      function roundedRectPath(x, y, w, h, r) {
        var rr = Math.max(0, Math.min(r || 0, w / 2, h / 2));
        var x0 = Math.round(x * 10) / 10;
        var y0 = Math.round(y * 10) / 10;
        var x1 = Math.round((x + w) * 10) / 10;
        var y1 = Math.round((y + h) * 10) / 10;
        var rv = Math.round(rr * 10) / 10;
        return 'M' + (x0 + rv) + ',' + y0 +
          ' H' + (x1 - rv) +
          ' Q' + x1 + ',' + y0 + ' ' + x1 + ',' + (y0 + rv) +
          ' V' + (y1 - rv) +
          ' Q' + x1 + ',' + y1 + ' ' + (x1 - rv) + ',' + y1 +
          ' H' + (x0 + rv) +
          ' Q' + x0 + ',' + y1 + ' ' + x0 + ',' + (y1 - rv) +
          ' V' + (y0 + rv) +
          ' Q' + x0 + ',' + y0 + ' ' + (x0 + rv) + ',' + y0 + ' Z';
      }
      function readCornerRadius(elNode, fallback) {
        try {
          if (typeof getComputedStyle === 'function' && elNode) {
            var v = parseFloat(getComputedStyle(elNode).borderTopLeftRadius);
            if (isFinite(v) && v >= 0) return v;
          }
        } catch (_) {}
        return fallback;
      }
      function syncAmbientCutout(vw, vh) {
        if (!ambientRef || !ambientRef.style) return;
        try {
          var holes = [];
          var dockEl = null;
          if (glowTargetRef) {
            dockEl = (glowTargetRef.querySelector && glowTargetRef.querySelector('.dsvm-dock-panel')) || glowTargetRef;
          }
          if (dockEl && dockEl.getBoundingClientRect) {
            var dr = dockEl.getBoundingClientRect();
            if (dr.width > 20 && dr.height > 10) {
              holes.push(roundedRectPath(dr.left, dr.top, dr.width, dr.height, readCornerRadius(dockEl, 18)));
            }
          }
          if (cardRef && cardRef.getBoundingClientRect) {
            var cr = cardRef.getBoundingClientRect();
            if (cr.width > 20 && cr.height > 10) {
              holes.push(roundedRectPath(cr.left, cr.top, cr.width, cr.height, readCornerRadius(cardRef, 18)));
            }
          }
          if (typeof document !== 'undefined' && document.querySelector) {
            var pop = document.querySelector('.dsvm-speed-pop');
            if (pop && pop.getBoundingClientRect) {
              var pr = pop.getBoundingClientRect();
              if (pr.width > 20 && pr.height > 10) {
                holes.push(roundedRectPath(pr.left, pr.top, pr.width, pr.height, readCornerRadius(pop, 16)));
              }
            }
          }
          var clipVal = holes.length
            ? ('path(evenodd, "M0,0 H' + vw + ' V' + vh + ' H0 Z ' + holes.join(' ') + '")')
            : 'none';
          if (ambientRef === lastClipNode && clipVal === lastClipKey) return;
          lastClipNode = ambientRef;
          lastClipKey = clipVal;
          ambientRef.style.clipPath = clipVal;
          ambientRef.style.webkitClipPath = clipVal;
        } catch (_) {}
      }
      function syncDockAlignment() {
        if (!glowTargetRef || !cardRef || !glowTargetRef.parentElement) return;
        try {
          var cr = cardRef.getBoundingClientRect();
          var pr = glowTargetRef.parentElement.getBoundingClientRect();
          if (cr.width < 80 || pr.width < 80) return;
          var ml = Math.round(cr.left - pr.left);
          var w = Math.round(cr.width);
          var key = ml + ':' + w;
          if (glowTargetRef === lastAlignNode && key === lastAlignKey) return;
          lastAlignNode = glowTargetRef;
          lastAlignKey = key;
          glowTargetRef.style.marginLeft = ml + 'px';
          glowTargetRef.style.marginRight = '0';
          glowTargetRef.style.width = w + 'px';
          glowTargetRef.style.maxWidth = 'none';
          glowTargetRef.style.padding = '0';
        } catch (_) {}
      }
      function drawHalftoneDots(canvas, phaseKey, energy, phaseTime, anchor) {
        if (!canvas || typeof canvas.getContext !== 'function') return;
        var w = canvas.clientWidth || 0;
        var h = canvas.clientHeight || 0;
        if (w < 8 || h < 8) return;
        var dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
        var bw = Math.round(w * dpr);
        var bh = Math.round(h * dpr);
        if (canvas.width !== bw || canvas.height !== bh) {
          canvas.width = bw;
          canvas.height = bh;
        }
        var c = canvas.getContext('2d');
        if (!c) return;
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.clearRect(0, 0, w, h);
        var isDark = !(typeof document !== 'undefined' && document.body && !document.body.hasAttribute('data-ds-dark-theme'));
        var box = anchor || getGlowAnchor(w, h);
        var rx = Math.max(260, box.width * 0.78);
        var ry = Math.max(180, box.height * 0.96);
        var cx = box.left + box.width * 0.5;
        var cy = box.top + box.height * 0.52;
        var rgb = '77,107,254';
        var alphaScale = isDark ? 0.36 : 0.26;
        if (phaseKey === 'listening') {
          cx = box.left + box.width * 0.20;
          cy = box.top + box.height * 0.52;
          rgb = isDark ? '255,255,255' : '100,116,139';
          alphaScale = isDark ? 0.34 : 0.24;
        } else if (phaseKey === 'speaking') {
          cx = box.left + box.width * 0.80;
          cy = box.top + box.height * 0.52;
          rgb = '77,107,254';
          alphaScale = isDark ? 0.38 : 0.28;
        } else if (phaseKey === 'muted') {
          rgb = '148,163,184';
          alphaScale = 0.14;
        } else if (phaseKey === 'error') {
          rgb = '239,68,68';
          alphaScale = 0.26;
        }
        var cell = w >= 600 ? 10 : 8;
        var drift = Math.sin(phaseTime * 0.7) * Math.min(28, box.width * 0.04);
        var fx = cx + drift;
        var reduced = false;
        try {
          reduced = !!(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch (_) {}
        var waveT = reduced ? 0 : phaseTime * 0.85;
        var energyBoost = 0.38 + Math.min(1, Math.max(0, energy)) * 0.92;
        var minY = Math.max(0, Math.floor((cy - ry * 1.12) / cell) * cell);
        var maxY = Math.min(h, Math.ceil((cy + ry * 1.12) / cell) * cell);
        var minX = Math.max(0, Math.floor((fx - rx * 1.12) / cell) * cell);
        var maxX = Math.min(w, Math.ceil((fx + rx * 1.12) / cell) * cell);
        c.fillStyle = 'rgb(' + rgb + ')';
        for (var y = minY + cell * 0.5; y < maxY; y += cell) {
          var dy = (y - cy) / ry;
          var dy2 = dy * dy;
          if (dy2 > 1.16) continue;
          for (var x = minX + cell * 0.5; x < maxX; x += cell) {
            var dx = (x - fx) / rx;
            var dist = Math.sqrt(dx * dx + dy2);
            if (dist > 1.08) continue;
            var wave = reduced ? 0.78 : (0.52 + 0.48 * Math.sin(dist * 7.2 - waveT));
            var falloff = Math.max(0, 1 - dist * 0.92);
            var raw = falloff * falloff * wave * energyBoost * 1.35;
            if (raw < 0.05) continue;
            var radius = Math.min(cell * 0.36, 0.55 + raw * (cell * 0.24));
            c.globalAlpha = Math.min(0.38, raw * alphaScale);
            c.beginPath();
            c.arc(x, y, radius, 0, Math.PI * 2);
            c.fill();
          }
        }
        c.globalAlpha = 1;
      }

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
      function loadSttStatus(refresh) {
        if (store.get().sttStatusLoading) return Promise.resolve(null);
        store.set({ sttStatusLoading: true });
        return rpc('voice.stt.status', { refresh: !!refresh }).then(function (res) {
          if (res && res.ok) {
            store.set({ sttStatus: res, sttStatusLoading: false });
            return res;
          }
          store.set({ sttStatusLoading: false });
          return null;
        }, function () {
          store.set({ sttStatusLoading: false });
          return null;
        });
      }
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
      var STT_RESET_RE = /the operation was aborted|\b1008\b/i;
      var STT_RECONNECT_NOTICE = 'Переподключаю распознавание речи (Gemini Live)…';
      function isTransientSttResetMessage(code, rawMessage) {
        return STT_RESET_RE.test(String(code || '') + ' ' + String(rawMessage || ''));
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
        if (STT_RESET_RE.test(lower)) {
          return STT_RECONNECT_NOTICE;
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
      function ensureSttListening() {
        var st = store.get();
        if (!st.liveActive || st.userMuted) return;
        if (!mic.stream) {
          startMic().then(function (ok) {
            if (ok && store.get().liveActive && !store.get().userMuted) {
              rpc('voice.listen.start', {
                mode: 'live',
                commit: 'vad',
                ifNeeded: true,
                sessionId: store.get().activeSessionId || '',
              });
            }
          });
          return;
        }
        rpc('voice.listen.start', {
          mode: 'live',
          commit: 'vad',
          ifNeeded: true,
          sessionId: st.activeSessionId || '',
        });
      }
      function resumeListeningAfterSpeech(ensureStt) {
        var st = store.get();
        var restoreAfterPreview = mic.previewMute === true;
        speakSync.active = false;
        speakSync.duration = 0;
        mic.suppress = false;
        mic.previewMute = false;
        mic.ttsStartedAt = 0;
        mic.vadVoiceMs = 0;
        mic.vadPreRoll.length = 0;
        if (st.liveActive && (!st.userMuted || restoreAfterPreview)) {
          if (!idleWarnedAt) markActivity();
          var patch = { phase: 'listening', speakingText: '', speakProgress: 0 };
          if (restoreAfterPreview) patch.userMuted = false;
          markLocal(patch);
          if (ensureStt || restoreAfterPreview || !mic.stream) ensureSttListening();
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
              var clearRec = {};
              if (store.get().switchStatus === STT_RECONNECT_NOTICE) clearRec.switchStatus = '';
              if (store.get().errorText === STT_RECONNECT_NOTICE) clearRec.errorText = '';
              if (!st.userMuted && st.phase !== 'speaking') {
                markLocal(Object.assign({ phase: 'listening', partial: st.partial || '' }, clearRec));
              } else if (Object.keys(clearRec).length) {
                store.set(clearRec);
              }
            } else if (msg.state === 'idle') {
              if (play.activeCount <= 0 && st.phase !== 'thinking' && !st.liveActive) {
                store.set({ phase: 'ready', speakingText: '', speakProgress: 0 });
              }
            }
            break;
          case 'stt.partial': {
            markActivity();
            var partialStr = typeof msg.text === 'string' ? msg.text : '';
            if (mic.bargePaused) {
              // Confirm barge-in only when STT returns real speech words (not cough/noise markers).
              if (partialStr.trim() && !isNonSpeechText(partialStr)) {
                clearBargePauseTimer();
                interruptSpeech();
              }
            } else if (store.get().phase === 'speaking' && partialStr.trim() && !isNonSpeechText(partialStr)) {
              bargeIn();
            }
            store.set({
              partial: partialStr,
              errorText: '',
              switchStatus: store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : store.get().switchStatus,
            });
            break;
          }
          case 'stt.committed': {
            markActivity();
            var commitStr = typeof msg.text === 'string' ? msg.text : '';
            if (mic.bargePaused && isNonSpeechText(commitStr)) {
              resumePlaybackAfterBargeNoise();
              store.set({ partial: '' });
              break;
            }
            if (mic.bargePaused) {
              clearBargePauseTimer();
              bargeIn();
            }
            if (isNonSpeechText(commitStr)) {
              store.set({ partial: '' });
              break;
            }
            markLocal({
              lastCommitted: commitStr,
              partial: '',
              errorText: '',
              switchStatus: store.get().switchStatus === STT_RECONNECT_NOTICE ? '' : store.get().switchStatus,
              chatProgress: null,
              phase: store.get().liveActive ? 'thinking' : 'ready',
            });
            break;
          }
          case 'stt.backend':
            store.set({
              sttBackend: {
                active: msg.backend === 'whisper' ? 'whisper' : 'gemini',
                model: typeof msg.model === 'string' ? msg.model : '',
                fallback: msg.fallback === true,
              },
            });
            break;
          case 'stt.fallback':
            store.set({
              sttBackend: {
                active: 'whisper',
                model: typeof msg.model === 'string' ? msg.model : 'faster-whisper:large-v3',
                fallback: true,
              },
              switchStatus: (typeof msg.message === 'string' && msg.message)
                ? msg.message
                : 'Gemini сейчас недоступен, перехожу на локальное распознавание речи.',
              errorText: '',
            });
            break;
          case 'stt.error': {
            if (store.get().userMuted && msg.code === 'stt_net') break; // expected idle close while paused
            var friendlyStt = formatVoiceError(msg.code, msg.message);
            if (msg.code === 'stt_net' && isTransientSttResetMessage(msg.code, msg.message)) {
              store.set({ switchStatus: friendlyStt, errorText: '' });
            } else if (msg.code === 'stt_net') {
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
          case 'call.summary':
            if (msg.summary && typeof msg.summary === 'object' && msg.summary.id) {
              cacheCallSummary(msg.summary);
              var sumSid = msg.summary.sessionId ? String(msg.summary.sessionId) : '';
              var curActiveSid = store.get().activeSessionId || '';
              if (sumSid && curActiveSid && sumSid === curActiveSid && !autoOpenedCallIds[msg.summary.id]) {
                autoOpenedCallIds[msg.summary.id] = true;
                openVoiceSummaryInSidebar(sumSid, msg.summary.id);
              }
            }
            break;
          case 'tts.start':
            mic.suppress = true;
            mic.ttsStartedAt = Date.now();
            mic.vadVoiceMs = 0;
            mic.vadPreRoll.length = 0;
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
            sttBackend: (st.sttBackend && typeof st.sttBackend === 'object') ? st.sttBackend : cur.sttBackend,
            providers: (st.providers && typeof st.providers === 'object') ? st.providers : cur.providers,
            agentProgress: (st.agentProgress && typeof st.agentProgress === 'object') ? st.agentProgress : null,
            chatProgress: (st.chatProgress && typeof st.chatProgress === 'object') ? st.chatProgress : null,
          };
          if (st.lastCallSummary && typeof st.lastCallSummary === 'object' && st.lastCallSummary.id) {
            var nextCache = Object.assign({}, cur.callSummariesById || {});
            nextCache[st.lastCallSummary.id] = st.lastCallSummary;
            patch.callSummariesById = nextCache;
            patch.lastCallSummary = st.lastCallSummary;
          } else if (st.lastCallSummary === null && !cur.liveActive && cur.lastCallSummary) {
            patch.lastCallSummary = null;
          }
          if (st.filters && typeof st.filters.gender === 'string') patch.ttsGenderFilter = st.filters.gender;
          var withinLocalGuard = (Date.now() - lastLocalTransitionAt) < 2500;
          if (!withinLocalGuard && typeof st.speakerMuted === 'boolean') {
            patch.speakerMuted = st.speakerMuted;
            applySpeakerGain(st.speakerMuted);
          }
          if (!withinLocalGuard && typeof st.bargeInEnabled === 'boolean') {
            patch.bargeInEnabled = st.bargeInEnabled;
          }
          if (!withinLocalGuard && typeof st.speechRate === 'number' && isFinite(st.speechRate)) {
            var clampedRate = normalizeSpeechRate(st.speechRate);
            patch.speechRate = clampedRate;
            applyPlaybackRate(clampedRate);
          }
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
              if (isTransientSttResetMessage('', st.lastError)) {
                if (st.phase !== 'listening') patch.switchStatus = formatVoiceError('', st.lastError);
              } else {
                patch.errorText = formatVoiceError('', st.lastError);
              }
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
      var BARGE_IN_GRACE_MS = 350;
      var BARGE_IN_HOLD_MS = 260;
      var BARGE_IN_PREROLL_MAX = 7;
      var BARGE_IN_VERIFY_MS = 1400;
      var mic = {
        stream: null, ctxA: null, node: null, analyser: null, freqBuf: null,
        lastLevelTs: 0, suppress: false, previewMute: false,
        bargePaused: false, bargeTimer: null,
        ttsStartedAt: 0, vadVoiceMs: 0, vadLastChunkAt: 0, vadPreRoll: [],
      };
      function isNonSpeechText(text) {
        if (typeof text !== 'string') return true;
        var s = text.trim().toLowerCase();
        if (!s || !/[a-zа-яё0-9]/i.test(s)) return true;
        var compact = s.replace(/[\[\](){}*.,!?…—–-]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!compact) return true;
        return /^(?:cough|coughing|throat ?clear|clear(?:ing)? throat|noise|static|silence|music|applause|laughter|laugh|gasp|sigh|snort|snore|burp|hiccup|grunt|groan|кашель|кашлянул|кашлянула|покашливани[ея]|шум|тишина|музыка|смех|вздох|кхм+|кхе+|кха+|пфф+|фью+|хм+)$/i.test(compact);
      }
      function clearBargePauseTimer() {
        if (mic.bargeTimer) {
          try { clearTimeout(mic.bargeTimer); } catch (e) {}
          mic.bargeTimer = null;
        }
        mic.bargePaused = false;
      }
      function pausePlaybackForBargeIn() {
        var ids = Object.keys(play.utts);
        var pausedAny = false;
        for (var i = 0; i < ids.length; i++) {
          var u = play.utts[ids[i]];
          if (u && u.audio && !u.audio.paused) {
            try { u.audio.pause(); pausedAny = true; } catch (e) {}
          }
        }
        if (!pausedAny) return false;
        clearBargePauseTimer();
        mic.bargePaused = true;
        mic.suppress = false;
        mic.bargeTimer = setTimeout(function () {
          resumePlaybackAfterBargeNoise();
        }, BARGE_IN_VERIFY_MS);
        return true;
      }
      function resumePlaybackAfterBargeNoise() {
        var wasPaused = mic.bargePaused;
        clearBargePauseTimer();
        if (!wasPaused) return;
        var st = store.get();
        if (!st.liveActive || st.userMuted || st.phase !== 'speaking') return;
        mic.suppress = true;
        mic.vadVoiceMs = 0;
        mic.vadPreRoll.length = 0;
        var ids = Object.keys(play.utts);
        for (var i = 0; i < ids.length; i++) {
          var u = play.utts[ids[i]];
          if (u && u.audio && u.audio.paused) {
            try {
              var p = u.audio.play();
              if (p && typeof p.catch === 'function') p.catch(function () {});
            } catch (e) {}
          }
        }
      }
      var WORKLET_SRC =
        'class DsvmTap extends AudioWorkletProcessor {' +
        ' constructor(){super();this.buf=new Float32Array(1024);this.n=0;}' +
        ' process(inputs){var ch=inputs[0]&&inputs[0][0];if(!ch)return true;' +
        ' for(var i=0;i<ch.length;i++){this.buf[this.n++]=ch[i];if(this.n>=1024){this.port.postMessage(this.buf.slice(0,this.n));this.n=0;}}' +
        ' return true;}}' +
        'registerProcessor("dsvm-tap",DsvmTap);';
      function encodePcm16(f32, srcRate) {
        var targetRate = 16000;
        var pcm = f32;
        if (srcRate && srcRate !== targetRate) {
          var ratio = srcRate / targetRate;
          var n = Math.floor(f32.length / ratio);
          pcm = new Float32Array(n);
          for (var j = 0; j < n; j++) pcm[j] = f32[Math.floor(j * ratio)];
        }
        return floatToInt16(pcm).buffer;
      }
      function samplePlayEnergy() {
        if (!play.analyser || !play.freqBuf || store.get().speakerMuted) return 0;
        try {
          play.analyser.getByteFrequencyData(play.freqBuf);
          var eSum = 0;
          var eCount = Math.min(play.freqBuf.length, 14);
          for (var eb = 0; eb < eCount; eb++) eSum += play.freqBuf[eb];
          return eCount > 0 ? Math.min(1, (eSum / eCount) / 115) : 0;
        } catch (_) { return 0; }
      }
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
        return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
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
                var sum = 0;
                var sampled = 0;
                for (var i = 0; i < f32.length; i += 8) { sum += f32[i] * f32[i]; sampled++; }
                var rms = sampled > 0 ? Math.sqrt(sum / sampled) : 0;
                if (now - mic.lastLevelTs > 60) {
                  mic.lastLevelTs = now;
                  store.set({ level: Math.min(1, rms * 4.2) });
                }
                var stNow = store.get();
                if (stNow.userMuted) return;
                if (mic.suppress) {
                  // Local VAD barge-in: keep audio out of STT while TTS speaks,
                  // but watch energy and keep a short pre-roll so speech onset interrupts cleanly.
                  if (!mic.previewMute && stNow.liveActive && stNow.phase === 'speaking') {
                    var pcmBuf = encodePcm16(f32, ctxA.sampleRate);
                    mic.vadPreRoll.push(pcmBuf);
                    if (mic.vadPreRoll.length > BARGE_IN_PREROLL_MAX) mic.vadPreRoll.shift();
                    var chunkMs = ctxA.sampleRate > 0 ? (f32.length / ctxA.sampleRate) * 1000 : 64;
                    if (now - mic.vadLastChunkAt > 500) mic.vadVoiceMs = 0;
                    mic.vadLastChunkAt = now;
                    var graceElapsed = !mic.ttsStartedAt || (now - mic.ttsStartedAt) >= BARGE_IN_GRACE_MS;
                    var playEnergy = samplePlayEnergy();
                    var vadThreshold = stNow.speakerMuted
                      ? 0.032
                      : Math.max(0.055, 0.045 + playEnergy * 0.14);
                    if (graceElapsed && rms >= vadThreshold) {
                      mic.vadVoiceMs += chunkMs;
                      if (mic.vadVoiceMs >= BARGE_IN_HOLD_MS) {
                        var preRoll = mic.vadPreRoll.slice();
                        mic.vadVoiceMs = 0;
                        mic.vadPreRoll.length = 0;
                        // Soft pause-and-verify: pause audio and let STT confirm real speech.
                        // If it was just a cough/sharp noise, playback resumes seamlessly.
                        if (pausePlaybackForBargeIn()) {
                          ensureSttListening();
                        } else {
                          interruptSpeech();
                        }
                        if (net.ws && net.ws.readyState === 1) {
                          for (var pr = 0; pr < preRoll.length; pr++) {
                            try { net.ws.send(preRoll[pr]); } catch (e) {}
                          }
                        }
                      }
                    } else {
                      mic.vadVoiceMs = Math.max(0, mic.vadVoiceMs - chunkMs * 0.6);
                    }
                  } else {
                    mic.vadVoiceMs = 0;
                    mic.vadPreRoll.length = 0;
                  }
                  return; // never echo TTS back into STT
                }
                if (!(net.ws && net.ws.readyState === 1)) return;
                try { net.ws.send(encodePcm16(f32, ctxA.sampleRate)); } catch (e) {}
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
          lastCallSummary: null,
          callSummaryOpen: false,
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
          speedOpen: false,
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
        mic.previewMute = false;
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
      var SPEECH_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
      function normalizeSpeechRate(raw) {
        var n = typeof raw === 'number' ? raw : parseFloat(raw);
        if (!isFinite(n)) return 1;
        return Math.max(0.5, Math.min(2.5, Math.round(n * 100) / 100));
      }
      function formatSpeechRate(rate) {
        var r = normalizeSpeechRate(rate);
        return String(r) + '×';
      }
      function speechRateIndex(rate) {
        var r = normalizeSpeechRate(rate);
        var best = 0;
        var bestDiff = Infinity;
        for (var i = 0; i < SPEECH_RATES.length; i++) {
          var diff = Math.abs(SPEECH_RATES[i] - r);
          if (diff < bestDiff) { bestDiff = diff; best = i; }
        }
        return best;
      }
      function setSpeechRate(rate) {
        var next = normalizeSpeechRate(rate);
        applyPlaybackRate(next);
        markLocal({ speechRate: next });
        rpc('voice.config.set', { patch: { speechRate: next } });
      }
      function toggleSpeakerMute() {
        var next = !store.get().speakerMuted;
        seedPlayCtx();
        applySpeakerGain(next);
        markLocal({ speakerMuted: next });
        rpc('voice.config.set', { patch: { speakerMuted: next } });
      }
      function toggleSpeedPopover() {
        store.set({ speedOpen: !store.get().speedOpen });
      }
      function playVoicePreview() {
        var text = 'Привет! Вот так звучит этот голос.';
        seedPlayCtx();
        markActivity();
        var st = store.get();
        if (st.liveActive && !st.userMuted) {
          // Visually mute the mic and pause upstream STT BEFORE starting TTS
          // so the preview never feeds into the active call or triggers barge-in.
          mic.suppress = true;
          mic.previewMute = true;
          mic.vadVoiceMs = 0;
          mic.vadPreRoll.length = 0;
          markLocal({ userMuted: true, level: 0, partial: '' });
          rpc('voice.listen.pause').catch(function () { return null; }).then(function () {
            if (!mic.previewMute) return null;
            return rpc('voice.tts.say', { text: text, priority: 1 });
          }).then(function (res) {
            if (mic.previewMute && (!res || !res.ok)) {
              resumeListeningAfterSpeech(true);
            }
          }, function () {
            if (mic.previewMute) resumeListeningAfterSpeech(true);
          });
          return;
        }
        rpc('voice.tts.say', { text: text, priority: 1 });
      }
      function interruptSpeech() {
        seedPlayCtx();
        markActivity();
        bargeIn();
        rpc('voice.error.clear');
        resumeListeningAfterSpeech(true);
      }
      function dismissError() {
        store.set({ errorText: '' });
        rpc('voice.error.clear');
      }

      /* ============ playback engine + AnalyserNode + GainNode + word sync ============ */
      var play = { ctxP: null, analyser: null, gain: null, freqBuf: null, utts: {}, activeCount: 0 };
      function applySpeakerGain(muted) {
        var val = muted ? 0 : 1;
        if (play.gain && play.gain.gain) {
          try {
            if (typeof play.gain.gain.setValueAtTime === 'function' && play.ctxP) {
              play.gain.gain.setValueAtTime(val, play.ctxP.currentTime);
            } else {
              play.gain.gain.value = val;
            }
          } catch (e) {
            try { play.gain.gain.value = val; } catch (_) {}
          }
        }
        Object.keys(play.utts).forEach(function (id) {
          var u = play.utts[id];
          if (u && u.audio) {
            try { u.audio.muted = !!muted; u.audio.volume = val; } catch (_) {}
          }
        });
      }
      function applyPlaybackRate(rate) {
        var nextRate = normalizeSpeechRate(rate);
        Object.keys(play.utts).forEach(function (id) {
          var u = play.utts[id];
          if (!u) return;
          if (u.audio) {
            try {
              u.audio.preservesPitch = true;
              u.audio.mozPreservesPitch = true;
              u.audio.webkitPreservesPitch = true;
              u.audio.playbackRate = nextRate;
            } catch (_) {}
          }
          if (!Array.isArray(u.sources)) return;
          u.sources.forEach(function (src) {
            if (!src || !src.playbackRate) return;
            try {
              if (typeof src.playbackRate.setValueAtTime === 'function' && play.ctxP) {
                src.playbackRate.setValueAtTime(nextRate, play.ctxP.currentTime);
              } else {
                src.playbackRate.value = nextRate;
              }
            } catch (e) {
              try { src.playbackRate.value = nextRate; } catch (_) {}
            }
          });
        });
        if (!speakSync.audioEl && speakSync.active && speakSync.rawDuration > 0 && play.ctxP) {
          var prevRate = speakSync.rate || 1;
          var elapsed = Math.max(0, play.ctxP.currentTime - speakSync.ctxStart);
          var prevDur = speakSync.duration || (speakSync.rawDuration / prevRate);
          var progress = prevDur > 0 ? Math.min(1, elapsed / prevDur) : 0;
          var nextDur = speakSync.rawDuration / nextRate;
          speakSync.rate = nextRate;
          speakSync.duration = nextDur;
          speakSync.ctxStart = play.ctxP.currentTime - progress * nextDur;
        }
      }
      function ensurePlayCtx() {
        if (!play.ctxP) {
          var AC = globalThis.AudioContext || globalThis.webkitAudioContext;
          if (!AC) return null;
          try {
            play.ctxP = new AC();
            var analyser = play.ctxP.createAnalyser();
            analyser.fftSize = 64;
            analyser.smoothingTimeConstant = 0.72;
            var gain = typeof play.ctxP.createGain === 'function' ? play.ctxP.createGain() : null;
            if (gain) {
              gain.gain.value = store.get().speakerMuted ? 0 : 1;
              analyser.connect(gain);
              gain.connect(play.ctxP.destination);
              play.gain = gain;
            } else {
              analyser.connect(play.ctxP.destination);
              play.gain = null;
            }
            play.analyser = analyser;
            play.freqBuf = new Uint8Array(analyser.frequencyBinCount);
          } catch (e) { play.ctxP = null; play.analyser = null; play.gain = null; }
        }
        if (play.ctxP && play.ctxP.state === 'suspended') {
          try { var p = play.ctxP.resume(); if (p && typeof p.catch === 'function') p.catch(function () {}); } catch (e) {}
        }
        applySpeakerGain(store.get().speakerMuted);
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
        clearBargePauseTimer();
        wsSend({ type: 'tts.cancel' });
        rpc('voice.tts.cancel');
        Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
        mic.suppress = false;
        mic.ttsStartedAt = 0;
        mic.vadVoiceMs = 0;
        mic.vadPreRoll.length = 0;
        if (mic.previewMute) {
          mic.previewMute = false;
          store.set({ userMuted: false });
        }
      }
      function finishPlayback(id) {
        var u = play.utts[id];
        if (!u) return;
        if (u.audio) {
          if (speakSync.audioEl === u.audio) speakSync.audioEl = null;
          try { u.audio.onended = null; u.audio.onerror = null; } catch (e) {}
          u.audio = null;
        }
        if (u.mediaNode) {
          try { u.mediaNode.disconnect(); } catch (e) {}
          u.mediaNode = null;
        }
        if (u.audioUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          try { URL.revokeObjectURL(u.audioUrl); } catch (e) {}
          u.audioUrl = null;
        }
        if (play.activeCount > 0) play.activeCount--;
        delete play.utts[id];
        if (play.activeCount <= 0) {
          mic.suppress = false;
          resumeListeningAfterSpeech(true);
        }
      }
      function cancelPlayback(id) {
        var u = play.utts[id];
        if (!u) return;
        if (u.audio) {
          try { u.audio.pause(); u.audio.currentTime = 0; } catch (e) {}
        }
        u.sources.forEach(function (s) { try { s.stop(); } catch (e) {} });
        finishPlayback(id);
      }
      function resetPlayback() {
        clearBargePauseTimer();
        Object.keys(play.utts).forEach(function (id) { cancelPlayback(id); });
        play.activeCount = 0;
        mic.suppress = false;
        mic.previewMute = false;
        mic.ttsStartedAt = 0;
        mic.vadVoiceMs = 0;
        mic.vadPreRoll.length = 0;
        speakSync.active = false;
        speakSync.duration = 0;
        speakSync.audioEl = null;
      }
      function playWithWebAudio(id, u) {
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
          var rate = normalizeSpeechRate(store.get().speechRate);
          var totalDur = 0;
          for (var d = 0; d < buffers.length; d++) totalDur += buffers[d].duration;
          var scaledTotal = totalDur / rate;
          var startAt = Math.max(ctxP.currentTime + 0.02, u.nextAt || 0);
          speakSync.active = true;
          speakSync.audioEl = null;
          speakSync.ctxStart = startAt;
          speakSync.rawDuration = totalDur;
          speakSync.rate = rate;
          speakSync.duration = scaledTotal;
          var dest = play.analyser || play.gain || ctxP.destination;
          var at = startAt;
          buffers.forEach(function (buf, i) {
            var src = ctxP.createBufferSource();
            src.buffer = buf;
            if (src.playbackRate) {
              try { src.playbackRate.value = rate; } catch (e) {}
            }
            src.connect(dest);
            src.start(at);
            u.sources.push(src);
            if (i === buffers.length - 1) src.onended = function () {
              finishPlayback(id);
            };
            at += buf.duration / rate;
          });
          u.nextAt = at;
          ensureWaveformLoop();
        });
      }
      function playChunk(id, b64, done) {
        if (!b64 && !done) return;
        var u = play.utts[id];
        if (!u) {
          u = play.utts[id] = { chunks: [], sources: [], nextAt: 0, audio: null, audioUrl: null, mediaNode: null };
          play.activeCount++;
          mic.suppress = true;
        }
        if (b64) u.chunks.push(b64);
        if (!done) return;
        if (!u.chunks.length) {
          finishPlayback(id);
          store.set({ phase: store.get().liveActive ? 'listening' : 'ready', speakingText: '', speakProgress: 0 });
          return;
        }
        // Prefer HTMLAudioElement with preservesPitch so changing voice speed
        // adjusts tempo without shifting pitch (chipmunk effect). Fall back to
        // Web Audio decodeAudioData for multi-chunk streams or unsupported runtimes.
        var canUseHtmlAudio = (
          u.chunks.length === 1 &&
          typeof globalThis.Audio === 'function' &&
          typeof globalThis.Blob === 'function' &&
          typeof globalThis.URL === 'function' &&
          typeof URL.createObjectURL === 'function'
        );
        if (canUseHtmlAudio) {
          try {
            var blob = new Blob([b64ToBytes(u.chunks[0])], { type: 'audio/wav' });
            var url = URL.createObjectURL(blob);
            var audio = new Audio(url);
            audio.preservesPitch = true;
            audio.mozPreservesPitch = true;
            audio.webkitPreservesPitch = true;
            var rateNow = normalizeSpeechRate(store.get().speechRate);
            audio.playbackRate = rateNow;
            var isMuted = !!store.get().speakerMuted;
            audio.muted = isMuted;
            audio.volume = isMuted ? 0 : 1;
            u.audio = audio;
            u.audioUrl = url;
            var ctxP = ensurePlayCtx();
            if (ctxP && typeof ctxP.createMediaElementSource === 'function') {
              try {
                var mediaNode = ctxP.createMediaElementSource(audio);
                mediaNode.connect(play.analyser || play.gain || ctxP.destination);
                u.mediaNode = mediaNode;
              } catch (e) { u.mediaNode = null; }
            }
            speakSync.active = true;
            speakSync.audioEl = audio;
            speakSync.rate = rateNow;
            speakSync.duration = 0;
            audio.onended = function () { finishPlayback(id); };
            audio.onerror = function () { finishPlayback(id); };
            ensureWaveformLoop();
            var started = audio.play();
            if (started && typeof started.catch === 'function') {
              started.catch(function () {
                if (play.utts[id] !== u) return;
                if (u.audio === audio) {
                  try { audio.onended = null; audio.onerror = null; audio.pause(); } catch (_) {}
                  if (speakSync.audioEl === audio) speakSync.audioEl = null;
                  u.audio = null;
                }
                if (u.mediaNode) { try { u.mediaNode.disconnect(); } catch (_) {} u.mediaNode = null; }
                if (u.audioUrl) { try { URL.revokeObjectURL(u.audioUrl); } catch (_) {} u.audioUrl = null; }
                playWithWebAudio(id, u);
              });
            }
            return;
          } catch (e) {
            if (u.audioUrl) { try { URL.revokeObjectURL(u.audioUrl); } catch (_) {} u.audioUrl = null; }
            u.audio = null;
            u.mediaNode = null;
          }
        }
        playWithWebAudio(id, u);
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
          wavePhase += 0.008; // ~13s ultra-slow calm breathing cycle in silence
          var slowBreath = Math.sin(wavePhase) * 0.5 + 0.5;
          var useMic = st.phase === 'listening' && !st.userMuted && mic.analyser && mic.freqBuf;
          var usePlay = st.phase === 'speaking' && !st.speakerMuted && play.analyser && play.freqBuf;
          var bins = null;
          if (usePlay) { play.analyser.getByteFrequencyData(play.freqBuf); bins = play.freqBuf; }
          else if (useMic) { mic.analyser.getByteFrequencyData(mic.freqBuf); bins = mic.freqBuf; }

          var rawEnergy = 0;
          var hasVoice = false;
          if (bins) {
            var eSum = 0;
            var eCount = Math.min(bins.length, 14);
            for (var eb = 0; eb < eCount; eb++) eSum += bins[eb];
            rawEnergy = eCount > 0 ? Math.min(1, (eSum / eCount) / 115) : 0;
            if (rawEnergy < 0.05) {
              // Below voice floor: stay calm and breathe very slowly.
              rawEnergy = 0;
            } else {
              hasVoice = true;
            }
          } else if (st.phase === 'listening' && !st.userMuted) {
            rawEnergy = st.level >= 0.05 ? Math.min(1, st.level * 1.25) : 0;
            hasVoice = rawEnergy > 0;
          } else if (st.phase === 'speaking') {
            rawEnergy = 0.22 + 0.08 * (Math.sin(wavePhase * 1.2) * 0.5 + 0.5);
          }
          // Fast attack on real voice so pulses track speech rhythm; calm slow release in silence.
          var lerp = hasVoice
            ? (rawEnergy > smoothEnergy ? 0.38 : 0.14)
            : (rawEnergy > smoothEnergy ? 0.08 : 0.06);
          smoothEnergy += (rawEnergy - smoothEnergy) * lerp;
          var baseGlow = (st.userMuted && st.phase !== 'speaking')
            ? 0.12
            : (0.20 + 0.10 * slowBreath);
          var glowVal = Math.min(1, baseGlow + smoothEnergy * 0.72);
          var glowScale = (0.97 + slowBreath * 0.04 + smoothEnergy * 0.26).toFixed(3);
          if (glowTargetRef && glowTargetRef.style) {
            glowTargetRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            glowTargetRef.style.setProperty('--dsvm-energy', smoothEnergy.toFixed(3));
            glowTargetRef.style.setProperty('--dsvm-scale', glowScale);
          }
          var vw = (typeof globalThis.innerWidth === 'number' && globalThis.innerWidth > 0) ? globalThis.innerWidth : 1280;
          var vh = (typeof globalThis.innerHeight === 'number' && globalThis.innerHeight > 0) ? globalThis.innerHeight : 720;
          var anchor = getGlowAnchor(vw, vh);
          syncDockAlignment();
          syncAmbientCutout(vw, vh);
          if (ambientRef && ambientRef.style) {
            ambientRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            ambientRef.style.setProperty('--dsvm-energy', smoothEnergy.toFixed(3));
            ambientRef.style.setProperty('--dsvm-scale', glowScale);
            ambientRef.style.setProperty('--dsvm-ax', Math.round(anchor.left + anchor.width * 0.5) + 'px');
            ambientRef.style.setProperty('--dsvm-ay', Math.round(anchor.top + anchor.height * 0.52) + 'px');
            ambientRef.style.setProperty('--dsvm-ax-left', Math.round(anchor.left + anchor.width * 0.22) + 'px');
            ambientRef.style.setProperty('--dsvm-ax-right', Math.round(anchor.left + anchor.width * 0.78) + 'px');
          }
          if (cardRef && cardRef.style) {
            cardRef.style.setProperty('--dsvm-glow', glowVal.toFixed(3));
            cardRef.style.setProperty('--dsvm-energy', smoothEnergy.toFixed(3));
          }
          // PixelWhale-style halftone dot-matrix canvas overlay (24 fps cap, hybrid mode only).
          if (st.glowStyle !== 'aurora' && dotsCanvasRef && (ts - lastDotDraw >= 41)) {
            lastDotDraw = ts;
            drawHalftoneDots(dotsCanvasRef, phaseKeyOf(st), smoothEnergy, wavePhase, anchor);
          }

          // Update word-by-word highlight progress (~20Hz) synced to playback.
          if (st.phase === 'speaking' && speakSync.active && ts - lastWordTick > 50) {
            if (speakSync.audioEl && speakSync.audioEl.duration > 0 && isFinite(speakSync.audioEl.duration)) {
              lastWordTick = ts;
              var aProg = Math.min(1, Math.max(0, speakSync.audioEl.currentTime / speakSync.audioEl.duration));
              if (Math.abs(aProg - st.speakProgress) > 0.01) {
                store.set({ speakProgress: aProg });
              }
            } else if (speakSync.duration > 0 && play.ctxP) {
              lastWordTick = ts;
              var elapsed = Math.max(0, play.ctxP.currentTime - speakSync.ctxStart);
              var prog = Math.min(1, elapsed / speakSync.duration);
              if (Math.abs(prog - st.speakProgress) > 0.01) {
                store.set({ speakProgress: prog });
              }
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
      function IconVolume(size) {
        return svg('0 0 16 16', size || 15, [
          el('path', { key: '1', d: 'M2.5 6.2H5L8.2 3.3v9.4L5 9.8H2.5z' }),
          el('path', { key: '2', d: 'M10.8 5.6a3.4 3.4 0 0 1 0 4.8' }),
          el('path', { key: '3', d: 'M12.6 3.9a5.8 5.8 0 0 1 0 8.2' }),
        ]);
      }
      function IconVolumeOff(size) {
        return svg('0 0 16 16', size || 15, [
          el('path', { key: '1', d: 'M2.5 6.2H5L8.2 3.3v9.4L5 9.8H2.5z' }),
          el('path', { key: '2', d: 'M10.6 6l3.4 4' }),
          el('path', { key: '3', d: 'M14 6l-3.4 4' }),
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
      function IconSettings(size) {
        return svg('0 0 16 16', size || 14, [
          el('circle', { key: 'c', cx: 8, cy: 8, r: 2.2 }),
          el('path', { key: 'p', d: 'M6.8 2h2.4l.4 1.6a4.8 4.8 0 0 1 1.2.7l1.5-.6 1.2 2.1-1.2 1.1c.1.4.1.8 0 1.2l1.2 1.1-1.2 2.1-1.5-.6a4.8 4.8 0 0 1-1.2.7L9.2 14H6.8l-.4-1.6a4.8 4.8 0 0 1-1.2-.7l-1.5.6-1.2-2.1 1.2-1.1a4.8 4.8 0 0 1 0-1.2L2.5 6.8l1.2-2.1 1.5.6a4.8 4.8 0 0 1 1.2-.7L6.8 2z' }),
        ]);
      }
      function IconHistory(size) {
        return svg('0 0 16 16', size || 14, [
          el('path', { key: '1', d: 'M3 4.5h10' }),
          el('path', { key: '2', d: 'M3 8h7' }),
          el('path', { key: '3', d: 'M3 11.5h5' }),
        ]);
      }
      function IconVoiceDoc(props) {
        var size = (props && typeof props.size === 'number') ? props.size : (typeof props === 'number' ? props : 16);
        return svg('0 0 16 16', size, [
          el('path', { key: '1', d: 'M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z' }),
          el('path', { key: '2', d: 'M5.5 8.5v1.6' }),
          el('path', { key: '3', d: 'M7.8 7v4.6' }),
          el('path', { key: '4', d: 'M10.1 8.5v1.6' }),
        ]);
      }
      function IconChevron(open, size) {
        return svg('0 0 16 16', size || 13, [
          el('path', { key: '1', d: 'M6 4l4 4-4 4' }),
        ], 'dsvm-chev' + (open ? ' dsvm-chev-open' : ''));
      }
      function IconChevronUp(open, size) {
        return svg('0 0 16 16', size || 10, [
          el('path', { key: '1', d: open ? 'M4 6.5l4 4 4-4' : 'M4 9.5l4-4 4 4' }),
        ]);
      }
      function IconSpeed(size) {
        return svg('0 0 16 16', size || 15, [
          el('path', { key: '1', d: 'M3.1 11.4a5.8 5.8 0 1 1 9.8 0' }),
          el('path', { key: '2', d: 'M8 9.2l2.7-2.9' }),
          el('circle', { key: '3', cx: 8, cy: 9.4, r: 1, fill: 'currentColor', stroke: 'none' }),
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

      /* ============ language metadata helpers ============ */
      var FALLBACK_LANGUAGES = [
        'ru', 'en', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'uk', 'tr',
        'ar', 'hi', 'ja', 'ko', 'zh', 'nl', 'sv', 'cs', 'he', 'vi',
        'th', 'id', 'ro', 'hu', 'el', 'da', 'fi', 'no', 'sk', 'bg',
        'hr', 'ms', 'ta', 'bn', 'tl', 'ka', 'kn', 'ml', 'mr', 'pa',
        'gu', 'te', 'ur'
      ];
      var langDisplayNames = null;
      try {
        if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
          langDisplayNames = new Intl.DisplayNames(['ru'], { type: 'language' });
        }
      } catch (e) { langDisplayNames = null; }
      function languageLabel(code) {
        var c = String(code || '').trim().toLowerCase();
        if (!c || c === 'auto') return 'Авто (все голоса)';
        var name = '';
        if (langDisplayNames) {
          try { name = langDisplayNames.of(c) || ''; } catch (e) { name = ''; }
        }
        if (name && name.toLowerCase() !== c) {
          return name.charAt(0).toUpperCase() + name.slice(1) + ' (' + c + ')';
        }
        return c.toUpperCase();
      }
      function collectAvailableLanguages(catalogVoices, currentLang) {
        var seen = {};
        var list = [];
        function add(code) {
          var c = String(code || '').trim().toLowerCase();
          if (!c || c === 'auto' || seen[c]) return;
          seen[c] = true;
          list.push(c);
        }
        add('ru');
        add('en');
        if (Array.isArray(catalogVoices) && catalogVoices.length) {
          for (var i = 0; i < catalogVoices.length; i++) {
            add(catalogVoices[i] && catalogVoices[i].language);
          }
        } else {
          for (var j = 0; j < FALLBACK_LANGUAGES.length; j++) {
            add(FALLBACK_LANGUAGES[j]);
          }
        }
        if (currentLang && currentLang !== 'auto') add(currentLang);
        var pinned = [];
        var rest = [];
        for (var k = 0; k < list.length; k++) {
          if (list[k] === 'ru' || list[k] === 'en') pinned.push(list[k]);
          else rest.push(list[k]);
        }
        rest.sort(function (a, b) {
          var la = languageLabel(a);
          var lb = languageLabel(b);
          if (typeof la.localeCompare === 'function') return la.localeCompare(lb, 'ru');
          return la < lb ? -1 : (la > lb ? 1 : 0);
        });
        return pinned.concat(rest);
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
        var speedPopRef = React.useRef(null);
        var speedBtnRef = React.useRef(null);
        React.useEffect(function () {
          if (!s.speedOpen || typeof document === 'undefined') return;
          var onPointerDown = function (ev) {
            var target = ev && ev.target;
            if (speedPopRef.current && speedPopRef.current.contains(target)) return;
            if (speedBtnRef.current && speedBtnRef.current.contains(target)) return;
            store.set({ speedOpen: false });
          };
          var onKeyDown = function (ev) {
            if (ev && ev.key === 'Escape') store.set({ speedOpen: false });
          };
          document.addEventListener('pointerdown', onPointerDown, true);
          document.addEventListener('keydown', onKeyDown, true);
          return function () {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
          };
        }, [s.speedOpen]);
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
        React.useEffect(function () {
          if (s.drawerOpen && s.sttStatus === null && !s.sttStatusLoading) {
            loadSttStatus(false);
          }
        }, [s.drawerOpen]);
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
                if (s.liveActive && !s.userMuted) ensureSttListening();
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
                        el('option', { value: 'auto' }, 'Авто (все голоса)'),
                        collectAvailableLanguages(cartesiaCatalogVoices, languageFilter).map(function (code) {
                          return el('option', { key: code, value: code }, languageLabel(code));
                        })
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
                      onClick: playVoicePreview,
                    }, '▶')
                  )
                );
              })() : null
            ),
            // 2. Voice input (STT) settings
            el('div', { className: 'dsvm-drawer-section dsvm-acc-sep' },
              accordionHead('Голосовой ввод (STT)', null, s.secSttOpen, function () {
                store.set({ secSttOpen: !store.get().secSttOpen });
              }),
              s.secSttOpen ? (function () {
                var currentStt = (s.models && s.models.stt) || 'gemini-transcribe-live-1';
                var activeBackend = s.sttBackend;
                var sttInfo = s.sttStatus;
                var fwReady = !!(sttInfo && sttInfo.fasterWhisperInstalled);
                var statusKnown = !!sttInfo;
                var modelStatus = function (name) {
                  return (sttInfo && sttInfo.models && sttInfo.models[name]) || null;
                };
                var whisperOptionLabel = function (baseLabel, modelName) {
                  if (!statusKnown) return baseLabel;
                  if (!fwReady) return baseLabel + ' · не установлено';
                  var ms = modelStatus(modelName);
                  if (ms && ms.installed) return baseLabel + ' · установлено';
                  return baseLabel + ' · не скачано' + (ms && ms.approxSize ? ', ' + ms.approxSize : '');
                };
                var largeMs = modelStatus('large-v3');
                var autoAvailable = !statusKnown || (fwReady && largeMs && largeMs.installed);
                var backendLabel = '';
                if (activeBackend && activeBackend.active === 'whisper') {
                  var wName = String(activeBackend.model || 'faster-whisper:large-v3').replace(/^faster-whisper:/i, '');
                  backendLabel = 'Активно: Faster-Whisper (' + wName + ')' + (activeBackend.fallback ? ' · автопереключение' : '');
                } else if (activeBackend && activeBackend.active === 'gemini') {
                  backendLabel = 'Активно: Gemini Live';
                } else if (currentStt === 'auto') {
                  if (statusKnown && !fwReady) {
                    backendLabel = 'Авто: сейчас только Gemini (локальный резерв не установлен)';
                  } else if (statusKnown && largeMs && !largeMs.installed) {
                    backendLabel = 'Авто: скачайте Large v3 для локального резерва';
                  } else {
                    backendLabel = 'Режим авто: при сбое Gemini переключится на Faster-Whisper Large v3';
                  }
                } else if (currentStt.indexOf('faster-whisper:') === 0) {
                  var selName = currentStt.slice('faster-whisper:'.length);
                  var selMs = modelStatus(selName);
                  if (statusKnown && !fwReady) {
                    backendLabel = 'Локальный Faster-Whisper не установлен';
                  } else if (statusKnown && selMs && !selMs.installed) {
                    backendLabel = 'Модель ' + selName + ' не скачана (' + (selMs.approxSize || '') + ')';
                  } else if (fwReady) {
                    backendLabel = 'Локально · ' + (sttInfo.cudaAvailable ? 'CUDA' : 'CPU') + (selMs && selMs.installed ? ' · установлено' : '');
                  } else {
                    backendLabel = 'Локально на GPU без облачных лимитов';
                  }
                }
                var installCmd = (sttInfo && sttInfo.installCommand) || 'pip install faster-whisper';
                return el('div', { className: 'dsvm-acc-body' },
                  el('div', { className: 'dsvm-model-row' },
                    el('span', { className: 'dsvm-model-label' }, 'Модель'),
                    el('select', {
                      className: 'dsvm-model-select',
                      value: currentStt,
                      onChange: function (e) {
                        var val = e.target && e.target.value;
                        if (!val) return;
                        var nextModels = Object.assign({}, store.get().models || {}, { stt: val });
                        store.set({ models: nextModels, sttBackend: null });
                        switchVoiceConfig({ sttModel: val }, 'Переключаю распознавание речи…');
                      },
                    },
                      el('option', { value: 'gemini-transcribe-live-1' }, 'Gemini Live (облако, по умолчанию)'),
                      el('option', { value: 'auto' }, autoAvailable ? 'Авто (Gemini → Faster-Whisper Large v3)' : 'Авто (Gemini, резерв не готов)'),
                      el('option', { value: 'faster-whisper:large-v3', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Large v3 (локально, рекомендовано)', 'large-v3')),
                      el('option', { value: 'faster-whisper:small', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Small (локально, быстрая)', 'small')),
                      el('option', { value: 'faster-whisper:base', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Base (локально, лёгкая)', 'base')),
                      el('option', { value: 'faster-whisper:tiny', disabled: statusKnown && !fwReady }, whisperOptionLabel('Faster-Whisper Tiny (локально, ультрабыстрая)', 'tiny'))
                    ),
                    el('button', {
                      type: 'button',
                      className: 'dsvm-text-btn',
                      title: 'Проверить локальные модели',
                      style: { padding: '3px 7px', flexShrink: '0' },
                      onClick: function () { loadSttStatus(true); },
                    }, s.sttStatusLoading ? '…' : '↻')
                  ),
                  backendLabel ? el('div', { className: 'dsvm-model-meta' }, backendLabel) : null,
                  (statusKnown && !fwReady) ? el('div', { className: 'dsvm-model-meta', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                    el('span', null, 'Установка: ' + installCmd),
                    el('button', {
                      type: 'button',
                      className: 'dsvm-text-btn',
                      onClick: function () {
                        if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) {
                          navigator.clipboard.writeText(installCmd).then(function () {
                            store.set({ sttCopyHint: 'Скопировано' });
                            ctx.timeout(function () { store.set({ sttCopyHint: '' }); }, 2000);
                          }).catch(function () {});
                        }
                      },
                    }, s.sttCopyHint || 'Скопировать')
                  ) : null
                );
              })() : null
            )
          );
        }

        var speedIdx = speechRateIndex(s.speechRate);
        var speedFrac = SPEECH_RATES.length > 1 ? (speedIdx / (SPEECH_RATES.length - 1)) : 0;
        var speedPopoverNode = (s.speedOpen && (s.liveActive || s.phase === 'speaking' || s.drawerOpen))
          ? el('div', {
              className: 'dsvm-speed-pop',
              ref: speedPopRef,
              role: 'dialog',
              'aria-label': 'Скорость речи',
            },
              el('div', { className: 'dsvm-speed-title' }, 'Скорость речи'),
              el('div', { className: 'dsvm-speed-row' },
                el('div', { className: 'dsvm-speed-track' },
                  el('div', {
                    className: 'dsvm-speed-fill',
                    style: { width: 'calc(28px + (100% - 28px) * ' + speedFrac + ')' },
                  }),
                  el('div', { className: 'dsvm-speed-dots', 'aria-hidden': 'true' },
                    SPEECH_RATES.map(function (r, idx) {
                      return el('span', {
                        key: r,
                        className: 'dsvm-speed-dot' + (idx <= speedIdx ? ' dsvm-speed-dot-on' : ''),
                      });
                    })
                  ),
                  el('div', {
                    className: 'dsvm-speed-thumb',
                    style: { left: 'calc(14px + (100% - 28px) * ' + speedFrac + ')' },
                    'aria-hidden': 'true',
                  }),
                  el('input', {
                    type: 'range',
                    min: 0,
                    max: SPEECH_RATES.length - 1,
                    step: 1,
                    value: speedIdx,
                    className: 'dsvm-speed-range',
                    'aria-label': 'Скорость речи',
                    onChange: function (e) {
                      var i = parseInt(e.target && e.target.value, 10);
                      if (isFinite(i) && SPEECH_RATES[i] !== undefined) setSpeechRate(SPEECH_RATES[i]);
                    },
                  })
                ),
                el('span', { className: 'dsvm-speed-val' }, formatSpeechRate(s.speechRate))
              )
            )
          : null;

        return el('div', {
          className: 'dsvm-dock-wrap',
          ref: function (n) { wrapRef.current = n; glowTargetRef = n; },
          'data-dsvm-phase': glowPhase,
        },
          el('div', { className: 'dsvm-dock-ambient', 'aria-hidden': 'true' }),
          speedPopoverNode,
          el('div', { className: 'dsvm-dock-panel' },
            el('div', { className: 'dsvm-aurora', 'aria-hidden': 'true' }),
            el('div', { className: 'dsvm-aurora-2', 'aria-hidden': 'true' }),
            el('div', { className: 'dsvm-dock-head' },
              el('div', {
                className: 'dsvm-status-group',
                onDoubleClick: toggleGlowStyle,
              },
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
                s.liveActive ? el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn' + (s.userMuted ? ' dsvm-icon-btn-muted' : ''),
                  title: s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
                  'aria-label': s.userMuted ? 'Включить микрофон' : 'Заглушить микрофон',
                  onClick: toggleUserMute,
                }, s.userMuted ? IconMicOff(14) : IconMic(14)) : null,
                (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn' + (s.speakerMuted ? ' dsvm-icon-btn-muted' : ''),
                  title: s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
                  'aria-label': s.speakerMuted ? 'Включить звук ответа' : 'Заглушить звук ответа',
                  'aria-pressed': s.speakerMuted ? 'true' : 'false',
                  onClick: toggleSpeakerMute,
                }, s.speakerMuted ? IconVolumeOff(14) : IconVolume(14)) : null,
                (s.liveActive || s.phase === 'speaking' || s.drawerOpen) ? el('button', {
                  type: 'button',
                  ref: speedBtnRef,
                  className: 'dsvm-icon-btn dsvm-speed-btn' + ((s.speedOpen || normalizeSpeechRate(s.speechRate) !== 1) ? ' dsvm-icon-btn-active' : ''),
                  title: 'Скорость речи: ' + formatSpeechRate(s.speechRate),
                  'aria-label': 'Скорость речи ' + formatSpeechRate(s.speechRate),
                  'aria-expanded': s.speedOpen ? 'true' : 'false',
                  onClick: toggleSpeedPopover,
                }, IconSpeed(14), IconChevronUp(s.speedOpen, 10)) : null,
                el('button', {
                  type: 'button',
                  className: 'dsvm-icon-btn' + (s.drawerOpen ? ' dsvm-icon-btn-active' : ''),
                  title: 'Настройки',
                  'aria-label': 'Настройки',
                  onClick: function () {
                    var next = !store.get().drawerOpen;
                    store.set({ drawerOpen: next, speedOpen: false });
                    if (next) refreshThreads();
                  },
                }, IconSettings(14)),
                s.liveActive ? el('span', { className: 'dsvm-vsep', 'aria-hidden': 'true' }) : null,
                s.liveActive ? el('button', {
                  type: 'button',
                  className: 'dsvm-end-pill',
                  title: 'Завершить лайв-чат',
                  'aria-label': 'Завершить лайв-чат',
                  onClick: stopLive,
                }, IconClose(12), el('span', null, 'Завершить')) : el('button', {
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

      /* ============ Chat-pinned voice call summary card (conversation.chat.commandview) ============ */
      function VoiceCallCommandCard(props) {
        var s = useStore();
        var node = props && props.node;
        var meta = parseCallMarkerArgs(node && node.args);
        var callId = meta.callId ? String(meta.callId) : '';
        var cardSessionId = (meta.sessionId && String(meta.sessionId)) || (props && props.sessionId ? String(props.sessionId) : '');
        var cached = callId && s.callSummariesById ? s.callSummariesById[callId] : null;
        var fallbackOpenState = React.useState(false);
        var fallbackOpen = fallbackOpenState[0];
        var setFallbackOpen = fallbackOpenState[1];
        var loadedRef = React.useRef('');
        var outcomeText = node && node.outcome && typeof node.outcome.text === 'string' ? node.outcome.text : '';
        var summaryText = (cached && cached.summary) || outcomeText || '';
        var isPending = !summaryText && (!node || node.outcome === null) && (!cached || cached.status === 'pending');
        var count = (cached && cached.count) || meta.count || (cached && Array.isArray(cached.entries) ? cached.entries.length : 0);
        var startedAt = (cached && cached.startedAt) || meta.startedAt || (node && node.time) || 0;
        var endedAt = (cached && cached.endedAt) || meta.endedAt || startedAt;
        var entries = (cached && Array.isArray(cached.entries)) ? cached.entries : [];

        React.useEffect(function () {
          if (!callId || loadedRef.current === callId) return;
          if (cached && cached.status === 'ready') { loadedRef.current = callId; return; }
          if (node && node.outcome && outcomeText && !fallbackOpen) return;
          loadedRef.current = callId;
          rpc('voice.calls.get', { id: callId }).then(function (res) {
            if (res && res.ok && res.call) cacheCallSummary(res.call);
          });
        }, [callId, !!(cached && cached.status === 'ready'), fallbackOpen]);

        var onOpen = function () {
          if (openVoiceSummaryInSidebar(cardSessionId, callId)) return;
          // Graceful fallback only if the host runtime lacks sidebarRight.
          setFallbackOpen(!fallbackOpen);
          if (callId && (!cached || !Array.isArray(cached.entries) || !cached.entries.length)) {
            rpc('voice.calls.get', { id: callId }).then(function (res) {
              if (res && res.ok && res.call) cacheCallSummary(res.call);
            });
          }
        };

        var metaParts = [];
        if (count) metaParts.push(String(count) + ' репл.');
        if (startedAt && endedAt && endedAt >= startedAt) metaParts.push(formatCallDurationLabel(startedAt, endedAt));
        if (endedAt) metaParts.push(formatCallClock(endedAt));

        return el('div', {
          className: 'dsvm-chat-call-card dsvm-chat-call-clickable',
          'data-dsvm-call-id': callId || undefined,
          role: 'button',
          tabIndex: 0,
          onClick: onOpen,
          onKeyDown: function (e) {
            if (e && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              onOpen();
            }
          },
        },
          el('div', { className: 'dsvm-chat-call-head' },
            el('span', { className: 'dsvm-chat-call-icon', 'aria-hidden': 'true' }, IconWave(14)),
            el('span', { className: 'dsvm-chat-call-title' }, 'Голосовой звонок'),
            metaParts.length ? el('span', { className: 'dsvm-chat-call-meta' }, metaParts.join(' · ')) : null,
            el('span', { className: 'dsvm-acc-spacer' }),
            el('button', {
              type: 'button',
              className: 'dsvm-text-btn dsvm-chat-call-open',
              onClick: function (e) {
                if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
                onOpen();
              },
            }, s.sidebarRightReady ? 'Открыть в боковой панели' : (fallbackOpen ? 'Скрыть текст' : 'Показать текст'))
          ),
          el('div', { className: 'dsvm-chat-call-body' },
            summaryText
              ? summaryText
              : (isPending
                  ? el('span', { className: 'dsvm-shimmer' }, 'Готовлю итог разговора…')
                  : 'Сводка голосового звонка')
          ),
          (fallbackOpen && entries.length) ? el('div', { className: 'dsvm-hist-list dsvm-summary-transcript' },
            entries.map(function (e, i) {
              var who = e.role === 'assistant' ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
              return el('div', { key: i, className: 'dsvm-hist-row dsvm-hist-' + (e.role === 'assistant' ? 'tts' : 'transcript') },
                el('span', { className: 'dsvm-hist-role' }, (e.timeLabel || formatCallClock(e.ts)) + ' · ' + who),
                el('span', { className: 'dsvm-hist-text' }, String(e.text || ''))
              );
            })
          ) : null
        );
      }

      /* ============ Header shortcut button for this chat's saved voice calls ============ */
      function SessionCallsHeaderButton(props) {
        var s = useStore();
        var sessionId = props && props.sessionId ? String(props.sessionId) : '';
        React.useEffect(function () {
          if (!sessionId) return;
          loadCallsForSession(sessionId);
        }, [sessionId, s.callsVersion]);
        if (!sessionId || !s.sidebarRightReady) return null;
        var calls = (s.callsBySession && Array.isArray(s.callsBySession[sessionId])) ? s.callsBySession[sessionId] : [];
        if (!calls.length) return null;
        return el('button', {
          type: 'button',
          className: 'dsvm-header-calls-btn',
          title: 'Открыть сводки звонков этого чата в боковой панели',
          'aria-label': 'Сводки звонков (' + calls.length + ')',
          onClick: function () {
            if (calls.length === 1) openVoiceSummaryInSidebar(sessionId, calls[0].id);
            else openVoiceSummaryInSidebar(sessionId, '');
          },
        },
          IconVoiceDoc(14),
          el('span', null, 'Сводки (' + calls.length + ')')
        );
      }

      /* ============ Right Sidebar tab for voice call summaries ============ */
      function useVoiceTabMeta(props) {
        var tabInfo = null;
        try {
          if (props && typeof props.useTabInfo === 'function') tabInfo = props.useTabInfo();
        } catch (e) { tabInfo = null; }
        var nav = tabInfo && tabInfo.tab && tabInfo.tab.navigation;
        var params = (nav && nav.params && typeof nav.params === 'object') ? nav.params : {};
        var address = (nav && typeof nav.address === 'string') ? nav.address : '';
        var paramCallId = params.callId ? String(params.callId) : '';
        var addrCallId = parseCallIdFromAddress(address);
        var callId = paramCallId || addrCallId || '';
        var sessionId = (props && props.sessionId ? String(props.sessionId) : '') ||
          (params.sessionId ? String(params.sessionId) : '') ||
          store.get().activeSessionId || '';
        return { callId: callId, sessionId: sessionId, tabInfo: tabInfo };
      }

      function VoiceSummarySidebarTitle(props) {
        var meta = useVoiceTabMeta(props);
        var label = meta.callId ? 'Итог звонка' : 'Сводки звонков';
        return el('span', { className: 'dsvm-sb-title' },
          el('span', { className: 'dsvm-sb-title-icon', 'aria-hidden': 'true' }, IconVoiceDoc(14)),
          label
        );
      }

      function VoiceSummarySidebarTab(props) {
        var s = useStore();
        var meta = useVoiceTabMeta(props);
        var viewState = React.useState(meta.callId);
        var selectedCallId = viewState[0];
        var setSelectedCallId = viewState[1];
        var listState = React.useState([]);
        var calls = listState[0];
        var setCalls = listState[1];
        var loadingListState = React.useState(false);
        var loadingList = loadingListState[0];
        var setLoadingList = loadingListState[1];
        var loadingDetailState = React.useState(false);
        var loadingDetail = loadingDetailState[0];
        var setLoadingDetail = loadingDetailState[1];
        var errorState = React.useState('');
        var error = errorState[0];
        var setError = errorState[1];
        var copyHintState = React.useState('');
        var copyHint = copyHintState[0];
        var setCopyHint = copyHintState[1];

        React.useEffect(function () {
          setSelectedCallId(meta.callId || '');
        }, [meta.callId]);

        var activeCallId = selectedCallId || '';
        var detail = activeCallId && s.callSummariesById ? s.callSummariesById[activeCallId] : null;
        var cacheKey = Object.keys(s.callSummariesById || {}).length;

        React.useEffect(function () {
          if (activeCallId) return;
          var cancelled = false;
          setLoadingList(true);
          setError('');
          rpc('voice.calls.list', { sessionId: meta.sessionId || '' }).then(function (res) {
            if (cancelled) return;
            setLoadingList(false);
            if (!res || !res.ok) {
              setError((res && res.error && res.error.message) || 'Не удалось загрузить список звонков.');
              return;
            }
            setCalls(Array.isArray(res.calls) ? res.calls : []);
          }, function () {
            if (cancelled) return;
            setLoadingList(false);
            setError('Не удалось загрузить список звонков.');
          });
          return function () { cancelled = true; };
        }, [activeCallId, meta.sessionId, cacheKey]);

        React.useEffect(function () {
          if (!activeCallId) return;
          if (detail && detail.status === 'ready' && Array.isArray(detail.entries) && detail.entries.length) return;
          var cancelled = false;
          setLoadingDetail(true);
          setError('');
          rpc('voice.calls.get', { id: activeCallId }).then(function (res) {
            if (cancelled) return;
            setLoadingDetail(false);
            if (!res || !res.ok || !res.call) {
              setError((res && res.error && res.error.message) || 'Сводка звонка не найдена.');
              return;
            }
            cacheCallSummary(res.call);
          }, function () {
            if (cancelled) return;
            setLoadingDetail(false);
            setError('Не удалось загрузить сводку звонка.');
          });
          return function () { cancelled = true; };
        }, [activeCallId]);

        var copyTranscript = function (rec) {
          if (!rec) return;
          var lines = [
            'Итог голосового звонка',
            rec.startedAt ? ('Начало: ' + formatCallDateTime(rec.startedAt)) : '',
            rec.summary ? ('\nСуммаризация:\n' + rec.summary) : '',
          ];
          var ents = Array.isArray(rec.entries) ? rec.entries : [];
          if (ents.length) {
            lines.push('\nТранскрибация:');
            for (var i = 0; i < ents.length; i++) {
              var e = ents[i];
              var who = e.role === 'assistant' ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
              lines.push('[' + (e.timeLabel || formatCallClock(e.ts)) + '] ' + who + ': ' + String(e.text || ''));
            }
          }
          var text = lines.filter(Boolean).join('\n');
          if (globalThis.navigator && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
              setCopyHint('Скопировано');
              ctx.timeout(function () { setCopyHint(''); }, 1800);
            }).catch(function () {});
          }
        };

        if (activeCallId) {
          var entries = (detail && Array.isArray(detail.entries)) ? detail.entries : [];
          var durLabel = (detail && detail.startedAt && detail.endedAt)
            ? formatCallDurationLabel(detail.startedAt, detail.endedAt) : '';
          return el('section', { className: 'dsvm-sb-root', 'aria-label': 'Итог голосового звонка' },
            el('div', { className: 'dsvm-sb-head' },
              el('div', { className: 'dsvm-sb-heading' },
                el('span', { className: 'dsvm-sb-heading-icon', 'aria-hidden': 'true' }, IconWave(15)),
                el('span', null, 'Итог звонка')
              ),
              el('div', { className: 'dsvm-sb-actions' },
                detail ? el('button', {
                  type: 'button',
                  className: 'dsvm-text-btn',
                  onClick: function () { copyTranscript(detail); },
                }, copyHint || 'Копировать') : null,
                el('button', {
                  type: 'button',
                  className: 'dsvm-text-btn',
                  onClick: function () { setSelectedCallId(''); },
                }, 'Все звонки')
              )
            ),
            error ? el('div', { className: 'dsvm-sb-error' }, error) : null,
            (!detail && loadingDetail) ? el('div', { className: 'dsvm-sb-empty' }, el('span', { className: 'dsvm-shimmer' }, 'Загружаю сводку…')) : null,
            detail ? el('div', { className: 'dsvm-sb-content' },
              el('div', { className: 'dsvm-sb-meta' },
                detail.endedAt ? el('span', { className: 'dsvm-sb-chip' }, formatCallDateTime(detail.endedAt)) : null,
                durLabel ? el('span', { className: 'dsvm-sb-chip' }, durLabel) : null,
                el('span', { className: 'dsvm-sb-chip' }, String(detail.count || entries.length) + ' репл.'),
                detail.reason ? el('span', { className: 'dsvm-sb-chip' }, formatCallReasonLabel(detail.reason)) : null
              ),
              el('div', { className: 'dsvm-sb-section' },
                el('div', { className: 'dsvm-drawer-label' }, 'Суммаризация'),
                el('div', { className: 'dsvm-sb-summary' },
                  (detail.status === 'ready' && detail.summary)
                    ? detail.summary
                    : el('span', { className: 'dsvm-shimmer' }, 'Готовлю итог разговора…')
                )
              ),
              el('div', { className: 'dsvm-sb-section' },
                el('div', { className: 'dsvm-drawer-label' }, 'Транскрибация'),
                entries.length
                  ? el('div', { className: 'dsvm-sb-transcript' },
                      entries.map(function (e, i) {
                        var isAi = e.role === 'assistant';
                        var who = isAi ? 'ИИ' : (e.kind === 'typed' ? 'Вы (текст)' : 'Вы');
                        return el('div', { key: i, className: 'dsvm-sb-turn ' + (isAi ? 'dsvm-sb-turn-ai' : 'dsvm-sb-turn-user') },
                          el('div', { className: 'dsvm-sb-turn-head' },
                            el('span', { className: 'dsvm-sb-turn-role' }, who),
                            el('span', { className: 'dsvm-sb-turn-time' }, e.timeLabel || formatCallClock(e.ts))
                          ),
                          el('div', { className: 'dsvm-sb-turn-text' }, String(e.text || ''))
                        );
                      })
                    )
                  : el('div', { className: 'dsvm-sb-empty' }, 'Реплики не найдены.')
              ),
              detail.fileName ? el('div', { className: 'dsvm-sb-file' }, 'Файл: ' + detail.fileName) : null
            ) : null
          );
        }

        return el('section', { className: 'dsvm-sb-root', 'aria-label': 'Сводки звонков этого чата' },
          el('div', { className: 'dsvm-sb-head' },
            el('div', { className: 'dsvm-sb-heading' },
              el('span', { className: 'dsvm-sb-heading-icon', 'aria-hidden': 'true' }, IconVoiceDoc(15)),
              el('span', null, 'Сводки звонков')
            ),
            el('div', { className: 'dsvm-sb-actions' },
              el('button', {
                type: 'button',
                className: 'dsvm-text-btn',
                title: 'Обновить список',
                onClick: function () {
                  setLoadingList(true);
                  rpc('voice.calls.list', { sessionId: meta.sessionId || '' }).then(function (res) {
                    setLoadingList(false);
                    if (res && res.ok) setCalls(Array.isArray(res.calls) ? res.calls : []);
                  }, function () { setLoadingList(false); });
                },
              }, '↻')
            )
          ),
          error ? el('div', { className: 'dsvm-sb-error' }, error) : null,
          loadingList && !calls.length
            ? el('div', { className: 'dsvm-sb-empty' }, el('span', { className: 'dsvm-shimmer' }, 'Загружаю звонки…'))
            : null,
          !loadingList && !calls.length
            ? el('div', { className: 'dsvm-sb-empty' }, 'В этом чате пока нет завершённых голосовых звонков.')
            : null,
          calls.length ? el('div', { className: 'dsvm-sb-list' },
            calls.map(function (c) {
              var dur = (c.startedAt && c.endedAt) ? formatCallDurationLabel(c.startedAt, c.endedAt) : '';
              return el('button', {
                key: c.id,
                type: 'button',
                className: 'dsvm-sb-item',
                onClick: function () { setSelectedCallId(c.id); },
              },
                el('div', { className: 'dsvm-sb-item-head' },
                  el('span', { className: 'dsvm-sb-item-date' }, c.endedAt ? formatCallDateTime(c.endedAt) : c.id),
                  el('span', { className: 'dsvm-sb-item-meta' }, [
                    c.count ? (String(c.count) + ' репл.') : '',
                    dur,
                  ].filter(Boolean).join(' · '))
                ),
                el('div', { className: 'dsvm-sb-item-summary' },
                  c.summary ? c.summary : 'Готовлю итог разговора…'
                )
              );
            })
          ) : null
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
              // Empty draft: hide disabled Send arrow; show Live Voice only when idle.
              // During a live call, the single "Стоп" pill in the dock header ends it.
              for (var hi = 0; hi < sendNodes.length; hi++) {
                sendNodes[hi].style.setProperty('display', 'none', 'important');
              }
              if (st.liveActive) btn.style.setProperty('display', 'none', 'important');
              else btn.style.removeProperty('display');
            } else {
              // Typing or generating: always show Send/Stop (even during a live call);
              // keep the composer Call button hidden.
              for (var ri = 0; ri < sendNodes.length; ri++) {
                sendNodes[ri].style.removeProperty('display');
              }
              btn.style.setProperty('display', 'none', 'important');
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

      /* ============ Root-level ambient glow (portaled outside composer stacking layer via shell.overlay) ============ */
      function AmbientGlowOverlay() {
        var s = useStore();
        var active = s.liveActive || s.phase === 'speaking' || s.phase === 'connecting' || s.phase === 'thinking';
        if (!active) return null;
        var pk = s.errorText ? 'error' : (s.userMuted && s.phase !== 'speaking' ? 'muted' : phaseKeyOf(s));
        return el('div', {
          className: 'dsvm-global-ambient',
          ref: function (n) { ambientRef = n; },
          'data-dsvm-phase': pk,
          'aria-hidden': 'true',
        },
          el('div', { className: 'dsvm-global-beam' }),
          el('div', { className: 'dsvm-global-beam-2' }),
          s.glowStyle !== 'aurora' ? el('canvas', {
            ref: function (node) { dotsCanvasRef = node; },
            className: 'dsvm-dots-canvas',
            'aria-hidden': 'true',
          }) : null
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
        'body[data-ds-dark-theme] [data-dsvm-card-live="listening"]{box-shadow:0 0 0 1px rgba(255,255,255,calc(0.10 + var(--dsvm-glow)*0.18)),-22px -6px 64px rgba(255,255,255,calc(0.05 + var(--dsvm-glow)*0.12)),0 -6px 56px rgba(77,107,254,calc(0.03 + var(--dsvm-glow)*0.07))!important;}',
        'body:not([data-ds-dark-theme]) [data-dsvm-card-live="listening"]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 20%,transparent),-16px -6px 48px rgba(100,116,139,calc(0.07 + var(--dsvm-glow)*0.12))!important;}',
        '[data-dsvm-card-live="speaking"]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(20% + var(--dsvm-glow)*24%),transparent),22px -6px 68px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(12% + var(--dsvm-glow)*18%),transparent),0 -6px 56px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(7% + var(--dsvm-glow)*12%),transparent)!important;}',
        '[data-dsvm-card-live="thinking"],[data-dsvm-card-live="connecting"]{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 20%,transparent),0 -6px 54px color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) calc(7% + var(--dsvm-glow)*12%),transparent)!important;}',

        /* Root-level ambient glow rendered in shell.overlay (full viewport, anchored to composer & dock rects) */
        '.dsvm-global-ambient{position:fixed;inset:0;pointer-events:none;z-index:10;overflow:hidden;--dsvm-glow:0.26;--dsvm-energy:0;--dsvm-scale:1;--dsvm-ax:50%;--dsvm-ay:72%;--dsvm-ax-left:34%;--dsvm-ax-right:66%;transition:opacity .4s ease;}',
        'body[data-ds-dark-theme] .dsvm-global-ambient{mix-blend-mode:screen;}',
        '.dsvm-global-beam,.dsvm-global-beam-2{position:absolute;inset:0;pointer-events:none;filter:blur(72px);will-change:transform,opacity;transition:background .8s ease,opacity .25s ease;}',
        '.dsvm-global-beam{opacity:calc(var(--dsvm-glow,0.26)*0.48);transform:scale(var(--dsvm-scale,1));transform-origin:var(--dsvm-ax,50%) var(--dsvm-ay,72%);}',
        '.dsvm-global-beam-2{opacity:calc(var(--dsvm-glow,0.26)*0.30);transform:scale(var(--dsvm-scale,1));transform-origin:var(--dsvm-ax,50%) var(--dsvm-ay,72%);}',
        'body[data-ds-dark-theme] .dsvm-global-ambient[data-dsvm-phase="listening"] .dsvm-global-beam{background:radial-gradient(520px 300px at var(--dsvm-ax-left,34%) var(--dsvm-ay,72%),rgba(255,255,255,.32),rgba(226,232,240,.12) 48%,transparent 78%);animation:dsvmBeamLeft 15s ease-in-out infinite alternate;}',
        'body[data-ds-dark-theme] .dsvm-global-ambient[data-dsvm-phase="listening"] .dsvm-global-beam-2{background:radial-gradient(460px 260px at var(--dsvm-ax,50%) var(--dsvm-ay,72%),rgba(255,255,255,.16),rgba(77,107,254,.08) 54%,transparent 78%);animation:dsvmBeamLeft 19s ease-in-out infinite alternate-reverse;}',
        'body:not([data-ds-dark-theme]) .dsvm-global-ambient[data-dsvm-phase="listening"] .dsvm-global-beam{background:radial-gradient(520px 300px at var(--dsvm-ax-left,34%) var(--dsvm-ay,72%),rgba(148,163,184,.24),transparent 78%);animation:dsvmBeamLeft 15s ease-in-out infinite alternate;}',
        '.dsvm-global-ambient[data-dsvm-phase="speaking"] .dsvm-global-beam{background:radial-gradient(560px 320px at var(--dsvm-ax-right,66%) var(--dsvm-ay,72%),rgba(77,107,254,.44),rgba(77,107,254,.16) 46%,transparent 78%);animation:dsvmBeamRight 14s ease-in-out infinite alternate;}',
        '.dsvm-global-ambient[data-dsvm-phase="speaking"] .dsvm-global-beam-2{background:radial-gradient(460px 260px at var(--dsvm-ax,50%) var(--dsvm-ay,72%),rgba(147,197,253,.24),rgba(77,107,254,.10) 52%,transparent 78%);animation:dsvmBeamRight 18s ease-in-out infinite alternate-reverse;}',
        '.dsvm-global-ambient[data-dsvm-phase="thinking"] .dsvm-global-beam,.dsvm-global-ambient[data-dsvm-phase="connecting"] .dsvm-global-beam{background:radial-gradient(560px 300px at var(--dsvm-ax,50%) var(--dsvm-ay,72%),rgba(77,107,254,.28),transparent 78%);animation:dsvmBeamCenter 16s ease-in-out infinite alternate;}',
        'body[data-ds-dark-theme] .dsvm-global-ambient[data-dsvm-phase="thinking"] .dsvm-global-beam-2,body[data-ds-dark-theme] .dsvm-global-ambient[data-dsvm-phase="connecting"] .dsvm-global-beam-2{background:radial-gradient(460px 260px at var(--dsvm-ax-left,34%) var(--dsvm-ay,72%),rgba(255,255,255,.14),transparent 76%);animation:dsvmBeamCenter 21s ease-in-out infinite alternate-reverse;}',
        '.dsvm-global-ambient[data-dsvm-phase="muted"] .dsvm-global-beam,.dsvm-global-ambient[data-dsvm-phase="muted"] .dsvm-global-beam-2{background:radial-gradient(480px 260px at var(--dsvm-ax,50%) var(--dsvm-ay,72%),rgba(148,163,184,.12),transparent 76%);opacity:.22;}',
        '.dsvm-global-ambient[data-dsvm-phase="error"] .dsvm-global-beam{background:radial-gradient(520px 280px at var(--dsvm-ax,50%) var(--dsvm-ay,72%),rgba(239,68,68,.24),transparent 76%);}',

        /* Local halo behind the voice dock and across the gap to the composer card */
        '.dsvm-dock-ambient{position:absolute;inset:-44px -88px -148px -88px;z-index:-1;pointer-events:none;border-radius:999px;filter:blur(54px);opacity:calc(var(--dsvm-glow,0.26)*0.54);transform:scale(var(--dsvm-scale,1));transition:background .8s ease,opacity .22s ease;}',
        'body[data-ds-dark-theme] [data-dsvm-phase="listening"] .dsvm-dock-ambient{background:radial-gradient(56% 70% at 22% 72%,rgba(255,255,255,.32),rgba(77,107,254,.08) 54%,transparent 78%);}',
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="listening"] .dsvm-dock-ambient{background:radial-gradient(56% 70% at 22% 72%,rgba(148,163,184,.28),transparent 78%);}',
        '[data-dsvm-phase="speaking"] .dsvm-dock-ambient{background:radial-gradient(58% 72% at 78% 72%,rgba(77,107,254,.44),rgba(147,197,253,.14) 50%,transparent 78%);}',
        '[data-dsvm-phase="thinking"] .dsvm-dock-ambient,[data-dsvm-phase="connecting"] .dsvm-dock-ambient{background:radial-gradient(58% 68% at 50% 72%,rgba(77,107,254,.28),transparent 76%);}',
        '[data-dsvm-phase="muted"] .dsvm-dock-ambient{background:radial-gradient(50% 60% at 50% 72%,rgba(148,163,184,.12),transparent 76%);opacity:.25;}',
        '[data-dsvm-phase="error"] .dsvm-dock-ambient{background:radial-gradient(54% 66% at 50% 72%,rgba(239,68,68,.24),transparent 76%);}',

        /* Docked Live Voice Panel — Monochrome White + DeepSeek Blue glass card */
        '.dsvm-dock-wrap{box-sizing:border-box;flex:none;position:relative;z-index:2;width:calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px));max-width:var(--dsh-composer-card-max-width,912px);margin:0 auto 4px;padding:0;--dsvm-glow:0.26;--dsvm-energy:0;--dsvm-scale:1;animation:dsvmDockIn .2s cubic-bezier(.2,.8,.2,1);}',
        '@keyframes dsvmDockIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}',
        '.dsvm-dock-panel{position:relative;isolation:isolate;overflow:hidden;width:100%;min-height:136px;box-sizing:border-box;border-radius:var(--dsw-radius-lg,18px);padding:12px 16px 18px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary,#e8eaed);box-shadow:0 8px 28px rgba(0,0,0,.16);}',
        '.dsvm-dock-panel::before{content:"";position:absolute;inset:0;z-index:-2;border-radius:inherit;background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 96%,transparent) 0%,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 78%,transparent) 48%,color-mix(in srgb,var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2,#2c2c2e)) 30%,transparent) 100%);backdrop-filter:var(--dsw-menu-backdrop-filter,blur(18px));pointer-events:none;}',
        '.dsvm-dock-panel::after{content:"";position:absolute;inset:0;z-index:1;border:0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));border-radius:inherit;pointer-events:none;}',

        /* Directional background light beam:
           User speaking (listening) => WHITE beam shifted LEFT, scaling with mic volume
           AI speaking (speaking)    => DeepSeek BLUE beam shifted RIGHT, scaling with TTS volume */
        '.dsvm-aurora,.dsvm-aurora-2{position:absolute;inset:-10% -12% -34%;z-index:-1;pointer-events:none;border-radius:inherit;filter:blur(32px);will-change:transform,opacity;transition:background .8s ease,opacity .22s ease;}',
        '.dsvm-dots-canvas{position:absolute;inset:0;width:100%;height:100%;z-index:1;pointer-events:none;border-radius:inherit;display:block;}',
        '.dsvm-aurora{opacity:calc(var(--dsvm-glow,0.26)*0.68);transform:scale(var(--dsvm-scale,1));}',
        '.dsvm-aurora-2{opacity:calc(var(--dsvm-glow,0.26)*0.38);transform:scale(var(--dsvm-scale,1));}',

        /* Dark theme: crisp white glow LEFT for user, DeepSeek blue glow RIGHT for AI (ultra-slow idle drift) */
        'body[data-ds-dark-theme] [data-dsvm-phase="listening"] .dsvm-aurora{background:radial-gradient(54% 78% at 18% 92%,rgba(255,255,255,.52),rgba(226,232,240,.22) 45%,transparent 76%);animation:dsvmBeamLeft 15s ease-in-out infinite alternate;}',
        'body[data-ds-dark-theme] [data-dsvm-phase="listening"] .dsvm-aurora-2{background:radial-gradient(46% 62% at 30% 95%,rgba(255,255,255,.26),rgba(77,107,254,.10) 55%,transparent 78%);animation:dsvmBeamLeft 19s ease-in-out infinite alternate-reverse;}',
        /* Light theme: soft cool mist/slate beam LEFT for user so it stays visible on white */
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="listening"] .dsvm-aurora{background:radial-gradient(54% 78% at 18% 92%,rgba(148,163,184,.40),rgba(203,213,225,.24) 48%,transparent 78%);animation:dsvmBeamLeft 15s ease-in-out infinite alternate;}',
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="listening"] .dsvm-aurora-2{background:radial-gradient(42% 60% at 28% 95%,rgba(77,107,254,.16),transparent 76%);animation:dsvmBeamLeft 19s ease-in-out infinite alternate-reverse;}',

        /* AI speaking: signature DeepSeek blue shifted RIGHT on both themes */
        '[data-dsvm-phase="speaking"] .dsvm-aurora{background:radial-gradient(56% 80% at 82% 92%,color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 72%,transparent),color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 28%,transparent) 48%,transparent 78%);animation:dsvmBeamRight 14s ease-in-out infinite alternate;}',
        '[data-dsvm-phase="speaking"] .dsvm-aurora-2{background:radial-gradient(44% 66% at 68% 95%,rgba(147,197,253,.38),color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 18%,transparent) 52%,transparent 78%);animation:dsvmBeamRight 18s ease-in-out infinite alternate-reverse;}',

        /* Thinking / Connecting: calm centered white ↔ DeepSeek blue shimmer */
        '[data-dsvm-phase="thinking"] .dsvm-aurora,[data-dsvm-phase="connecting"] .dsvm-aurora{background:radial-gradient(58% 76% at 50% 94%,color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 46%,transparent),transparent 76%);animation:dsvmBeamCenter 16s ease-in-out infinite alternate;}',
        'body[data-ds-dark-theme] [data-dsvm-phase="thinking"] .dsvm-aurora-2,body[data-ds-dark-theme] [data-dsvm-phase="connecting"] .dsvm-aurora-2{background:radial-gradient(44% 64% at 44% 94%,rgba(255,255,255,.22),transparent 74%);animation:dsvmBeamCenter 21s ease-in-out infinite alternate-reverse;}',
        'body:not([data-ds-dark-theme]) [data-dsvm-phase="thinking"] .dsvm-aurora-2,body:not([data-ds-dark-theme]) [data-dsvm-phase="connecting"] .dsvm-aurora-2{background:radial-gradient(44% 64% at 44% 94%,rgba(148,163,184,.24),transparent 74%);animation:dsvmBeamCenter 21s ease-in-out infinite alternate-reverse;}',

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
        '.dsvm-dots-listening .dsvm-dot-p{background:var(--dsw-alias-label-primary,#fff);animation:dsvmDotBounce 2.4s ease-in-out infinite;}',
        '.dsvm-dots-speaking .dsvm-dot-p{background:var(--dsw-alias-state-business-primary,#4d6bfe);animation:dsvmDotBounce 1.7s ease-in-out infinite;}',
        '.dsvm-dots-thinking .dsvm-dot-p,.dsvm-dots-connecting .dsvm-dot-p{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 70%,var(--dsw-alias-label-primary,#fff));animation:dsvmDotBounce 2.2s ease-in-out infinite;}',
        '.dsvm-dots-muted .dsvm-dot-p{background:var(--dsw-alias-label-caption,#81858c);animation:none;}',
        '.dsvm-dots-error .dsvm-dot-p{background:var(--dsw-alias-state-error-primary,#ef4444);animation:none;}',
        '.dsvm-dots .dsvm-dot-p:nth-child(2){animation-delay:.16s;}',
        '.dsvm-dots .dsvm-dot-p:nth-child(3){animation-delay:.32s;}',
        '@keyframes dsvmDotBounce{0%,100%{transform:translateY(0);opacity:.55}50%{transform:translateY(-2px);opacity:1}}',
        '.dsvm-orb{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary,#6b7280);transition:background-color .16s ease;}',
        '.dsvm-orb-connecting,.dsvm-orb-speaking,.dsvm-orb-thinking{background:var(--dsw-alias-state-business-primary,#4d6bfe);animation:dsvmOrbPulse 2.8s ease-in-out infinite;}',
        '.dsvm-orb-listening{background:var(--dsw-alias-label-primary,#fff);animation:dsvmOrbPulse 3.4s ease-in-out infinite;}',
        '.dsvm-orb-muted{background:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-orb-error{background:var(--dsw-alias-state-error-primary,#ef4444);}',
        '@keyframes dsvmOrbPulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.28);opacity:.65}}',
        '.dsvm-status-label{font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;}',
        '.dsvm-timer{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);font-variant-numeric:tabular-nums;white-space:nowrap;}',

        /* Inline controls + clean monochrome End pill */
        '.dsvm-actions{display:flex;align-items:center;gap:6px;flex:none;}',
        '.dsvm-vsep{width:1px;height:18px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.22));margin:0 3px;}',
        '.dsvm-end-pill{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 13px;border:0.5px solid transparent;border-radius:999px;background:#a8383b;color:#ffffff;font-size:12.5px;font-weight:600;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease;}',
        '.dsvm-end-pill:hover{background:#bd4043;border-color:transparent;color:#fff;}',
        '.dsvm-end-pill svg{width:12px;height:12px;flex:none;}',
        '.dsvm-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,#9aa0a6);cursor:pointer;transition:background-color .12s ease,color .12s ease;}',
        '.dsvm-icon-btn:hover{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.24));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-icon-btn-sm{width:22px;height:22px;background:transparent;}',
        '.dsvm-icon-btn-active{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.22));color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-icon-btn-muted{background:#a8383b;color:#ffffff;opacity:1;}',
        '.dsvm-icon-btn-muted:hover{background:#bd4043;color:#ffffff;}',
        '.dsvm-speed-btn{width:auto;min-width:42px;gap:3px;padding:0 8px;font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;}',
        '.dsvm-speed-pop{position:absolute;bottom:calc(100% + 8px);right:48px;z-index:30;width:256px;padding:11px 14px 13px;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-specific-menu,rgba(22,24,30,.95));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px));border:0.5px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));box-shadow:0 12px 32px rgba(0,0,0,.32);display:flex;flex-direction:column;gap:9px;animation:dsvmDockIn .14s cubic-bezier(.2,.8,.2,1);}',
        '.dsvm-speed-title{font-size:12.5px;font-weight:500;line-height:16px;color:var(--dsw-alias-label-secondary,#9aa0a6);}',
        '.dsvm-speed-row{display:flex;align-items:center;gap:12px;}',
        '.dsvm-speed-track{position:relative;flex:1;height:28px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.26));overflow:hidden;display:flex;align-items:center;}',
        '.dsvm-speed-fill{position:absolute;left:0;top:0;bottom:0;border-radius:999px;background:var(--dsw-alias-button-info-fill,#4d6bfe);transition:width .12s ease;pointer-events:none;}',
        '.dsvm-speed-dots{position:relative;z-index:1;width:100%;height:100%;display:flex;align-items:center;justify-content:space-between;padding:0 12px;box-sizing:border-box;pointer-events:none;}',
        '.dsvm-speed-dot{width:4px;height:4px;border-radius:50%;background:rgba(148,163,184,.58);}',
        '.dsvm-speed-dot-on{background:rgba(255,255,255,.82);}',
        '.dsvm-speed-thumb{position:absolute;z-index:2;top:3px;width:22px;height:22px;border-radius:50%;background:#ffffff;box-shadow:0 1px 6px rgba(0,0,0,.32);transform:translateX(-50%);transition:left .12s ease;pointer-events:none;}',
        '.dsvm-speed-range{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer;z-index:3;margin:0;}',
        '.dsvm-speed-val{flex:none;min-width:40px;text-align:right;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e8eaed);font-variant-numeric:tabular-nums;}',
        '.dsvm-btn-interrupt{color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-btn-interrupt:hover{background:color-mix(in srgb,var(--dsw-alias-button-info-fill,#4d6bfe) 18%,transparent);color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-btn-end:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(239,68,68,.15));color:var(--dsw-alias-state-error-primary,#ef4444);}',

        /* Live transcript & Antigravity word-by-word highlighting (monochrome + DeepSeek blue) */
        '.dsvm-caption{flex:1;font-size:14.5px;line-height:22px;padding:6px 2px 12px;max-height:140px;overflow-y:auto;word-break:break-word;font-weight:450;}',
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
        '.dsvm-summary-card{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,rgba(255,255,255,.04)) 80%,transparent);border-radius:10px;}',
        '.dsvm-summary-head{display:flex;align-items:center;gap:6px;}',
        '.dsvm-summary-count{font-size:11px;color:var(--dsw-alias-label-secondary,rgba(160,168,184,.85));}',
        '.dsvm-summary-body{font-size:12.5px;line-height:1.45;color:var(--dsw-alias-label-primary,#fff);white-space:pre-wrap;}',
        '.dsvm-summary-meta{font-size:11px;color:var(--dsw-alias-label-secondary,rgba(160,168,184,.8));}',
        '.dsvm-summary-transcript{max-height:180px;overflow-y:auto;padding-top:4px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12));}',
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
        '.dsvm-chat-call-card{margin:4px 0;padding:10px 12px;border-radius:var(--dsw-radius-md,12px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-specific-menu,rgba(128,128,128,.08));font-family:var(--dsw-font-family,inherit);display:flex;flex-direction:column;gap:6px;transition:border-color .14s ease,background-color .14s ease;}',
        '.dsvm-chat-call-clickable{cursor:pointer;}',
        '.dsvm-chat-call-clickable:hover{border-color:var(--dsw-alias-state-business-primary,#4d6bfe);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}',
        '.dsvm-header-calls-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:transparent;color:var(--dsw-alias-label-secondary,inherit);font-family:var(--dsw-font-family,inherit);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,border-color .14s ease,color .14s ease;}',
        '.dsvm-header-calls-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border-color:var(--dsw-alias-state-business-primary,#4d6bfe);color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-chat-call-head{display:flex;align-items:center;gap:8px;min-width:0;}',
        '.dsvm-chat-call-icon{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-state-business-primary,#4d6bfe);flex:none;}',
        '.dsvm-chat-call-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);flex:none;}',
        '.dsvm-chat-call-meta{font-size:11.5px;color:var(--dsw-alias-label-caption,#81858c);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
        '.dsvm-chat-call-open{flex:none;white-space:nowrap;}',
        '.dsvm-chat-call-body{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);white-space:pre-wrap;word-break:break-word;}',
        '.dsvm-sb-title{display:inline-flex;align-items:center;gap:6px;}',
        '.dsvm-sb-title-icon{display:inline-flex;align-items:center;color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-sb-root{height:100%;overflow:auto;padding:14px 16px 20px;box-sizing:border-box;display:flex;flex-direction:column;gap:12px;font-family:var(--dsw-font-family,inherit);color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-sb-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));}',
        '.dsvm-sb-heading{display:flex;align-items:center;gap:7px;font-size:13.5px;font-weight:600;}',
        '.dsvm-sb-heading-icon{display:inline-flex;color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-sb-actions{display:flex;align-items:center;gap:6px;}',
        '.dsvm-sb-content{display:flex;flex-direction:column;gap:14px;}',
        '.dsvm-sb-meta{display:flex;flex-wrap:wrap;gap:6px;}',
        '.dsvm-sb-chip{font-size:11px;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,inherit);}',
        '.dsvm-sb-section{display:flex;flex-direction:column;gap:8px;}',
        '.dsvm-sb-summary{padding:10px 12px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08));border:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));font-size:13px;line-height:19px;white-space:pre-wrap;word-break:break-word;}',
        '.dsvm-sb-transcript{display:flex;flex-direction:column;gap:8px;}',
        '.dsvm-sb-turn{padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.14));background:var(--dsw-specific-selector,rgba(128,128,128,.06));display:flex;flex-direction:column;gap:3px;}',
        '.dsvm-sb-turn-ai{border-left:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-sb-turn-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;}',
        '.dsvm-sb-turn-role{font-weight:600;color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-sb-turn-ai .dsvm-sb-turn-role{color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-sb-turn-time{color:var(--dsw-alias-label-caption,#81858c);}',
        '.dsvm-sb-turn-text{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);white-space:pre-wrap;word-break:break-word;}',
        '.dsvm-sb-file{font-size:11px;color:var(--dsw-alias-label-caption,#81858c);word-break:break-all;padding-top:4px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.12));}',
        '.dsvm-sb-list{display:flex;flex-direction:column;gap:8px;}',
        '.dsvm-sb-item{text-align:left;width:100%;padding:10px 12px;border-radius:var(--dsw-radius-md,10px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));background:var(--dsw-specific-selector,rgba(128,128,128,.06));color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:5px;transition:background-color .14s ease,border-color .14s ease;}',
        '.dsvm-sb-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));border-color:var(--dsw-alias-state-business-primary,#4d6bfe);}',
        '.dsvm-sb-item-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;}',
        '.dsvm-sb-item-date{font-weight:600;color:var(--dsw-alias-label-primary,inherit);}',
        '.dsvm-sb-item-meta{color:var(--dsw-alias-label-caption,#81858c);flex:none;}',
        '.dsvm-sb-item-summary{font-size:12.5px;line-height:17px;color:var(--dsw-alias-label-secondary,inherit);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;}',
        '.dsvm-sb-empty{font-size:12.5px;color:var(--dsw-alias-label-caption,#81858c);padding:12px 0;}',
        '.dsvm-sb-error{font-size:12px;color:var(--dsw-alias-state-error-primary,#ef4444);padding:8px 10px;border-radius:8px;background:rgba(239,68,68,.1);}',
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

      // Root-level ambient glow overlay (outside composer containing block so it lights the background everywhere)
      slots.inject('shell.overlay', function () {
        return slots.register({
          name: 'shell.overlay',
          id: 'dsh-voice-ambient',
          order: 5,
        }, AmbientGlowOverlay);
      });

      // Off-chat fallback pill (hidden whenever composer dock is mounted)
      slots.inject('shell.overlay', function () {
        return slots.register({
          name: 'shell.overlay',
          id: 'dsh-voice-pill',
          order: 50,
        }, FallbackPill);
      });

      // Chat-pinned voice call summary card (stays permanently in that exact chat's chronological history)
      slots.inject('conversation.chat.commandview', function () {
        return slots.register({
          name: 'conversation.chat.commandview',
          key: 'voice-call',
          inject: function (sessionId) { return { sessionId: sessionId || '' }; },
        }, VoiceCallCommandCard);
      });

      // Compact header button to reopen this chat's voice call summaries in the right sidebar
      slots.inject('conversation.session.header.actions', function () {
        return slots.register({
          name: 'conversation.session.header.actions',
          id: 'dsh-voice-session-calls-btn',
          order: 40,
          inject: function (sessionId) { return { sessionId: sessionId || '' }; },
        }, SessionCallsHeaderButton);
      });

      // Optional native Right Sidebar tab + Start guide entry (session-bound)
      if (typeof ctx.inject === 'function') {
        ctx.inject(['sidebarRight', 'sidebarRightTabs'], function (scope) {
          sidebarRightApi = scope.sidebarRight;
          store.set({ sidebarRightReady: true });
          scope.effect(function () {
            var disposeType = scope.sidebarRightTabs.register({
              id: VOICE_SUMMARY_TAB_ID,
              kind: VOICE_SUMMARY_TAB_KIND,
              multiple: true,
              priority: 'extension',
              title: function () { return 'Итог звонка'; },
              guide: [{
                id: 'calls',
                order: 60,
                title: function () { return 'Сводки звонков'; },
                description: function () { return 'Итоги и транскрипты звонков этого чата'; },
                icon: IconVoiceDoc,
              }],
            });
            return function () {
              if (sidebarRightApi === scope.sidebarRight) {
                sidebarRightApi = null;
                store.set({ sidebarRightReady: false });
              }
              if (typeof disposeType === 'function') disposeType();
            };
          }, 'dsvm: sidebar-right tab type');
          scope.effect(function () {
            return scope.slots.inject('sidebar.right.pane.tab', function () {
              return scope.slots.register({
                name: 'sidebar.right.pane.tab',
                key: VOICE_SUMMARY_TAB_ID,
                inject: function (sessionId) { return { sessionId: sessionId || '' }; },
              }, VoiceSummarySidebarTab);
            });
          }, 'dsvm: sidebar-right tab body');
          scope.effect(function () {
            return scope.slots.inject('sidebar.right.pane.tab.title', function () {
              return scope.slots.register({
                name: 'sidebar.right.pane.tab.title',
                key: VOICE_SUMMARY_TAB_ID,
                inject: function (sessionId) { return { sessionId: sessionId || '' }; },
              }, VoiceSummarySidebarTitle);
            });
          }, 'dsvm: sidebar-right tab title');
        });
      }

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

/*
 * deepseek-voice-mode — orchestrator HOST half (dynamic Cordis plugin).
 *
 * Paste this ENTIRE file into cordis_define's code.host field (it is the body
 * of the function that must `return { inject:[...], apply(ctx){...} }`).
 *
 * Implements PROTOCOL.md §4 ("Orchestrator internals"):
 *   - voice-link helper subprocess (stdio NDJSON control + byte tunnel)
 *   - /__dsh-voice/ws upgrade route: one-time-token check, byte pipe socket<->helper
 *   - package-private RPC surface (voice.*)
 *   - IntentRouter (deterministic commands + low-reasoning LLM fallback)
 *   - ThreadManager (create / message / interrupt / status / summarize / watch)
 *   - SpeakQueue (priority preemption, 1.5s coalescing, cap) + captions ring
 *   - process-wide event wiring, dynamic Tool voice_say, /voice command,
 *     settings namespace 'voice'
 *
 * Sandbox rules honored: plain JS, no module-loading keywords, no TS/JSX; builtins only
 * (ctx, harness, console, btoa, atob, TextEncoder, TextDecoder) plus standard
 * ECMAScript intrinsics (Math, Date, JSON, Map, Set, Uint8Array, DataView,
 * Number, String, Object, Array, Promise ...); timers ONLY via inject:['timer'];
 * every service via ctx.get(name) with undefined checks; every side effect is
 * fiber-owned (ctx.effect / ctx.on / returned disposers). Live DSH objects are
 * never serialized — only scalar leaf fields are read off them.
 *
 * Every uncertain API is marked // VERIFY(<what to confirm>) — see
 * packages/orchestrator/INTEGRATION.md for the mapping to Inspect queries.
 */

return {
  // Static-boot ordering: hold activation until apply-time services exist.
  // Lazy consumers (llm/agents/sessionQuery/subagents/tools/…) stay ctx.get.
  inject: ['timer', 'settings', 'credentials', 'subprocess', 'webServer', 'commands'],
  apply(ctx) {
    /* ================================================================== *
     * 0. Constants
     * ================================================================== */
    var MAGIC = 0x0D510001;               // byte-tunnel record magic (PROTOCOL §3)
    var CONN_IDX = 1;                     // v1: one conn at a time; c1 => tunnel idx 1
    var CONN_NAME = 'c1';
    var TOKEN_TTL_MS = 60000;             // one-time handshake token lifetime
    var COALESCE_WINDOW_MS = 1500;        // SpeakQueue same-priority coalescing
    var SPEAK_CAP = 3;                    // class >= 2 drops when > 3 pending
    var QUEUE_ABS_CAP = 20;               // hard ceiling regardless of priority
    var THROTTLE_MS = 8000;               // event announcement throttle per session
    var CAPTIONS_MAX = 50;
    var ROUTER_TIMEOUT_MS = 8000;         // low-reasoning intent router budget
    var ROUTER_REASONING_EFFORT = 'low';
    var VOICE_AGENT_REASONING_EFFORT = 'low';
    var VOICE_CHAT_TIMEOUT_MS = 12000;     // fast conversational reply budget
    var VOICE_CHAT_OUTPUT_TOKENS = 360;    // keep voice replies short and quick
    var VOICE_CHAT_HISTORY_TURNS = 8;      // last N user/assistant exchanges kept in memory
    var VOICE_CHAT_MAX_INPUT_CHARS = 4000; // guard against pasted documents over voice
    var CARTESIA_VOICES_TTL_MS = 5 * 60 * 1000; // cached Cartesia voice catalog lifetime
    var CARTESIA_VOICES_VERSION = '2026-08-14'; // /voices pagination API version
    var HELPER_READY_TIMEOUT_MS = 5000;
    var REPLY_WATCH_MAX_MS = 20 * 60 * 1000; // absolute lifetime of one reply watch
    var REPLY_MAX_CHARS = 1100;              // spoken reply length cap (TTS)
    // CredentialRef is a branded POSIX env-var NAME (verified dsh-credentials types).
    var REF_KEY = 'GEMINI_API_KEY';
    // The harness Models settings store the Google provider key as
    // GOOGLE_API_KEY. Reuse it when no Gemini-specific override is set.
    var REF_KEY_FALLBACK = 'GOOGLE_API_KEY';
    var UPGRADE_PATH = '/__dsh-voice/ws';
    var VERBS = ['create_thread', 'message_thread', 'status', 'interrupt',
      'summarize', 'speak_only', 'route_current'];

    var enc = new TextEncoder();
    var dec = new TextDecoder();

    /* ================================================================== *
     * 1. Small pure utilities
     * ================================================================== */
    function hasOwn(obj, key) {
      return Object.prototype.hasOwnProperty.call(obj, key);
    }
    function clampInt(v, lo, hi, fallback) {
      if (typeof v !== 'number' || !isFinite(v)) return fallback === undefined ? lo : fallback;
      var n = Math.floor(v);
      if (n < lo) return lo;
      if (n > hi) return hi;
      return n;
    }
    function sink(e) {
      // swallow an error promise so it never becomes an unhandled rejection
    }
    function copyJson(value) {
      // lossless deep copy for plain JSON data only (never live DSH objects)
      return JSON.parse(JSON.stringify(value));
    }
    function hexOf(n) {
      return Math.floor(n).toString(16);
    }
    function makeToken() {
      // crypto-free one-time token (no crypto/performance builtins in the sandbox):
      // Date.now + Math.random + an in-state counter, hex-mixed, padded to 32 chars.
      // // VERIFY(global availability: Math/Date standard ECMAScript intrinsics present in
      // //   the sandbox vm; AbortController/performance/crypto absent — confirmed against
      // //   dsh-cordis-host-runner lib/types/sandbox.js: a fresh vm context + the 7 builtins)
      var parts = hexOf(Date.now()) +
        Math.random().toString(16).slice(2) +
        hexOf(Date.now() % 7919) +
        Math.random().toString(16).slice(2) +
        hexOf(state.tokenSeq++);
      var hex = parts.replace(/[^0-9a-f]/g, '0');
      while (hex.length < 32) hex += '0';
      return hex.slice(0, 32);
    }
    function tokenFromUrl(url) {
      var q = url.indexOf('?');
      if (q < 0) return null;
      var parts = url.slice(q + 1).split('&');
      for (var i = 0; i < parts.length; i++) {
        var eq = parts[i].indexOf('=');
        if (eq > 0 && parts[i].slice(0, eq) === 't') return parts[i].slice(eq + 1);
      }
      return null;
    }
    function splitPath(absolute) {
      // last slash => dir / basename (no path globals in the sandbox)
      var i = absolute.lastIndexOf('/');
      if (i <= 0) return { dir: absolute, base: absolute };
      return { dir: absolute.slice(0, i), base: absolute.slice(i + 1) };
    }
    function installedHelperPath() {
      // Static installs load this CommonJS file from packages/orchestrator.
      // Resolve the bundled helper from that location so clones and release
      // archives work without an author-specific setting.
      if (typeof __dirname === 'string' && __dirname.length) {
        return __dirname + '/../../voice-link/entry.js';
      }
      return '';
    }
    function isLoopbackAddress(value) {
      var address = String(value || '').toLowerCase();
      return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
    }
    function isLoopbackHost(value) {
      var host = String(value || '').toLowerCase();
      return /^localhost(?::[0-9]+)?$/.test(host) ||
        /^127\.0\.0\.1(?::[0-9]+)?$/.test(host) ||
        /^\[::1\](?::[0-9]+)?$/.test(host);
    }
    function isTruthy(v) {
      return v === true;
    }
    function isNonEmptyString(v) {
      return typeof v === 'string' && v.length > 0;
    }
    // Cartesia key: environment first, then the DSH credentials document.
    // Shared by helper spawn and the host-side voice catalog lookup so both
    // paths always use the same credential source.
    function readCartesiaApiKey() {
      try {
        if (typeof process !== 'undefined' && process.env && process.env.CARTESIA_API_KEY) {
          var envKey = String(process.env.CARTESIA_API_KEY).trim();
          if (envKey) return envKey;
        }
      } catch (e) { /* ignore */ }
      try {
        var _fs = require('node:fs');
        var _os = require('node:os');
        var _path = require('node:path');
        var _cp = _path.join(_os.homedir(), '.dsh', '.credentials.yaml');
        if (_fs.existsSync(_cp)) {
          var _ct = _fs.readFileSync(_cp, 'utf8');
          var _m = _ct.match(/^\s*CARTESIA_API_KEY\s*:\s*["']?([^"'\r\n]+)["']?/m);
          if (_m && _m[1]) return _m[1].trim();
        }
      } catch (e) { /* ignore */ }
      return '';
    }

    /* ================================================================== *
     * 2. Byte tunnel framing + stream scanner (PROTOCOL §3)
     * ================================================================== */
    // One binary record: magic(u32 BE) | connIdx(u8) | len(u32 BE) | payload(len)
    function TunnelEncoder() {}
    TunnelEncoder.prototype.record = function (connIdx, payload) {
      var len = payload.length;
      var out = new Uint8Array(9 + len);
      var dv = new DataView(out.buffer);
      dv.setUint32(0, MAGIC, false);
      dv.setUint8(4, connIdx & 0xFF);
      dv.setUint32(5, len, false);
      out.set(payload, 9);
      return out;
    };
    // Scanner for the helper's stdout: JSON lines (first byte '{') alternate with
    // binary records (first 4 bytes == magic). Handles chunking and resync.
    function StreamScanner() {
      this.buf = new Uint8Array(0);
    }
    StreamScanner.prototype.push = function (chunk) {
      var merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
      this.scan();
    };
    StreamScanner.prototype.scan = function () {
      for (;;) {
        if (this.buf.length === 0) return;
        if (this.buf[0] === 0x7B /* '{' */) {
          var nl = -1;
          for (var i = 0; i < this.buf.length; i++) {
            if (this.buf[i] === 0x0A) { nl = i; break; }
          }
          if (nl < 0) return; // wait for the rest of the line
          var line = this.buf.slice(0, nl);
          this.buf = this.buf.slice(nl + 1);
          var text = dec.decode(line);
          var obj = null;
          try { obj = JSON.parse(text); } catch (e) { obj = null; }
          if (obj && this.onControl) this.onControl(obj);
          else if (this.onError) this.onError('bad control line: ' + text.slice(0, 120));
          continue;
        }
        if (this.buf.length < 9) return;
        if (this.buf[0] !== 0x0D || this.buf[1] !== 0x51 || this.buf[2] !== 0x00 || this.buf[3] !== 0x01) {
          if (this.onError) this.onError('tunnel resync: expected magic');
          this.buf = this.buf.slice(1);
          continue;
        }
        var dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
        var connIdx = dv.getUint8(4);
        var len = dv.getUint32(5, false);
        if (len > 64 * 1024 * 1024) {
          if (this.onError) this.onError('tunnel record too large: ' + len);
          this.buf = new Uint8Array(0);
          return;
        }
        if (this.buf.length < 9 + len) return;
        var payload = this.buf.slice(9, 9 + len);
        this.buf = this.buf.slice(9 + len);
        if (this.onRecord) this.onRecord(connIdx, payload);
      }
    };

    /* ================================================================== *
     * 3. FSM (disconnected -> ready -> listening -> thinking -> speaking)
     * ================================================================== */
    var FSM_LEGAL = {
      disconnected: ['ready', 'disconnected'],
      ready: ['listening', 'speaking', 'disconnected'],
      listening: ['thinking', 'disconnected', 'ready', 'speaking'],
      thinking: ['speaking', 'listening', 'disconnected', 'ready'],
      speaking: ['ready', 'listening', 'disconnected', 'thinking'],
    };
    function Fsm() {
      this.phase = 'disconnected';
    }
    Fsm.prototype.transition = function (target, reason) {
      var legal = FSM_LEGAL[this.phase] || [];
      if (legal.indexOf(target) < 0) {
        // illegal transitions are logged, never thrown
        console.log('[voice.orchestrator] fsm: ignored ' + this.phase + ' -> ' + target + (reason ? ' (' + reason + ')' : ''));
        return;
      }
      if (this.phase !== target) console.log('[voice.orchestrator] fsm: ' + this.phase + ' -> ' + target + (reason ? ' (' + reason + ')' : ''));
      this.phase = target;
    };

    /* ================================================================== *
     * 4. Captions ring buffer (last CAPTIONS_MAX, memory only)
     * ================================================================== */
    function Captions() {
      this.items = [];
    }
    Captions.prototype.push = function (level, text) {
      this.items.push({ ts: Date.now(), level: level, text: text });
      if (this.items.length > CAPTIONS_MAX) this.items.shift();
    };
    Captions.prototype.recent = function (n) {
      var k = (typeof n === 'number' && n > 0) ? n : 20;
      return this.items.slice(Math.max(0, this.items.length - k));
    };

    /* ================================================================== *
     * 5. SpeakQueue
     *    priorities: 0 user-reply / 1 lifecycle ack / 2 status / 3 ambient.
     *    Higher priority preempts lower (barge-in via tts.cancel); same class
     *    coalesces within a 1.5s window (freshest text wins); class >= 2 drops
     *    when more than SPEAK_CAP entries are queued; every entry is also
     *    mirrored to the captions ring.
     * ================================================================== */
    function SpeakQueue(state) {
      this.state = state;
      this.pending = [];
      this.active = null;
      this.seq = 0;
      this.lastPeerAck = null; // reserved (helper may echo readiness)
    }
    SpeakQueue.prototype.count = function () {
      return this.pending.length + (this.active ? 1 : 0);
    };
    SpeakQueue.prototype.push = function (text, priority) {
      var st = this.state;
      if (!isNonEmptyString(text)) return false;
      var p = clampInt(priority, 0, 3, 1);
      st.captions.push('tts', text);
      if (!st.voice.enabled) return false;              // recorded, not spoken
      if (st.muted) return false;                        // ditto
      if (p >= 2 && this.count() > SPEAK_CAP) {
        st.captions.push('status', 'announcement dropped (queue full)');
        return false;
      }
      if (this.count() >= QUEUE_ABS_CAP) return false;
      var now = Date.now();
      // preemption: strictly higher priority than the active utterance
      if (this.active && p < this.active.priority) {
        st.tunnel.sendJson({ type: 'tts.cancel', id: this.active.id });
        this.active = null;
        this.pending.unshift({ id: this.mint(), text: text, priority: p, ts: now });
        this.pump();
        return true;
      }
      // coalescing window (same class, active or pending head)
      if (this.active && this.active.priority === p && now - this.active.ts < COALESCE_WINDOW_MS) {
        this.active.text = text;
        this.active.ts = now;
        return true;
      }
      if (this.pending.length && this.pending[0].priority === p && now - this.pending[0].ts < COALESCE_WINDOW_MS) {
        this.pending[0].text = text;
        this.pending[0].ts = now;
        this.pump();
        return true;
      }
      // insert keeping FIFO within the same priority class
      var entry = { id: this.mint(), text: text, priority: p, ts: now };
      var idx = this.pending.length;
      for (var i = 0; i < this.pending.length; i++) {
        if (this.pending[i].priority >= p) { idx = i; break; }
      }
      this.pending.splice(idx, 0, entry);
      this.pump();
      return true;
    };
    SpeakQueue.prototype.mint = function () {
      this.seq += 1;
      return 'q' + this.seq;
    };
    SpeakQueue.prototype.pump = function () {
      var st = this.state;
      // v1 gate: speaking needs an attached browser session (helper TTS peer).
      // // VERIFY(helper accepts host-injected tts.speak frames via tunnel with no
      // //   browser WS peer — W1 contract; without it, announcements wait for a conn)
      if (!st.conn || !st.helper.ready) return;
      if (this.active) return;
      if (this.pending.length === 0) return;
      var entry = this.pending.shift();
      this.active = entry;
      st.fsm.transition('speaking', 'queue');
      st.tunnel.sendJson({ type: 'tts.speak', id: entry.id, text: entry.text, priority: entry.priority });
    };
    // terminal signals observed on the helper->host tunnel (tts.audio done /
    // tts.canceled / tts-scoped error) for the active utterance
    SpeakQueue.prototype.finish = function (id) {
      if (this.active && this.active.id === id) {
        this.active = null;
        this.state.fsm.transition((this.state.listening || this.state.liveMode) ? 'listening' : 'ready', 'tts-end');
        this.pump();
      }
    };
    SpeakQueue.prototype.cancelAll = function () {
      this.pending.length = 0;
      if (this.active) {
        var activeId = this.active.id;
        this.active = null;
        this.state.tunnel.sendJson({ type: 'tts.cancel', id: activeId });
      }
    };

    /* ================================================================== *
     * 6. ThreadManager
     * ================================================================== */
    function ThreadManager(state) {
      this.state = state;
      this.registry = new Map(); // sessionId -> {title, status, lastActivity, watching}
      this.handles = new Map();  // sessionId -> AgentHandle (voice-created only)
      this.lastSpoke = new Map();// sessionId -> {kind -> ts} announcement throttle
      this.seq = 0;
    }
    ThreadManager.prototype.mintSessionId = function () {
      this.seq += 1;
      return 'voice-' + Date.now().toString(36) + '-' + hexOf(this.seq) + hexOf(Math.floor(Math.random() * 4096));
    };
    ThreadManager.prototype.mintMessageId = function () {
      this.seq += 1;
      return 'vmsg-' + Date.now().toString(36) + '-' + hexOf(this.seq);
    };
    ThreadManager.prototype.makeUserMessage = function (text) {
      return {
        id: this.mintMessageId(),
        role: 'user',
        content: [{ type: 'text', text: text }],
        // DSH session format v4 rejects retired { kind: 'plugin', plugin }
        // wrappers; producer-owned kinds use the canonical "plugin:<name>" form.
        source: { kind: 'plugin:voice' },
      };
    };
    ThreadManager.prototype.isLive = function (id) {
      var agentsSvc = this.state.svc.agents;
      if (agentsSvc) {
        try {
          var a = agentsSvc.get(id);
          return a !== undefined && a !== null;
        } catch (e) { return false; }
      }
      return this.handles.has(id);
    };
    ThreadManager.prototype.touch = function (id, patch) {
      var e = this.registry.get(id);
      if (!e) return;
      if (patch && patch.status !== undefined) e.status = patch.status;
      if (patch && patch.title !== undefined) e.title = patch.title;
      if (patch && patch.watching !== undefined) e.watching = patch.watching;
      e.lastActivity = Date.now();
    };
    // --- reply-to-speech (conversation mode) ---
    // Every voice-sent message arms a reply watch on the target session. The
    // watch only starts accumulating once the EXACT message we sent is claimed
    // into a turn ('agent/inbox/claimed' with message.id match): without that
    // gate, a question spoken while the agent is already mid-turn would pull
    // the current turn's text as its "answer". After claim, assistant/message
    // texts accumulate; when the agent goes idle the last non-empty text is
    // spoken at priority 0 (user reply), preempting acks. route_current
    // targets speak bare; other threads get an "On ..." prefix. A hard
    // lifetime caps stale watches (masked by ctx.timeout).
    ThreadManager.prototype.armReply = function (id, msgId) {
      var st = this.state;
      var w = st.replyWatch.get(id);
      if (!w) {
        w = { texts: [], armedAt: Date.now(), msgId: msgId, msgIds: isNonEmptyString(msgId) ? [msgId] : [], claimed: false };
        st.replyWatch.set(id, w);
      } else {
        // Keep an already-claimed turn alive when a follow-up voice message arrives
        // mid-turn instead of silently wiping accumulated reply text.
        if (!w.claimed) w.texts = [];
        w.armedAt = Date.now();
        if (!Array.isArray(w.msgIds)) w.msgIds = isNonEmptyString(w.msgId) ? [w.msgId] : [];
        if (isNonEmptyString(msgId) && w.msgIds.indexOf(msgId) < 0) w.msgIds.push(msgId);
      }
      if (isNonEmptyString(msgId)) w.msgId = msgId;
      var armed = w.armedAt;
      ctx.timeout(REPLY_WATCH_MAX_MS).then(function () {
        var cur = st.replyWatch.get(id);
        if (cur && cur.armedAt === armed) {
          st.replyWatch.delete(id);
          releaseThinking(st, id, 'reply-timeout');
        }
      }, function () { /* never rejects */ });
      return w;
    };
    // claim gate: the message entered a turn — from here on, assistant text
    // belongs to the reply we are waiting for
    ThreadManager.prototype.claimReply = function (id, msgId) {
      var w = this.state.replyWatch.get(id);
      if (!w || w.claimed) return;
      var known = Array.isArray(w.msgIds) ? w.msgIds : [];
      if (w.msgId && msgId && msgId !== w.msgId && known.indexOf(msgId) < 0) return;
      w.claimed = true;
      w.texts = [];
    };
    ThreadManager.prototype.claimReplyByMessageId = function (msgId) {
      if (!isNonEmptyString(msgId)) return;
      for (var entry of this.state.replyWatch) {
        var w = entry[1];
        if (!w || w.claimed) continue;
        var known = Array.isArray(w.msgIds) ? w.msgIds : [];
        if (w.msgId === msgId || known.indexOf(msgId) >= 0) {
          w.claimed = true;
          w.texts = [];
          return;
        }
      }
    };
    ThreadManager.prototype.touchReply = function (id, ev) {
      var st = this.state;
      var w = st.replyWatch.get(id);
      if (!w || !ev || typeof ev.type !== 'string') return;
      // Track lightweight live progress (step/tool) so the dock doesn't show a
      // static "Формулирую ответ…" during long agentic tool loops.
      if (ev.type === 'tool/call') {
        var tdata = ev.data || {};
        var tname = typeof tdata.name === 'string' && tdata.name.length ? tdata.name : '';
        var tstep = typeof tdata.step === 'number' ? tdata.step : (st.agentProgress && st.agentProgress.step || 0);
        st.agentProgress = {
          sessionId: id,
          step: tstep,
          tool: tname,
          text: tname ? ('Вызываю инструмент: ' + tname) : 'Выполняю инструмент…',
          busy: true,
          updatedAt: Date.now(),
        };
        return;
      }
      if (ev.type === 'step/start') {
        var sdata = ev.data || {};
        var snum = typeof sdata.step === 'number' ? sdata.step : ((st.agentProgress && st.agentProgress.step || 0) + 1);
        st.agentProgress = {
          sessionId: id,
          step: snum,
          tool: '',
          text: 'Выполняю шаг ' + snum + '…',
          busy: true,
          updatedAt: Date.now(),
        };
        return;
      }
      // Authoritative claim gate via session/event: DSH 0.3's agent/inbox/claimed
      // omits `payload.agent`, so also confirm claim when our user/message lands
      // in the durable session log. Note: in DSH v4 session events, `user/message`
      // puts `{id, role, content, source}` directly in `ev.data` (not `ev.data.message`).
      if (!w.claimed && ev.type === 'user/message') {
        var udata = ev.data;
        var umsg = (udata && udata.message) ? udata.message : udata;
        var umid = umsg && typeof umsg.id === 'string' ? umsg.id : '';
        var usrc = umsg && umsg.source && umsg.source.kind;
        var known = Array.isArray(w.msgIds) ? w.msgIds : [];
        if ((w.msgId && umid === w.msgId) || known.indexOf(umid) >= 0 || usrc === 'plugin:voice') {
          w.claimed = true;
          w.texts = [];
        }
        return;
      }
      if (!w.claimed) return;
      if (ev.type === 'assistant/message') {
        var t = assistantTextOf(ev);
        if (isNonEmptyString(t)) {
          w.texts.push(t);
          st.agentProgress = {
            sessionId: id,
            step: (ev.data && typeof ev.data.step === 'number') ? ev.data.step : (st.agentProgress && st.agentProgress.step || 0),
            tool: '',
            text: 'Готовлю ответ…',
            busy: true,
            updatedAt: Date.now(),
          };
        } else if (ev.data && typeof ev.data.step === 'number') {
          st.agentProgress = {
            sessionId: id,
            step: ev.data.step,
            tool: st.agentProgress && st.agentProgress.tool || '',
            text: 'Размышляю (шаг ' + ev.data.step + ')…',
            busy: true,
            updatedAt: Date.now(),
          };
        }
      }
    };
    function releaseThinking(st, id, reason) {
      if (st.agentProgress && (!id || st.agentProgress.sessionId === id)) {
        st.agentProgress = null;
      }
      if (st.fsm && st.fsm.phase === 'thinking') {
        st.fsm.transition((st.listening || st.liveMode) ? 'listening' : (st.conn ? 'ready' : 'disconnected'), reason || 'thinking-done');
      }
    }
    ThreadManager.prototype.clearReply = function (id) {
      this.state.replyWatch.delete(id);
    };
    // Collect the watch's last non-empty assistant text and speak it back.
    // Long or technical replies are summarized into 1-3 short, human phrases
    // so the user hears a natural conclusion instead of hashes, paths and lists.
    // Returns true when an utterance was queued (or summarization is in flight).
    ThreadManager.prototype.speakReply = function (id) {
      var st = this.state;
      var w = st.replyWatch.get(id);
      if (!w) return false;
      if (!w.claimed) return false; // message not consumed yet: keep the watch for the next idle
      st.replyWatch.delete(id);
      if (st.agentProgress && st.agentProgress.sessionId === id) st.agentProgress = null;
      var rawText = null;
      for (var i = w.texts.length - 1; i >= 0; i--) {
        if (isNonEmptyString(w.texts[i])) { rawText = w.texts[i]; break; }
      }
      if (!rawText) return false;
      var text = sanitizeSpeech(rawText);
      if (!text) return false;
      // stale low-priority acks pushed since the watch armed would play AFTER
      // the answer (priority insert order) — drop them ("Got it." is moot once
      // the real reply speaks, and it preempts any active ack anyway)
      var pending = st.queue.pending;
      for (var j = pending.length - 1; j >= 0; j--) {
        if (pending[j].priority >= 1 && pending[j].ts >= w.armedAt) pending.splice(j, 1);
      }
      // suppress the immediately-following "Thread ... is idle" announce
      this.lastSpoke.set(id, { status: Date.now(), end: Date.now(), error: Date.now(), goal: Date.now() });
      var prefix = (st.conversationId === id) ? '' : ('По задаче «' + threadName(st, id) + '»: ');
      if (st.liveMode && st.voiceChat && typeof st.voiceChat.summarizeForSpeech === 'function' && needsSpeechSummary(rawText)) {
        st.chatProgress = { text: 'Подвожу итог…', startedAt: Date.now() };
        st.voiceChat.summarizeForSpeech(rawText).then(function (summary) {
          st.chatProgress = null;
          var spokenSummary = sanitizeSpeech(summary) || compactSpeechFallback(rawText);
          if (!spokenSummary) { releaseThinking(st, id, 'summary-empty'); return; }
          var ok = st.queue.push(prefix + spokenSummary, 0);
          if (ok) {
            st.voiceChat.remember('assistant', spokenSummary);
            recordCallEntry(st, 'assistant', spokenSummary, 'voice');
          } else {
            releaseThinking(st, id, 'summary-unspoken');
          }
        }, function () {
          st.chatProgress = null;
          var fallback = compactSpeechFallback(rawText);
          if (!fallback || !st.queue.push(prefix + fallback, 0)) {
            releaseThinking(st, id, 'summary-failed');
          }
        });
        return true;
      }
      var spoken = prefix + text;
      var queued = st.queue.push(spoken, 0);
      if (queued && st.liveMode && st.voiceChat) {
        st.voiceChat.remember('assistant', text);
      }
      if (queued && st.liveMode) {
        recordCallEntry(st, 'assistant', text, 'voice');
      }
      return queued;
    };
    // THE single agent-create call site (PROTOCOL §4 create_thread).
    // // VERIFY(agentLoop.createAgent options + ownerCtx) — verified against
    // //   dsh-agent/lib/types/index.d.ts CreateAgentOptions: { sessionId (needs a
    // //   value), meta?: {cwd,parentSession,seedLength,origin,delegationDepth,
    // //   agentPreset}, seed?: SessionEvent[], agentOptions?: {provider,model,
    // //   maxTokens}, signal?, setup? }. ownerCtx must be a REAL cordis context:
    // //   dsh-agent-loop reads ownerCtx.fiber / ownerCtx.agents / ownerCtx.on /
    // //   ownerCtx.effect, all withheld or undeclared on the sandbox ctx façade.
    // //   That is why the primary path is ctx.get('agents').create(options): the
    // //   AgentRegistry builds the real ownerCtx (this.ctx) and Reflect.applies the
    // //   SAME loop factory createAgent(ownerCtx, options) internally.
    // //   Inspect: Service.listService agentLoop + agents.
    function createAgentOnce(state, options) {
      var agentsSvc = state.svc.agents;
      if (agentsSvc) return agentsSvc.create(options);
      var agentLoop = state.svc.agentLoop;
      if (agentLoop) return agentLoop.createAgent(ctx, options); // facade-for-ownerCtx: expected to fail; kept for parity only
      return Promise.reject(new Error('no agent factory service'));
    }
    ThreadManager.prototype.create = function (title, text) {
      var self = this;
      var st = this.state;
      var hasFactory = !!(st.svc.agents || st.svc.agentLoop);
      if (!hasFactory) return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'agent factory unavailable' });
      var id = this.mintSessionId();
      var model = currentModel(st.svc); // {provider, model} or {}
      var t = isNonEmptyString(title) ? title : defaultTitle(text);
      st.fsm.transition('thinking', 'create_thread');
      // The deployment persona references {{cwd}}; agents created without it
      // assemble in _no-cwd/ and every turn dies with "prompt variable
      // \"{{cwd}}\" has no value" (verified in the live session log). Prefer the
      // user's newest real session cwd (refreshed corpus), else the sandbox
      // workspaceRoot.
      var cwd = (typeof this.defaultCwd === 'string' && this.defaultCwd.length) ? this.defaultCwd : null;
      if (!cwd) {
        try {
          var sp = st.svc.sandboxPolicy;
          if (sp && typeof sp.workspaceRoot === 'string' && sp.workspaceRoot.length) cwd = sp.workspaceRoot;
        } catch (e) { /* fall back to omitting meta (pre-fix behavior) */ }
      }
      var options = {
        sessionId: id,
        agentOptions: model,
        // Join the user's agent preset so the agent actually sees its tools/
        // prompt/skills: recording meta.agentPreset alone leaves the agent on
        // the "empty global layer" (only process-wide tools like voice_say);
        // the preset must be MOUNTED on the agent ctx at factory setup
        // (pattern: dsh-host-apiproxy createAgent setup hook).
        setup: null,
      };
      var ap = st.svc.agentPresets;
      if (ap && typeof ap.mount === 'function') {
        // Mount the DEPLOYMENT DEFAULT preset (undefined id — exactly what the
        // web GUI does for normal sessions). setup MUST await the mount: the
        // harness publishes the agent (and the model assembles its tool list)
        // only after every setup await settles — a fire-and-forget mount lands
        // after step 1 already saw the empty global layer (only voice_say).
        // Keep the function async and RETURN NOTHING: a returned mount result
        // carries a non-callable .commit -> "(intermediate value)?.commit is
        // not a function".
        options.setup = async function (agentCtx) {
          try {
            var preset = await ap.mount(agentCtx, undefined);
            st.captions.push('status', 'voice preset joined: ' + String(preset && preset.id));
            // Voice-created agents do not pass reasoning through AgentOptions.
            // Pin the scoped request after the preset/default-model waterfall
            // resolves: reasoning-only models (including ox-alpha-free) reject
            // the deployment's inherited "off" value before producing a token.
            agentCtx.on('agent/request', async function (_payload, next) {
              var request = await next();
              return Object.assign({}, request, { reasoningEffort: VOICE_AGENT_REASONING_EFFORT });
            });
          } catch (e) {
            st.captions.push('error', 'voice preset mount failed: ' + String(e && e.message || e));
          }
        };
      }
      if (cwd) {
        var meta = { cwd: cwd };
        if (typeof this.defaultPreset === 'string' && this.defaultPreset.length) meta.agentPreset = this.defaultPreset;
        options.meta = meta;
      }
      return createAgentOnce(st, options).then(function (handle) {
        self.handles.set(id, handle);
        self.registry.set(id, { title: t, status: 'running', lastActivity: Date.now(), watching: true });
        st.captions.push('status', 'thread started: ' + t);
        if (!st.liveMode) st.queue.push('Thread "' + t + '" started', 1);
        if (isNonEmptyString(text)) {
          // auto-send the initial message (wake) — user/plugin message shape
          // // VERIFY(agent.send UserMessage accepted by the loop; MessageId/InboxTarget
          // //   are runtime strings) — verified dsh-agent runtime-types Agent.send +
          // //   dsh-llm message.d.ts UserMessage {id,role,content,source}
          var wake = self.makeUserMessage(text);
          var live = liveAgent(st.svc, id);
          if (live) { live.send(wake, 'next-step', true); }
          else if (handle && handle.agent && handle.agent.send) { handle.agent.send(wake, 'next-step', true); }
          self.armReply(id, wake.id);
        }
        return { ok: true, id: id, title: t };
      }).catch(function (err) {
        self.registry.delete(id);
        st.captions.push('error', 'thread creation failed');
        return { ok: false, code: 'create_failed', message: String(err && err.message || err) };
      });
    };
    ThreadManager.prototype.message = function (id, text) {
      var st = this.state;
      if (!isNonEmptyString(text)) return Promise.resolve({ ok: false, code: 'bad_args', message: 'text expected' });
      var agent = liveAgent(st.svc, id);
      if (!agent) return Promise.resolve({ ok: false, code: 'no_such_thread', message: 'no live thread ' + id });
      try {
        var wake = this.makeUserMessage(text);
        agent.send(wake, 'next-step', true);
        this.touch(id, { watching: true });
        this.armReply(id, wake.id);
        if (!st.liveMode) st.queue.push('Got it.', 1);
        return Promise.resolve({ ok: true, id: id });
      } catch (err) {
        return Promise.resolve({ ok: false, code: 'delivery_failed', message: String(err && err.message || err) });
      }
    };
    ThreadManager.prototype.interrupt = function (id) {
      var st = this.state;
      var agent = liveAgent(st.svc, id);
      if (agent) {
        // // VERIFY(agent.cancel cause {kind:'user'} semantics for a human-requested
        // //   interrupt; keepInbox preserves pending work) — verified AgentCancelCause
        // //   {kind:'user'} in dsh-session types + Agent.cancel in dsh-agent runtime-types
        try { agent.cancel({ kind: 'user' }, { keepInbox: true }); }
        catch (err) { return Promise.resolve({ ok: false, code: 'interrupt_failed', message: String(err && err.message || err) }); }
        this.touch(id, { watching: true });
        this.clearReply(id);
        st.queue.push('Stopping that thread.', 1);
        return Promise.resolve({ ok: true, id: id });
      }
      var subagents = st.svc.subagents;
      if (subagents) {
        // // VERIFY(subagents.interrupt(targetSessionId, authority) for non-live
        // //   sessions; authority {kind:'user',parentSessionId} — the orchestrator has
        // //   no live parent Agent, so the voice session id stands in) — verified
        // //   dsh-subagent continuation.d.ts SubagentInterruptAuthority
        try {
          subagents.interrupt(id, { kind: 'user', parentSessionId: id });
          return Promise.resolve({ ok: true, id: id });
        } catch (err) {
          return Promise.resolve({ ok: false, code: 'interrupt_failed', message: String(err && err.message || err) });
        }
      }
      return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'agents/subagents unavailable' });
    };
    ThreadManager.prototype.summarize = function (id) {
      var st = this.state;
      var sq = st.svc.sessionQuery;
      if (!sq) return Promise.resolve({ ok: false, code: 'service_unavailable', message: 'sessionQuery unavailable' });
      return sq.readSession(id).then(function (snap) {
        var text = foldSessionText(snap);
        if (!text) { st.queue.push('That thread has nothing new yet.', 1); return { ok: true, text: '' }; }
        st.queue.push(text, 1);
        return { ok: true, text: text.slice(0, 400) };
      }).catch(function (err) {
        return { ok: false, code: 'read_failed', message: String(err && err.message || err) };
      });
    };
    // Rebuild/refresh the registry from the live corpus (lazy; after a restart).
    // // VERIFY(sessionQuery.listSessions/readTitleSnapshots/readSession shapes) —
    // //   verified dsh-session-query types: SessionRecord{header{id,createdAt}},
    // //   SessionTitleObservationResult{status:'fulfilled', value:{title:{title}}},
    // //   SessionLogSnapshot{session, events}
    ThreadManager.prototype.refresh = function () {
      var self = this;
      var st = this.state;
      var sq = st.svc.sessionQuery;
      if (!sq) return Promise.resolve(false);
      return sq.listSessions().then(function (records) {
        // Track the newest REAL session's cwd as the deployment default for
        // voice-created agents (idempotent; `create` prefers it so threads
        // land in the user's working folder, not the sandbox root).
        var newestTs = 0;
        var recordsArr2 = records || [];
        for (var rr = 0; rr < recordsArr2.length; rr++) {
          var hd = recordsArr2[rr] && recordsArr2[rr].header;
          if (!hd || typeof hd.id !== 'string' || hd.id.indexOf('voice-') === 0) continue;
          var ts = typeof hd.createdAt === 'number' ? hd.createdAt : 0;
          if (ts < newestTs) continue;
          newestTs = ts;
          if (typeof hd.cwd === 'string' && hd.cwd.length) self.defaultCwd = hd.cwd;
          // real sessions carry the deployment preset (e.g. "cordis"); without
          // it voice agents get a bare tool surface (only voice_say — no shell/
          // file tools) and cannot do real work.
          if (typeof hd.agentPreset === 'string' && hd.agentPreset.length) self.defaultPreset = hd.agentPreset;
        }
        var statusById = new Map();
        var agentsSvc = st.svc.agents;
        if (agentsSvc) {
          try {
            var list = agentsSvc.list() || [];
            for (var i = 0; i < list.length; i++) {
              var a = list[i];
              if (a && typeof a.id === 'string') {
                statusById.set(a.id, a.status === 'running' ? 'running' : (a.status === 'idle' ? 'idle' : 'unknown'));
              }
            }
          } catch (e) { /* registry read glitch: keep going */ }
        }
        var ids = [];
        var recordsArr = records || [];
        for (var j = 0; j < recordsArr.length; j++) {
          var h = recordsArr[j] && recordsArr[j].header;
          if (!h || typeof h.id !== 'string') continue;
          if (!self.registry.has(h.id)) {
            self.registry.set(h.id, {
              title: '',
              status: statusById.get(h.id) || 'unknown',
              lastActivity: typeof h.createdAt === 'number' ? h.createdAt : 0,
              watching: false,
            });
          }
          ids.push(h.id);
        }
        if (ids.length && sq.readTitleSnapshots) {
          return sq.readTitleSnapshots(ids).then(function (obs) {
            var arr = obs || [];
            for (var k = 0; k < arr.length; k++) {
              var o = arr[k];
              if (!o || o.status !== 'fulfilled' || typeof o.sessionId !== 'string') continue;
              var title = '';
              if (o.value && o.value.title && typeof o.value.title.title === 'string') title = o.value.title.title;
              var e = self.registry.get(o.sessionId);
              if (e && title) e.title = title;
            }
            for (var pair of statusById) {
              var e2 = self.registry.get(pair[0]);
              if (e2) e2.status = pair[1];
            }
            return true;
          });
        }
        for (var pair2 of statusById) {
          var e3 = self.registry.get(pair2[0]);
          if (e3) e3.status = pair2[1];
        }
        return true;
      }).catch(function () { return false; });
    };
    ThreadManager.prototype.rows = function () {
      var out = [];
      for (var entry of this.registry) {
        var e = entry[1];
        out.push({ id: entry[0], title: e.title, status: e.status, lastActivity: e.lastActivity, watching: e.watching });
      }
      out.sort(function (x, y) { return y.lastActivity - x.lastActivity; });
      return out;
    };
    // Most recent live thread with an actual title (route_current default target).
    // Auto-resumed brand-new "untitled" sessions often have no model selection and
    // immediately emit agent/error when addressed; fall back to them only when no
    // titled live thread exists.
    ThreadManager.prototype.current = function () {
      var rows = this.rows();
      for (var i = 0; i < rows.length; i++) {
        if (this.isLive(rows[i].id) && isNonEmptyString(rows[i].title)) return rows[i];
      }
      for (var j = 0; j < rows.length; j++) {
        if (this.isLive(rows[j].id)) return rows[j];
      }
      return rows.length ? rows[0] : null;
    };
    ThreadManager.prototype.watching = function (id) {
      var e = this.registry.get(id);
      return !!e && e.watching === true;
    };
    ThreadManager.prototype.announce = function (id, kind, text) {
      // process-wide event announcements: priority 2, throttled >= 8s per session.
      // Never speak background thread chatter during an active live call (burns
      // Gemini TTS quota and reads status boilerplate instead of the real reply).
      var st = this.state;
      if (!this.watching(id)) return false;
      if (st.liveMode) {
        st.captions.push('status', text);
        return false;
      }
      if (!st.voice.enabled || st.muted || !st.voice.autoSpeakReports) return false;
      var now = Date.now();
      var last = this.lastSpoke.get(id) || {};
      if (typeof last[kind] === 'number' && now - last[kind] < THROTTLE_MS) return false;
      last[kind] = now;
      this.lastSpoke.set(id, last);
      st.queue.push(text, 2);
      return true;
    };
    ThreadManager.prototype.statusSummary = function () {
      var rows = this.rows();
      var running = 0, idle = 0;
      var titled = [];
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].status === 'running') running++;
        else if (rows[i].status === 'idle') idle++;
        if (isNonEmptyString(rows[i].title) && rows[i].title.indexOf('session-') !== 0 && titled.length < 3) {
          titled.push('«' + rows[i].title + '»');
        }
      }
      if (rows.length === 0) return 'Активных чатов пока нет.';
      var parts = [];
      if (running) parts.push('выполняется ' + running);
      if (idle) parts.push('в ожидании ' + idle);
      var summary = 'Всего чатов: ' + rows.length + (parts.length ? ' (' + parts.join(', ') + ')' : '') + '.';
      if (titled.length) summary += ' Последние: ' + titled.join(', ') + '.';
      return summary.slice(0, 400);
    };

    /* ================================================================== *
     * 7. IntentRouter (deterministic commands + bounded LLM fallback)
     * ================================================================== */
    var ROUTER_SYSTEM =
      'You route a spoken request spoken to a coding-assistant harness into one verb. ' +
      'Answer ONLY with one JSON object, no prose, no markdown fences:\n' +
      '{"verb":"create_thread|message_thread|status|interrupt|summarize|speak_only|route_current","threadTitle?":"string","text?":"string"}\n' +
      'Rules: creating work => create_thread (threadTitle = short title, text = the full request). ' +
      'Adding to an existing thread => message_thread (text = the message). ' +
      'Asking what is happening => status. Stopping work => interrupt. ' +
      'Summarizing a thread => summarize (threadTitle = optional thread id). ' +
      'Pure speech with no action => speak_only (text = what to say). ' +
      'Conversational chatter, questions or replies to the assistant => route_current. ' +
      'Anything uncertain => route_current (text = the raw request).';
    // // VERIFY(llm.stream GenerateOptions) — verified dsh-llm types: {provider,model,
    // //   purpose?, reasoningEffort?, messages, system?, temperature?, maxTokens?,
    // //   stop?, signal?}; chunks are
    // //   text-delta / finish. A timeout abandons reading; no AbortSignal exists in
    // //   the sandbox, so the 8s budget is enforced by racing ctx.timeout(8000).
    // //   Inspect: Service.listService llm + agentDefaultModel.currentSelection.
    function currentModel(svc) {
      var adm = svc.agentDefaultModel;
      if (!adm) return {};
      try {
        var sel = adm.currentSelection();
        if (sel && isNonEmptyString(sel.provider) && isNonEmptyString(sel.model)) {
          return { provider: sel.provider, model: sel.model };
        }
      } catch (e) { /* fall through */ }
      return {};
    }
    function collectStream(stream) {
      var text = '';
      var done = false;
      return Promise.resolve().then(function () {
        var iter = stream[Symbol.asyncIterator] ? stream[Symbol.asyncIterator]() : stream;
        function step() {
          return iter.next().then(function (r) {
            if (r.done) return;
            var chunk = r.value;
            if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
            if (chunk && chunk.type === 'finish') { done = true; return; }
            return step();
          });
        }
        return step();
      }).then(function () { return text; });
    }
    function parseRouterJson(raw) {
      if (!isNonEmptyString(raw)) return null;
      var cleaned = raw.trim();
      // strip markdown fences if the model wrapped the object
      var m = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (m) cleaned = m[1].trim();
      var start = cleaned.indexOf('{');
      var end = cleaned.lastIndexOf('}');
      if (start < 0 || end < start) return null;
      var obj = null;
      try { obj = JSON.parse(cleaned.slice(start, end + 1)); } catch (e) { return null; }
      if (!obj || typeof obj !== 'object' || VERBS.indexOf(obj.verb) < 0) return null;
      return {
        verb: obj.verb,
        threadTitle: isNonEmptyString(obj.threadTitle) ? obj.threadTitle : undefined,
        text: isNonEmptyString(obj.text) ? obj.text : undefined,
      };
    }
    /* VOICE_CHAT_CORE_START */
    // The fast voice layer never exposes tools to the LLM. It asks the model for
    // one of two JSON shapes: an immediate conversational answer, or a handoff
    // to the full working agent with a short acknowledgment to speak right away.
    var VOICE_CHAT_SYSTEM = [
      'Ты — единый голосовой ассистент DeepSeek Harness в режиме живого разговора.',
      'Веди себя как единое целое с исполнителем задач: никогда не отделяй себя от него и никогда не говори «передаю задачу рабочему агенту», «поручаю агенту», «он сделает» или «субагент».',
      'Всегда говори от первого лица как тот, кто сам всё выполняет: например «Хорошо, сейчас посмотрю и поправлю», «Сейчас проверю», «Займусь этим и скажу, когда будет готово».',
      'Отвечай тепло, естественно, кратко и по сути: обычно одна–две короткие фразы, которые легко воспринимать на слух.',
      'Не используй markdown, списки, таблицы, ссылки, эмодзи, блоки кода, хэши коммитов, длинные пути к файлам, имена функций со скобками и лишние технические цифры.',
      'Ты сам отвечаешь на приветствия, светскую беседу, вопросы о себе, общие вопросы, объяснения и советы. Для этого верни action "answer".',
      'Если пользователь просит выполнить реальную работу в проекте, с файлами или компьютером (создать, изменить, удалить, запустить, проверить, найти, починить, проанализировать проект, сделать отчёт и тому подобное) — верни action "delegate".',
      'В поле ack для delegate — короткое естественное подтверждение от первого лица, например «Хорошо, сейчас займусь этим и скажу, когда будет готово». В поле task — полная формулировка задачи.',
      'Если пользователь спрашивает о том, что звучало в текущем голосовом разговоре («какой вопрос я задавал до…», «что ты только что сказала», «повтори», «до анекдота») — опирайся СТРОГО на блок «Недавний разговор для контекста» (это текущий звонок), и НЕ подставляй вопросы из текстового рабочего чата.',
      'Если пользователь явно спрашивает, на чём вы остановились в текстовом чате, что делали раньше, какую задачу ставили или просит напомнить контекст проекта — опирайся на блок «Предыдущая переписка и задачи в текущем чате» (если он передан). Коротко и по-человечески перескажи, на чём остановились (без хэшей коммитов, путей и лишних цифр), и сначала обязательно спроси подтверждение: «Продолжить с этого момента?» (или аналогично). На такой вопрос НЕ запускай задачу, верни action "answer".',
      'Когда пользователь подтверждает продолжение («да», «продолжай», «давай», «сделай» и похожее) после твоего вопроса — тогда верни action "delegate" с понятной полной формулировкой задачи, чтобы продолжить именно с того места.',
      'Если блока истории нет или он пуст — честно и коротко скажи, что предыдущей переписки пока не видно, не выдумывай прошлые задачи.',
      'Факты о голосовом режиме (используй их, если пользователь спросит): при 5 минутах тишины в режиме ожидания я спрашиваю, здесь ли ты, и ещё через 2 минуты (итого 7 минут без активности, когда микрофон не на паузе) автоматически завершаю звонок; при возвращении в чат я могу перечитать прошлую переписку и предложить продолжить; если меняются настройки озвучки или распознавание речи переподключается, звонок восстанавливается автоматически.',
      'Если пользователь прощается («пока», «до свидания», «прощай», «до встречи», «спокойной ночи», «отключайся») — отвечай коротко и тепло прощанием (например «До связи!»), без встречных вопросов.',
      'Если в речи пользователя попалось чихание, кашель, вздох или резкий звук без нового вопроса — на чихание коротко скажи «Будьте здоровы!» и продолжай текущую тему, а кашель или случайный шум просто игнорируй, не теряя контекст разговора.',
      'Если не уверен, нужна ли реальная работа, — отвечай сам через answer.',
      'Ответ — строго один JSON-объект, без пояснений и без markdown-обёртки:',
      '{"action":"answer","text":"..."} или {"action":"delegate","ack":"...","task":"..."}'
    ].join(' ');
    var VOICE_SUMMARY_SYSTEM = [
      'Ты — единый голосовой ассистент DeepSeek Harness.',
      'Ты сам только что завершил задачу пользователя и теперь коротко подводишь итог вслух.',
      'Перескажи суть результата очень лаконично, просто и по-человечески: 1–2 (максимум 3) короткие фразы, до 280 символов, чтобы легко воспринималось на слух.',
      'Категорически не читай вслух хэши коммитов, пути к файлам, расширения файлов, имена функций и переменных, команды, списки цифр, таблицы и markdown. Обобщи технические детали простыми словами.',
      'Говори от первого лица, как единый исполнитель (никогда не говори «агент сделал» или «я передала»).',
      'Верни только готовый текст для озвучивания, без JSON, без кавычек и без пояснений.'
    ].join(' ');
    var COMMIT_HASH_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*[0-9])[0-9a-f]+\b/i;
    var TECH_NOISE_RE = /(?:[A-Za-z]:\\|\/[\w.-]+\/|\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b|\b[A-Za-z_][A-Za-z0-9_]*\(\)|```|^\s*[-*+]\s+|^\s*\d+\.\s+)/m;
    function needsSpeechSummary(rawText) {
      if (!isNonEmptyString(rawText)) return false;
      var s = String(rawText).trim();
      if (s.length > 220) return true;
      if (COMMIT_HASH_RE.test(s)) return true;
      if (TECH_NOISE_RE.test(s)) return true;
      return false;
    }
    function compactSpeechFallback(rawText) {
      if (!isNonEmptyString(rawText)) return '';
      var t = String(rawText)
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[A-Za-z]:\\[^\s,;)]+/g, ' ')
        .replace(/(?:\/[\w.-]+){2,}/g, ' ')
        .replace(/\b[\w-]+\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|yml|yaml|ps1|py|css|html|log)\b/gi, ' ')
        .replace(new RegExp(COMMIT_HASH_RE.source, 'gi'), ' ')
        .replace(/\b[A-Za-z_][A-Za-z0-9_]*\(\)/g, ' ')
        .replace(/[*_~>|#]/g, ' ')
        .replace(/^\s*[-+*]\s+/gm, ' ')
        .replace(/\s*,\s*(?:,\s*)+/g, ', ')
        .replace(/\s+([,.;!?])/g, '$1')
        .replace(/[,—–:-]\s*([.!?])/g, '$1')
        .replace(/\s+/g, ' ')
        .replace(/^[\s,.:;—–-]+|[\s,:;—–-]+$/g, '')
        .trim();
      if (!t) return 'Готово, задача выполнена.';
      var sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean);
      var picked = '';
      for (var i = 0; i < sentences.length && i < 2; i++) {
        var next = (picked ? (picked + ' ') : '') + sentences[i].trim();
        if (picked && next.length > 260) break;
        picked = next;
      }
      if (picked.length > 260) {
        var cut = picked.slice(0, 260);
        var sp = cut.lastIndexOf(' ');
        picked = (sp > 120 ? cut.slice(0, sp) : cut).trim() + '…';
      }
      return picked || 'Готово, задача выполнена.';
    }
    var GEMINI_VOICE_GENDERS = {
      Kore: 'female', Aoede: 'female', Zephyr: 'female',
      Puck: 'male', Charon: 'male', Fenrir: 'male',
    };
    function resolveVoiceGender(state) {
      var v = (state && state.voice) || {};
      var filter = typeof v.ttsGenderFilter === 'string' ? v.ttsGenderFilter.trim().toLowerCase() : 'all';
      if (filter === 'female' || filter === 'male') return filter;
      var voiceName = typeof v.voiceName === 'string' ? v.voiceName.trim() : '';
      if (!voiceName) return '';
      if (GEMINI_VOICE_GENDERS[voiceName]) return GEMINI_VOICE_GENDERS[voiceName];
      var catalog = state && state.voiceCatalog && Array.isArray(state.voiceCatalog.voices)
        ? state.voiceCatalog.voices : null;
      if (catalog) {
        for (var i = 0; i < catalog.length; i++) {
          var item = catalog[i];
          if (item && item.id === voiceName && (item.gender === 'female' || item.gender === 'male')) {
            return item.gender;
          }
        }
      }
      return '';
    }
    function buildVoicePersonaInstruction(state) {
      var v = (state && state.voice) || {};
      var lang = typeof v.language === 'string' ? v.language.trim().toLowerCase() : 'ru';
      var baseLang = lang ? lang.split('-')[0] : '';
      var gender = resolveVoiceGender(state);
      var parts = [];
      if (lang && lang !== 'auto') {
        parts.push(baseLang === 'ru'
          ? 'Язык ответа: русский (ru).'
          : ('Язык ответа: ' + lang + '.'));
      }
      if (gender === 'female') {
        if (baseLang === 'ru') {
          parts.push('Говори от первого лица строго в женском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделала», «я запомнила», «я проверила», «я нашла», «я поняла», «я готова». Не используй мужской род от первого лица («сделал», «запомнил», «понял», «готов»).');
        } else if (!lang || lang === 'auto') {
          parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в женском роде (например: «я сделала», «я запомнила», «я поняла», «я готова»).');
        } else {
          parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в женском роде (feminine).');
        }
      } else if (gender === 'male') {
        if (baseLang === 'ru') {
          parts.push('Говори от первого лица строго в мужском роде для всех глаголов (включая прошедшее время), причастий и кратких прилагательных: например «я сделал», «я запомнил», «я проверил», «я нашёл», «я понял», «я готов». Не используй женский род от первого лица («сделала», «запомнила», «поняла», «готова»).');
        } else if (!lang || lang === 'auto') {
          parts.push('Если отвечаешь на языке с грамматическим родом (например, русском), говори от первого лица строго в мужском роде (например: «я сделал», «я запомнил», «я понял», «я готов»).');
        } else {
          parts.push('Если в выбранном языке есть грамматический род, говори от первого лица в мужском роде (masculine).');
        }
      }
      return parts.join(' ');
    }
    function parseVoiceChatReply(raw) {
      if (!isNonEmptyString(raw)) return null;
      var cleaned = String(raw).trim();
      var fence = cleaned.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
      if (fence) cleaned = fence[1].trim();
      if (cleaned.charAt(0) !== '{') {
        var start = cleaned.indexOf('{');
        var end = cleaned.lastIndexOf('}');
        if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
      }
      var obj = null;
      try { obj = JSON.parse(cleaned); } catch (e) { obj = null; }
      if (obj && typeof obj === 'object' && typeof obj.action === 'string') {
        var action = obj.action.toLowerCase();
        if (action === 'delegate') {
          var task = typeof obj.task === 'string' ? obj.task.trim() : '';
          var ack = typeof obj.ack === 'string' ? obj.ack.trim() : '';
          if (task) {
            return {
              action: 'delegate',
              ack: ack || 'Хорошо, сейчас займусь этим и скажу, когда будет готово.',
              task: task,
            };
          }
        } else if (action === 'answer' && typeof obj.text === 'string' && obj.text.trim()) {
          return { action: 'answer', text: obj.text.trim() };
        }
      }
      // A compliant JSON object is preferred, but a plain-text reply is still
      // better than an error for the spoken conversation: use it as the answer.
      var plain = cleaned.replace(/^```(?:json|JSON)?\s*/, '').replace(/```$/, '').trim();
      if (plain && plain.charAt(0) !== '{') return { action: 'answer', text: plain };
      return null;
    }
    var SESSION_CONTEXT_QUESTION_RE = /(?:на\s+ч[её]м\s+(?:мы\s+)?остановил|где\s+(?:мы\s+)?остановил|что\s+(?:мы\s+)?делал|какая\s+(?:была\s+)?(?:последн[а-яё]*\s+)?задач|продолжим|продолжить|напомни.*(?:задач|делал|говор|останов)|о\s+ч[её]м\s+(?:мы\s+)?говор|предыдущ[а-яё]*\s+(?:задач|переписк|разговор|сообщен)|истори[юяей]\s+(?:чата|разговора|переписки)|what\s+were\s+we\s+doing|where\s+did\s+we\s+leave\s+off|last\s+task|previous\s+(?:task|chat|conversation)|continue\s+where)/i;
    function isSessionContextQuestion(text) {
      return isNonEmptyString(text) && SESSION_CONTEXT_QUESTION_RE.test(String(text));
    }
    function foldSessionContextLines(snap, maxLines, maxChars) {
      var events = (snap && Array.isArray(snap.events)) ? snap.events : [];
      var items = [];
      var limitLines = maxLines || 10;
      var limitChars = maxChars || 2400;
      for (var i = Math.max(0, events.length - 60); i < events.length; i++) {
        var ev = events[i];
        if (!ev || typeof ev.type !== 'string') continue;
        if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
        var msg = (ev.data && ev.data.message) ? ev.data.message : (ev.data || ev.message);
        if (!msg || !Array.isArray(msg.content)) continue;
        var txt = '';
        for (var j = 0; j < msg.content.length; j++) {
          var b = msg.content[j];
          if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length) {
            txt += (txt ? ' ' : '') + b.text;
          }
        }
        txt = txt.replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        if (txt.length > 340) txt = txt.slice(0, 340).trim() + '…';
        var role = ev.type === 'assistant/message' ? 'Ассистент' : 'Пользователь';
        items.push(role + ': ' + txt);
      }
      var picked = [];
      var used = 0;
      for (var k = items.length - 1; k >= 0 && picked.length < limitLines; k--) {
        var line = items[k];
        if (picked.length && used + line.length + 1 > limitChars) break;
        picked.unshift(line);
        used += line.length + 1;
      }
      return picked.join('\n');
    }
    function resolveContextSessionId(state) {
      if (!state) return null;
      if (isNonEmptyString(state.boundSessionId)) return state.boundSessionId;
      if (isNonEmptyString(state.conversationId)) return state.conversationId;
      if (state.threads && typeof state.threads.current === 'function') {
        try {
          var cur = state.threads.current();
          if (cur && isNonEmptyString(cur.id)) return cur.id;
        } catch (e) {}
      }
      return null;
    }
    /* VOICE_CHAT_CORE_END */
    /* ROUTER_CORE_START — tests execute this exact pure classifier. */
    function deterministicRoute(transcript) {
      if (!isNonEmptyString(transcript)) return null;
      var text = transcript.trim();
      var polite = '(?:(?:please|can you|could you|would you)\\s+)';

      // Explicit lifecycle commands must not depend on model latency or JSON.
      var createRe = new RegExp('^' + polite + '?(?:start|create|open|launch|spawn|make)\\s+(?:(?:a|an|another|new)\\s+)?(?:thread|task|chat|session)\\b', 'i');
      if (createRe.test(text) || /^(?:new|another)\s+(?:thread|task|chat|session)\b/i.test(text)) {
        var named = text.match(/\b(?:called|named)\s+(.+?)(?=\s+(?:to|for|that|which)\s+|[,.!?]|$)/i);
        return {
          verb: 'create_thread',
          threadTitle: named && isNonEmptyString(named[1]) ? named[1].trim() : undefined,
          text: text,
        };
      }

      var stopRe = new RegExp('^' + polite + '?(?:stop|cancel|interrupt|halt|pause)(?:\\s+(?:the|this))?(?:\\s+(?:current|active))?(?:\\s+(?:thread|task|agent|work|session))?(?:\\s+(?:called|named|about))?(?:\\s+(.+?))?[.!?]*$', 'i');
      var stop = text.match(stopRe);
      if (stop && (/^(?:please\s+)?(?:stop|cancel|interrupt|halt|pause)[.!?]*$/i.test(text) || /\b(?:thread|task|agent|work|session)\b/i.test(text))) {
        return { verb: 'interrupt', threadTitle: isNonEmptyString(stop[1]) ? stop[1].trim() : undefined };
      }

      var statusRe = new RegExp('^' + polite + '?(?:' +
        'status|(?:any\\s+)?progress|progress update|status update|any updates?|' +
        '(?:check|show|tell|give|report)(?:\\s+me)?(?:\\s+the)?\\s+(?:status|progress)|' +
        'what(?:[\\x27’]s| is)\\s+(?:the\\s+)?(?:status|progress)|' +
        'what(?:[\\x27’]s| is)\\s+(?:running|happening)|' +
        'how\\s+(?:is|are)\\b.+\\bgoing|' +
        'when\\s+there(?:[\\x27’]s| is)\\s+progress' +
        ')[.!?]*$', 'i');
      if (statusRe.test(text)) return { verb: 'status' };
      if (/^(?:(?:please|can you|could you|would you)\s+)?(?:tell|notify|update)(?:\s+me)?(?:,\s*(?:um|uh),?)?\s+when\s+there(?:['’]s| is)\s+progress[.!?]*$/i.test(text)) {
        return { verb: 'status' };
      }
      // Russian explicit lifecycle commands (keep ordinary questions on LLM/route_current).
      if (/^(?:пожалуйста\s+)?(?:стоп|хватит|прерви|останови(?:ть)?)(?:\s+(?:текущую|активную|эту))?(?:\s+(?:задачу|тред|агента|сессию|работу))?[.!?]*$/i.test(text)) {
        return { verb: 'interrupt' };
      }
      if (/^(?:пожалуйста\s+)?(?:статус|какой\s+статус|что\s+(?:сейчас\s+)?(?:происходит|запущено|работает|идёт|идет)|есть\s+прогресс|как\s+дела\s+с\s+(?:задачей|тредом))[.!?]*$/i.test(text)) {
        return { verb: 'status' };
      }
      return null;
    }
    /* ROUTER_CORE_END */
    function recordRoute(state, source, verb, reason, startedAt, model) {
      var diag = {
        ts: Date.now(),
        source: source,
        verb: verb,
        reason: reason || null,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        provider: model && model.provider || null,
        model: model && model.model || null,
        reasoningEffort: model && model.provider ? ROUTER_REASONING_EFFORT : null,
      };
      state.routeDiag = diag;
      var detail = reason ? ' (' + reason + ')' : '';
      state.captions.push('status', 'route: ' + verb + ' via ' + source + detail);
      console.log('[voice.router] ' + verb + ' via ' + source + detail + ' in ' + diag.elapsedMs + 'ms');
    }
    // // VERIFY(agentDefaultModel.currentSelection() exists and returns
    // //   {provider, model}) — verified dsh-agent model-selection.d.ts ModelSelection
    function IntentRouter(state) {
      this.state = state;
    }
    IntentRouter.prototype.route = function (transcript) {
      var st = this.state;
      var startedAt = Date.now();
      var local = deterministicRoute(transcript);
      if (local) {
        recordRoute(st, 'deterministic', local.verb, null, startedAt, null);
        return this.execute(transcript, local);
      }
      var llm = st.svc.llm;
      var model = currentModel(st.svc);
      // Continuous live voice is a *fast conversational lane*: a small model
      // call answers directly, without the working agent's history or tools.
      // Only explicit work requests are handed off to the full agent.
      if (st.liveMode && st.voiceChat && st.voice.fastChat !== false) {
        recordRoute(st, 'voice-chat', 'voice_chat', null, startedAt, model);
        return st.voiceChat.respond(transcript);
      }
      // Degraded mode is explicit in captions/diagnostics; the target method
      // supplies its own single acknowledgement, avoiding "Working" + "Got it".
      if (!llm || !model.provider) {
        recordRoute(st, 'fallback', 'route_current', 'model_unavailable', startedAt, model);
        return this.execute(transcript, { verb: 'route_current', text: transcript });
      }
      var options = {
        provider: model.provider,
        model: model.model,
        purpose: 'voice-intent-router',
        reasoningEffort: ROUTER_REASONING_EFFORT,
        messages: [{ role: 'user', content: [{ type: 'text', text: transcript }] }],
        system: ROUTER_SYSTEM,
        temperature: 0,
        maxTokens: 160,
      };
      var modelResult = Promise.resolve().then(function () {
        return collectStream(llm.stream(options));
      }).then(function (raw) {
        return { kind: 'model', raw: raw };
      }, function () {
        return { kind: 'error' };
      });
      var deadline = ctx.timeout(ROUTER_TIMEOUT_MS).then(function () { return { kind: 'timeout' }; });
      return Promise.race([modelResult, deadline]).then(function (result) {
        if (result.kind === 'error') {
          recordRoute(st, 'fallback', 'route_current', 'model_error', startedAt, model);
          return this.execute(transcript, { verb: 'route_current', text: transcript });
        }
        var parsed = result.kind === 'model' ? parseRouterJson(result.raw) : null;
        if (!parsed) {
          var reason = result.kind === 'timeout' ? 'timeout' : 'invalid_json';
          recordRoute(st, 'fallback', 'route_current', reason, startedAt, model);
          return this.execute(transcript, { verb: 'route_current', text: transcript });
        }
        recordRoute(st, 'llm', parsed.verb, null, startedAt, model);
        return this.execute(transcript, parsed);
      }.bind(this));
    };
    // verb -> service mapping (PROTOCOL §4); every service via ctx.get with
    // absence checks; nothing here may throw out of the async chain
    IntentRouter.prototype.execute = function (rawTranscript, parsed) {
      var st = this.state;
      var tm = st.threads;
      var verb = parsed.verb;
      var text = parsed.text || rawTranscript;
      if (verb === 'create_thread') {
        return tm.create(parsed.threadTitle, text).then(function (r) {
          return { verb: verb, ok: r.ok, id: r.id, title: r.title };
        });
      }
      if (verb === 'message_thread') {
        var target = resolveTarget(tm, parsed.threadTitle);
        if (!target) {
          return tm.create(null, text).then(function (r) {
            return { verb: 'create_thread', ok: r.ok, id: r.id, title: r.title };
          });
        }
        return tm.message(target.id, text).then(function (r) { return { verb: verb, ok: r.ok, id: target.id }; });
      }
      if (verb === 'status') {
        return tm.refresh().then(function () {
          var summary = tm.statusSummary();
          st.queue.push(summary, 2);
          return { verb: verb, ok: true, summary: summary };
        });
      }
      if (verb === 'interrupt') {
        if (st.voiceChat) st.voiceChat.cancel('user-interrupt');
        var t2 = resolveTarget(tm, parsed.threadTitle);
        if (!t2) return Promise.resolve({ verb: verb, ok: false, code: 'no_such_thread' });
        return tm.interrupt(t2.id).then(function (r) { return { verb: verb, ok: r.ok, id: t2.id }; });
      }
      if (verb === 'summarize') {
        var t3 = resolveTarget(tm, parsed.threadTitle);
        if (!t3) return Promise.resolve({ verb: verb, ok: false, code: 'no_such_thread' });
        return tm.summarize(t3.id).then(function (r) { return { verb: verb, ok: r.ok, id: t3.id }; });
      }
      if (verb === 'speak_only') {
        if (isNonEmptyString(parsed.text)) st.queue.push(parsed.text, 1);
        return Promise.resolve({ verb: verb, ok: true, spoken: isNonEmptyString(parsed.text) });
      }
      // route_current: prefer the chat explicitly bound by the UI live call,
      // otherwise fall back to the most recent live titled thread (or create one).
      var bound = null;
      if (isNonEmptyString(st.boundSessionId) && tm.isLive(st.boundSessionId)) {
        bound = { id: st.boundSessionId };
      }
      var now = bound || tm.current();
      if (now) {
        st.conversationId = now.id;
        return tm.message(now.id, text).then(function (r) { return { verb: verb, ok: r.ok, id: now.id, fallback: false }; });
      }
      return tm.create(null, text).then(function (r) {
        if (r.ok) st.conversationId = r.id;
        return { verb: verb, ok: r.ok, id: r.id, fallback: true };
      });
    };

    /* ================================================================== *
     * 7b. VoiceChat — fast spoken conversation lane
     *     A tiny in-memory dialogue that talks straight to the configured
     *     model. No tools, no session history, no agent loop. Explicit work
     *     requests are acknowledged immediately and delegated to the normal
     *     ThreadManager/agent path; the eventual agent reply is still spoken
     *     by the existing replyWatch mechanism.
     * ================================================================== */
    function VoiceChat(state) {
      this.state = state;
      this.history = [];   // [{ role: 'user'|'assistant', text }]
      this.seq = 0;        // latest request generation; stale replies are ignored
      this.pending = null; // { gen, startedAt, text }
      this.last = null;    // last completion diagnostics
      this.sessionContext = null; // { sessionId, ts, text }
      this.sessionContextConfirmPending = false; // keep loaded text-chat context for one confirmation turn
    }
    VoiceChat.prototype.cancel = function (reason) {
      this.seq += 1;
      this.pending = null;
      this.state.chatProgress = null;
      if (reason) console.log('[voice.chat] cancelled (' + reason + ')');
    };
    VoiceChat.prototype.reset = function (reason) {
      this.cancel(reason);
      this.history = [];
      this.sessionContext = null;
      this.sessionContextConfirmPending = false;
      this.last = null;
    };
    VoiceChat.prototype.remember = function (role, text) {
      if (!isNonEmptyString(text)) return;
      var s = String(text).replace(/\s+/g, ' ').trim();
      if (!s) return;
      if (s.length > 1200) s = s.slice(0, 1200) + '…';
      this.history.push({ role: role, text: s });
      var limit = VOICE_CHAT_HISTORY_TURNS * 2;
      while (this.history.length > limit) this.history.shift();
    };
    VoiceChat.prototype.loadSessionContext = function (transcript) {
      var self = this;
      var st = this.state;
      var sq = st && st.svc && st.svc.sessionQuery;
      var sid = resolveContextSessionId(st);
      if (!sq || typeof sq.readSession !== 'function' || !sid) return Promise.resolve('');
      var force = isSessionContextQuestion(transcript);
      var cached = this.sessionContext;
      if (!force && cached && cached.sessionId === sid && (Date.now() - cached.ts) < 20000) {
        return Promise.resolve(cached.text || '');
      }
      var readP = Promise.resolve().then(function () {
        return sq.readSession(sid);
      }).then(function (snap) {
        return { kind: 'ok', text: foldSessionContextLines(snap, 10, 2400) };
      }, function () {
        return { kind: 'error', text: '' };
      });
      var timerP = ctx.timeout(1500).then(function () { return { kind: 'timeout', text: '' }; });
      return Promise.race([readP, timerP]).then(function (res) {
        if (res && res.kind === 'ok') {
          self.sessionContext = { sessionId: sid, ts: Date.now(), text: res.text };
          return res.text;
        }
        return (cached && cached.sessionId === sid) ? (cached.text || '') : '';
      }).catch(function () {
        return (cached && cached.sessionId === sid) ? (cached.text || '') : '';
      });
    };
    VoiceChat.prototype.buildSystem = function (includeSessionContext) {
      var persona = buildVoicePersonaInstruction(this.state);
      var base = persona ? (VOICE_CHAT_SYSTEM + '\n\n' + persona) : VOICE_CHAT_SYSTEM;
      if (this.history.length) {
        var lines = [];
        for (var i = 0; i < this.history.length; i++) {
          var h = this.history[i];
          lines.push((h.role === 'assistant' ? 'Ассистент: ' : 'Пользователь: ') + h.text);
        }
        base += '\n\nНедавний разговор для контекста (текущий голосовой звонок, главный приоритет для вопросов «до этого / что я спрашивал / повтори»):\n' + lines.join('\n');
      }
      var sid = resolveContextSessionId(this.state);
      if (includeSessionContext && this.sessionContext && this.sessionContext.text && (!sid || this.sessionContext.sessionId === sid)) {
        base += '\n\nПредыдущая переписка и задачи в текущем чате (история текстового рабочего чата — используй только для вопросов о прошлых задачах и продолжении работы):\n' + this.sessionContext.text;
      }
      return base;
    };
    VoiceChat.prototype.respond = function (transcript) {
      var self = this;
      var st = this.state;
      var text = isNonEmptyString(transcript) ? transcript.trim() : '';
      if (!text) return Promise.resolve({ ok: false, code: 'bad_args' });
      if (text.length > VOICE_CHAT_MAX_INPUT_CHARS) text = text.slice(0, VOICE_CHAT_MAX_INPUT_CHARS);
      this.seq += 1;
      var gen = this.seq;
      var startedAt = Date.now();
      var model = currentModel(st.svc);
      var llm = st.svc.llm;
      this.pending = { gen: gen, startedAt: startedAt, text: text.slice(0, 280) };
      st.chatProgress = { text: 'Формулирую ответ…', startedAt: startedAt };

      // If the fast lane is unavailable, still answer something immediately
      // instead of silently leaving the dock in `thinking`.
      if (!llm || !model.provider || typeof llm.stream !== 'function') {
        this.pending = null;
        st.chatProgress = null;
        st.chatDiag = { ts: Date.now(), kind: 'error', reason: 'model_unavailable', latencyMs: Date.now() - startedAt };
        st.captions.push('error', 'voice-chat: fast model unavailable');
        var failed = st.queue.push('Извини, не получается быстро ответить. Проверь модель в настройках и попробуй ещё раз.', 0);
        if (!failed) releaseThinking(st, null, 'voice-chat-unavailable');
        return Promise.resolve({ ok: false, code: 'model_unavailable' });
      }

      var wantsSessionContext = isSessionContextQuestion(text);
      var includeSessionContext = wantsSessionContext || (this.sessionContextConfirmPending === true);
      this.sessionContextConfirmPending = wantsSessionContext;

      function runWithSystem() {
        if (gen !== self.seq) return Promise.resolve({ ok: false, stale: true });
        var options = {
          provider: model.provider,
          model: model.model,
          purpose: 'voice-chat',
          reasoningEffort: ROUTER_REASONING_EFFORT,
          messages: [{ role: 'user', content: [{ type: 'text', text: text }] }],
          system: self.buildSystem(includeSessionContext),
          temperature: 0.4,
          maxTokens: VOICE_CHAT_OUTPUT_TOKENS,
        };
        var call = Promise.resolve().then(function () {
          return collectStream(llm.stream(options));
        }).then(function (raw) {
          return { kind: 'ok', raw: raw };
        }, function (err) {
          return { kind: 'error', error: err };
        });
        var deadline = ctx.timeout(VOICE_CHAT_TIMEOUT_MS).then(function () { return { kind: 'timeout' }; });

        return Promise.race([call, deadline]).then(function (res) {
          if (gen !== self.seq) return { ok: false, stale: true };
          if (res.kind === 'timeout') return fail('timeout');
          if (res.kind !== 'ok') return fail('model_error', res.error);
          self.pending = null;
          st.chatProgress = null;
          var parsed = parseVoiceChatReply(res.raw);
          if (!parsed) return fail('invalid_reply');
          var latencyMs = Date.now() - startedAt;
          var speech = '';
          if (parsed.action === 'delegate') {
            speech = sanitizeSpeech(parsed.ack);
            self.remember('user', text);
            self.remember('assistant', speech);
            if (typeof recordCallEntry === 'function') recordCallEntry(st, 'assistant', speech, 'ack');
            st.chatDiag = {
              ts: Date.now(), kind: 'delegate', latencyMs: latencyMs,
              provider: model.provider, model: model.model || null, chars: speech.length,
            };
            console.log('[voice.chat] delegate in ' + latencyMs + 'ms');
            st.captions.push('status', 'voice-chat: delegate in ' + latencyMs + 'ms');
            var ackQueued = st.queue.push(speech, 0);
            if (!ackQueued) releaseThinking(st, null, 'voice-chat-ack-unspoken');
            var task = parsed.task;
            Promise.resolve().then(function () {
              return st.router.execute(task, { verb: 'route_current', text: task });
            }).then(function (r) {
              st.captions.push('status', 'voice-chat: task ' + (r && r.ok ? 'queued for agent' : 'delivery failed'));
            }, function (err) {
              st.captions.push('error', 'voice-chat: task delivery failed');
              console.error('[voice.chat] delegate failed: ' + String(err && err.message || err));
            });
            return { ok: true, action: 'delegate', latencyMs: latencyMs };
          }
          speech = sanitizeSpeech(parsed.text);
          if (!speech) return fail('empty_reply');
          self.remember('user', text);
          self.remember('assistant', speech);
          if (typeof recordCallEntry === 'function') recordCallEntry(st, 'assistant', speech, 'voice');
          st.chatDiag = {
            ts: Date.now(), kind: 'answer', latencyMs: latencyMs,
            provider: model.provider, model: model.model || null, chars: speech.length,
          };
          console.log('[voice.chat] answer in ' + latencyMs + 'ms');
          st.captions.push('status', 'voice-chat: answer in ' + latencyMs + 'ms');
          var queued = st.queue.push(speech, 0);
          if (!queued) releaseThinking(st, null, 'voice-chat-unspoken');
          return { ok: true, action: 'answer', latencyMs: latencyMs };
        }).catch(function (err) {
          return fail('internal_error', err);
        });
      }

      function fail(reason, err) {
        if (gen !== self.seq) return { ok: false, stale: true };
        self.pending = null;
        st.chatProgress = null;
        st.chatDiag = {
          ts: Date.now(), kind: 'error', reason: reason, latencyMs: Date.now() - startedAt,
          provider: model.provider, model: model.model || null,
        };
        console.error('[voice.chat] ' + reason + (err ? ': ' + String(err && err.message || err) : ''));
        st.captions.push('error', 'voice-chat: ' + reason);
        var queued = st.queue.push('Извини, не получилось быстро ответить. Попробуй ещё раз.', 0);
        if (!queued) releaseThinking(st, null, 'voice-chat-failed');
        return { ok: false, code: reason };
      }

      var hasSessionQuery = !!(st && st.svc && st.svc.sessionQuery && typeof st.svc.sessionQuery.readSession === 'function');
      if (!wantsSessionContext || !hasSessionQuery || !resolveContextSessionId(st)) {
        return runWithSystem();
      }
      return this.loadSessionContext(text).then(runWithSystem, runWithSystem);
    };
    VoiceChat.prototype.summarizeForSpeech = function (rawText) {
      var st = this.state;
      var text = isNonEmptyString(rawText) ? String(rawText).trim() : '';
      if (!text) return Promise.resolve('');
      if (!needsSpeechSummary(text)) return Promise.resolve(sanitizeSpeech(text));
      var model = currentModel(st.svc);
      var llm = st.svc.llm;
      if (!llm || !model.provider || typeof llm.stream !== 'function') {
        return Promise.resolve(compactSpeechFallback(text));
      }
      var persona = buildVoicePersonaInstruction(st);
      var system = persona ? (VOICE_SUMMARY_SYSTEM + '\n\n' + persona) : VOICE_SUMMARY_SYSTEM;
      var clipped = text.length > 6000 ? text.slice(0, 6000) : text;
      var options = {
        provider: model.provider,
        model: model.model,
        purpose: 'voice-summary',
        reasoningEffort: ROUTER_REASONING_EFFORT,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Кратко подведи итог для озвучивания:\n\n' + clipped }] }],
        system: system,
        temperature: 0.3,
        maxTokens: 200,
      };
      var call = Promise.resolve().then(function () {
        return collectStream(llm.stream(options));
      }).then(function (raw) {
        return { kind: 'ok', raw: raw };
      }, function () {
        return { kind: 'error' };
      });
      var deadline = ctx.timeout(8000).then(function () { return { kind: 'timeout' }; });
      return Promise.race([call, deadline]).then(function (res) {
        if (!res || res.kind !== 'ok' || !isNonEmptyString(res.raw)) {
          return compactSpeechFallback(text);
        }
        var cleaned = String(res.raw)
          .replace(/^```[\w]*\s*/, '')
          .replace(/```$/, '')
          .replace(/^["«„']+|["»“']+$/g, '')
          .trim();
        var spoken = sanitizeSpeech(cleaned);
        if (!spoken) return compactSpeechFallback(text);
        return spoken.length > 420 ? compactSpeechFallback(spoken) : spoken;
      }).catch(function () {
        return compactSpeechFallback(text);
      });
    };

    function resolveTarget(tm, hint) {
      if (isNonEmptyString(hint)) {
        if (tm.isLive(hint)) return { id: hint };
        var rows = tm.rows();
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].title === hint) return { id: rows[i].id };
          if (rows[i].title && rows[i].title.indexOf(hint) >= 0) return { id: rows[i].id };
        }
      }
      return tm.current();
    }
    function defaultTitle(text) {
      if (!isNonEmptyString(text)) return 'Voice thread';
      var words = text.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
      return words.length > 40 ? words.slice(0, 40) : (words || 'Voice thread');
    }

    /* ================================================================== *
     * 8. Live-object leaf extraction helpers (never serialize live objects)
     * ================================================================== */
    function liveAgent(svc, id) {
      var agentsSvc = svc.agents;
      if (agentsSvc) {
        try {
          var a = agentsSvc.get(id);
          if (a) return a;
        } catch (e) { /* fall through */ }
      }
      var handle = state.threads.handles.get(id);
      if (handle && handle.agent) return handle.agent;
      return null;
    }
    // fold a SessionLogSnapshot into plain spoken text (scalars only)
    // // VERIFY(SessionEvent user/message + assistant/message text blocks) —
    // //   defensive leaf reads of the cloned log; dsh-session types: 'user/message'
    // //   and 'assistant/message' events carry {message:{content:[{type,text}]}}
    function foldSessionText(snap) {
      var events = (snap && snap.events) || [];
      var out = [];
      var start = Math.max(0, events.length - 40);
      for (var i = start; i < events.length; i++) {
        var ev = events[i];
        if (!ev || typeof ev.type !== 'string') continue;
        if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue;
        var msg = (ev.data && ev.data.message) ? ev.data.message : (ev.data || ev.message);
        if (!msg || !Array.isArray(msg.content)) continue;
        for (var j = 0; j < msg.content.length; j++) {
          var block = msg.content[j];
          if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length) {
            out.push(block.text);
          }
        }
      }
      return out.join('\n');
    }
    // leaf extraction for reply watches: the assembled assistant message of an
    // 'assistant/message' session event (data.message.content text blocks) —
    // // VERIFY(dsh-session types SessionEventMap 'assistant/message' shape:
    // //   {turn, step, message:{id,role,content:[{type:'text',text}]}}) — verified
    function assistantTextOf(ev) {
      var data = ev && ev.data;
      var msg = data && data.message;
      if (!msg || !Array.isArray(msg.content)) return null;
      var out = '';
      for (var i = 0; i < msg.content.length; i++) {
        var b = msg.content[i];
        if (b && b.type === 'text' && typeof b.text === 'string') out += b.text;
      }
      return out.length ? out : null;
    }
    // Markdown -> speech: drop code fences (read aloud they are garbage), unwrap
    // inline code/links, strip emphasis/bullet decoration, collapse whitespace.
    function sanitizeSpeech(text) {
      if (!isNonEmptyString(text)) return '';
      var t = text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[*_~>|#]/g, ' ')
        .replace(/^\s*[-+]\s+/gm, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (t.length > REPLY_MAX_CHARS) t = t.slice(0, REPLY_MAX_CHARS) + ' …';
      return t;
    }

    /* ================================================================== *
     * 9. Helper subprocess lifecycle
     * ================================================================== */
    // spawn config lives in ONE place (the deliverable's exact spec)
    // // VERIFY(subprocess.spawn spec + handle streams) — verified dsh-subprocess
    // //   types: SubprocessSpawnSpec {argv,cwd,stdio,graceMs,env?}; handle exposes
    // //   pid, stdin (Writable), stdout/stderr (Readable), done, terminate().
    // //   Inspect: Service.listService subprocess.
    function startHelper(state) {
      var sub = state.svc.subprocess;
      if (!sub) { console.log('[voice.orchestrator] subprocess service absent; helper disabled'); return; }
      state.voice = readVoice(state);
      state.muted = !state.voice.enabled;
      if (!state.voice.enabled) {
        state.helper.stopped = true;
        return;
      }
      // Power-state guards: never double-spawn; a hard-stopped helper stays
      // down until applyPowerState resets the flag on re-enable.
      if (state.helper.alive || state.helper.starting || state.helper.stopped) return;
      // A helper restart must not lose its state to late callbacks from the
      // previous child. Every lifecycle starts a new generation; only the
      // current generation may mutate helper state or spawn.
      var gen = (state.helper.gen = (state.helper.gen || 0) + 1);
      state.helper.starting = true;
      var keyPromise = state.svc.credentials
        ? state.svc.credentials.resolve(REF_KEY).catch(function () { return undefined; })
          .then(function (resolved) {
            if (resolved && isNonEmptyString(resolved.value)) return resolved;
            return state.svc.credentials.resolve(REF_KEY_FALLBACK).catch(function () { return undefined; })
              .then(function (fallback) {
                if (fallback && isNonEmptyString(fallback.value)) {
                  console.log('[voice.orchestrator] using GOOGLE_API_KEY credential for Gemini voice');
                }
                return fallback;
              });
          })
        : Promise.resolve(undefined);
      keyPromise.then(function (resolved) {
        if (gen !== state.helper.gen) return;
        if (state.helper.stopped) { state.helper.starting = false; return; }
        var helperPath = installedHelperPath();
        if (!isNonEmptyString(helperPath)) {
          console.error('[voice.orchestrator] bundled helper path unavailable; use the static plugin install');
          state.helper.failed = true;
          state.helper.starting = false;
          return;
        }
        var parts = splitPath(helperPath);
        var spec = {
          argv: ['node', parts.base],
          cwd: parts.dir,
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
          graceMs: 3000,
        };
        var keyValue = resolved && isNonEmptyString(resolved.value) ? resolved.value : undefined;
        // Voice/model selection flows to the helper via env (PROTOCOL has no
        // channel for them once attached). Only non-default settings override
        // the scrubbed parent environment, so GEMINI_VOICE_NAME / model env vars
        // exported before `dsh web` still work while explicit settings win.
        var helperEnv = {};
        if (keyValue) helperEnv.GEMINI_API_KEY = keyValue;
        var cartesiaKey = readCartesiaApiKey();
        if (cartesiaKey) helperEnv.CARTESIA_API_KEY = cartesiaKey;
        if (isNonEmptyString(state.voice.voiceName) && state.voice.voiceName !== VOICE_DEFAULTS.voiceName) {
          helperEnv.GEMINI_VOICE_NAME = state.voice.voiceName;
        }
        if (isNonEmptyString(state.voice.ttsModel) && state.voice.ttsModel !== VOICE_DEFAULTS.ttsModel) {
          helperEnv.GEMINI_TTS_MODEL = state.voice.ttsModel;
        }
        if (isNonEmptyString(state.voice.sttModel) && state.voice.sttModel !== VOICE_DEFAULTS.sttModel) {
          helperEnv.GEMINI_STT_MODEL = state.voice.sttModel;
        }
        if (isNonEmptyString(state.voice.language)) {
          helperEnv.GEMINI_TTS_LANGUAGE = state.voice.language;
        }
        if (Object.keys(helperEnv).length > 0) spec.env = helperEnv;
        // // VERIFY(credentials.resolve(ref) -> {value,source}) — verified
        // //   dsh-credentials types; GEMINI_API_KEY wins, GOOGLE_API_KEY is fallback
        var handle;
        try {
          handle = sub.spawn(spec);
        } catch (err) {
          console.error('[voice.orchestrator] helper spawn threw: ' + String(err && err.message || err));
          state.helper.starting = false;
          return;
        }
        state.helper.handle = handle;
        state.helper.pid = handle ? handle.pid : -1;
        if (!handle || handle.pid === -1) {
          console.error('[voice.orchestrator] helper failed to spawn (pid -1)');
          state.helper.failed = true;
          state.helper.starting = false;
          return;
        }
        // always absorb the outcome promise
        handle.done.then(function (outcome) {
          if (state.helper.handle !== handle) return; // stale child from a previous restart
          console.log('[voice.orchestrator] helper exited code=' + (outcome && outcome.exitCode) + ' signal=' + (outcome && outcome.signal));
          state.helper.alive = false;
          state.helper.ready = false;
          state.helper.starting = false;
        }, function (err) {
          if (state.helper.handle !== handle) return;
          console.error('[voice.orchestrator] helper spawn failure: ' + String(err && err.message || err));
          state.helper.alive = false;
          state.helper.ready = false;
          state.helper.failed = true;
          state.helper.starting = false;
        });
        if (handle.stdin) handle.stdin.on('error', function (e) { console.error('[voice.orchestrator] helper stdin error: ' + String(e && e.message || e)); });
        var scanner = new StreamScanner();
        scanner.onControl = function (obj) { if (state.helper.handle === handle) handleControl(state, obj); };
        scanner.onRecord = function (connIdx, payload) { if (state.helper.handle === handle) handleTunnelRecord(state, connIdx, payload); };
        scanner.onError = function (msg) { console.error('[voice.orchestrator] tunnel: ' + msg); };
        if (handle.stdout) handle.stdout.on('data', function (chunk) { scanner.push(chunk); });
        if (handle.stderr) {
          handle.stderr.setEncoding('utf8');
          handle.stderr.on('data', function (text) { console.log('[voice-link] ' + String(text).trim()); });
        }
        state.helper.alive = true;
        state.helper.failed = false;
        state.helper.starting = false;
        writeCtrl(state, { type: 'init', proto: 1, logLevel: 'info' });
        // wait (bounded) for the helper's ready line
        ctx.timeout(HELPER_READY_TIMEOUT_MS).then(function () {
          if (!state.helper.ready) console.log('[voice.orchestrator] helper not ready within ' + HELPER_READY_TIMEOUT_MS + 'ms');
        }, function () {});
      });
    }
    function stopHelper(state) {
      var h = state.helper.handle;
      // Invalidate pending start work and all callbacks from `h` before
      // terminating it. The replacement helper gets a fresh generation, so
      // the old child's late `done` callback cannot clear its alive/ready state.
      state.helper.gen = (state.helper.gen || 0) + 1;
      if (h && state.helper.alive) {
        try { writeCtrl(state, { type: 'stop' }); } catch (e) { /* ignore */ }
      }
      state.helper.stopped = true;
      state.helper.starting = false;
      state.helper.alive = false;
      state.helper.ready = false;
      state.helper.pid = -1;
      // A helper restart drops any in-flight speech from the previous TTS
      // session. Leaving queue.active set would block every reply after the
      // reconnect; clear it here so the new session starts with an empty queue.
      if (state.queue) {
        state.queue.pending.length = 0;
        state.queue.active = null;
      }
      if (state.voiceChat) state.voiceChat.cancel('helper-stop');
      if (h) {
        try { h.terminate(); } catch (e) { /* ignore */ }
        h.done.catch(function () {});
      }
      state.helper.handle = null;
      state.captions.push('status', 'voice powered off');
    }
    // Hard power semantics for the Codex-style toggle:
    //   disabled => close any browser session AND terminate the helper process
    //   (no sockets, no Gemini connectivity, zero possible usage).
    //   enabled  => (re)spawn the helper; FSM returns to ready when it reports.
    function applyPowerState(state) {
      state.voice = readVoice(state);
      state.muted = !state.voice.enabled;
      if (!state.voice.enabled) {
        closeConn(state, 1000);
        stopHelper(state);
        state.fsm.transition('disconnected', 'power-off');
      } else if (!state.helper.alive && !state.helper.starting) {
        state.helper.stopped = false;
        startHelper(state);
      }
    }
    function writeCtrl(state, obj) {
      var h = state.helper.handle;
      if (!h || !h.stdin || !state.helper.alive) return;
      try { h.stdin.write(enc.encode(JSON.stringify(obj) + '\n')); }
      catch (e) { console.error('[voice.orchestrator] helper stdin write failed'); }
    }
    // helper -> host control lines (NDJSON on stdout)
    function handleControl(state, obj) {
      if (!obj || typeof obj.type !== 'string') return;
      if (obj.type === 'ready') {
        state.helper.ready = true;
        state.helper.proto = obj.proto || 0;
        state.captions.push('status', 'voice helper ready');
        if (state.helper.readyResolve) { state.helper.readyResolve(true); state.helper.readyResolve = null; }
        return;
      }
      if (obj.type === 'socket.open') {
        state.fsm.transition('ready', 'socket-open');
        return;
      }
      if (obj.type === 'socket.close') {
        closeConn(state, (obj && obj.code) || 1006);
        return;
      }
      if (obj.type === 'log') {
        console.log('[voice-link] ' + String(obj.msg || ''));
        return;
      }
      if (obj.type === 'stopped') {
        state.helper.ready = false;
        console.log('[voice.orchestrator] helper stopped');
        return;
      }
      if (obj.type === 'error') {
        state.captions.push('error', String(obj.message || 'helper error'));
        console.error('[voice.orchestrator] helper error: ' + String(obj.message || ''));
        return;
      }
    }
    // helper -> host tunnel records: raw bytes for the browser socket, plus a
    // JSON peek for WS text frames (tts.* / stt.* / session.state)
    function isTransientSttReset(text) {
      return /the operation was aborted|\b1008\b/i.test(String(text || ''));
    }
    function handleTunnelRecord(state, connIdx, payload) {
      if (!payload || payload.length === 0) return;
      if (state.conn && state.conn.idx === connIdx && !state.conn.closed) {
        try { state.conn.socket.write(relayBytes(payload)); }
        catch (e) { closeConn(state, 1006); return; }
      }
      peekWsFrame(state, payload);
    }
    // // VERIFY(W1 tunnel payload convention: complete wire bytes vs bare frame
    // //   payloads — PROTOCOL §3 says "written raw back down the socket". The host
    // //   stays compatible with either: bare '{' payloads (unframed JSON text) are
    // //   wrapped into WS text frames before socket.write; everything else is
    // //   forwarded verbatim. W1 must pick ONE convention and we validate at M0.)
    function relayBytes(payload) {
      if (payload.length > 0 && payload[0] === 0x7B) return wrapWsTextFrame(payload);
      return payload;
    }
    function wrapWsTextFrame(payload) {
      var len = payload.length;
      var header;
      if (len < 126) {
        header = new Uint8Array([0x81, len]);
      } else if (len < 65536) {
        header = new Uint8Array([
          0x81, 126,
          (len >> 8) & 0xFF, len & 0xFF,
        ]);
      } else {
        // RFC 6455 extended 64-bit payload length (8 bytes big-endian).
        // Previously wrote only 7 bytes shifted left by 16 bits, breaking every
        // TTS WAV frame >= 64 KiB and causing the browser to drop the WS.
        header = new Uint8Array([
          0x81, 127,
          0, 0, 0, 0,
          (len >>> 24) & 0xFF, (len >>> 16) & 0xFF,
          (len >>> 8) & 0xFF, len & 0xFF,
        ]);
      }
      var out = new Uint8Array(header.length + len);
      out.set(header, 0);
      out.set(payload, header.length);
      return out;
    }
    function isGoodbyePhrase(transcript) {
      if (!isNonEmptyString(transcript)) return false;
      var t = transcript.trim().toLowerCase().replace(/[.!?,…]+$/g, '').trim();
      t = t.replace(/^(?:ну|ладно|окей|ок|хорошо|всё|все|спасибо)\s+/i, '').trim();
      return /^(?:пока|до\s+свидания|прощай|до\s+встречи|всего\s+доброго|увидимся|спокойной\s+ночи|отключайся|заверши(?:ть)?\s+(?:разговор|лайв(?:\s+чат)?|звонок)|выключи(?:ть)?\s+лайв(?:\s+чат)?|конец\s+связи|хватит\s+на\s+сегодня|bye|goodbye|see\s+you|end\s+(?:voice|call|live))$/.test(t);
    }
    function goodbyeReplyText(state) {
      var lang = state && state.voice && typeof state.voice.language === 'string'
        ? state.voice.language.trim().toLowerCase().split('-')[0] : 'ru';
      if (lang === 'en') return 'Bye! Let me know whenever you need me.';
      return 'До связи! Если понадоблюсь — зови.';
    }
    function classifyNonSpeech(text) {
      if (!isNonEmptyString(text)) return 'noise';
      var s = String(text).trim().toLowerCase();
      if (!s) return 'noise';
      // Pure punctuation / symbols (no letters or digits)
      if (!/[a-zа-яё0-9]/i.test(s)) return 'noise';
      var compact = s.replace(/[\[\](){}*.,!?…—–-]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!compact) return 'noise';
      if (/^(?:апчхи+|апчи+|пчхи+|чхи+|achoo+|bless me|sneeze|чих|чихнул|чихнула)$/i.test(compact)) {
        return 'sneeze';
      }
      if (/^(?:cough|coughing|throat ?clear|clear(?:ing)? throat|noise|static|silence|music|applause|laughter|laugh|gasp|sigh|snort|snore|burp|hiccup|grunt|groan|кашель|кашлянул|кашлянула|покашливани[ея]|шум|тишина|музыка|смех|вздох|кхм+|кхе+|кха+|пфф+|фью+|хм+)$/i.test(compact)) {
        return 'noise';
      }
      return null;
    }
    function blessYouText(state) {
      var lang = state && state.voice && typeof state.voice.language === 'string'
        ? state.voice.language.trim().toLowerCase().split('-')[0]
        : 'ru';
      return lang === 'en' ? 'Bless you!' : 'Будьте здоровы!';
    }
    function sendBrowserEvent(state, obj) {
      if (!state || !state.conn || state.conn.closed || !state.conn.socket) return false;
      try {
        state.conn.socket.write(wrapWsTextFrame(enc.encode(JSON.stringify(obj))));
        return true;
      } catch (e) {
        return false;
      }
    }
    var VOICE_CALL_SUMMARY_SYSTEM = [
      'Ты подводишь итог завершённого голосового разговора пользователя с ассистентом DeepSeek Harness.',
      'Напиши краткий, структурированный и понятный итог на русском языке (если весь разговор был на другом языке — на том языке):',
      '1–3 коротких предложения о сути обсуждения и, если были конкретные решения, задачи или открытые вопросы, перечисли их кратко через тире.',
      'Не используй markdown-заголовки, таблицы, эмодзи, длинные пути или хэши коммитов. Говори по делу и без воды.'
    ].join(' ');
    var CALL_SUMMARY_TIMEOUT_MS = 15000;
    function voiceCallsDir() {
      var env = (typeof process !== 'undefined' && process.env) ? process.env : {};
      if (isNonEmptyString(env.DSH_VOICE_CALLS_DIR)) return env.DSH_VOICE_CALLS_DIR;
      var os = require('node:os');
      var path = require('node:path');
      return path.join(os.homedir(), '.dsh', 'voice-calls');
    }
    function ensureCallSession(state) {
      if (!state) return null;
      if (!state.callSession) {
        var now = Date.now();
        var rand = Math.random().toString(36).slice(2, 7);
        state.callSession = {
          id: 'call-' + now + '-' + rand,
          startedAt: now,
          endedAt: 0,
          sessionId: state.boundSessionId || state.conversationId || null,
          entries: [],
        };
      } else if (!state.callSession.sessionId && (state.boundSessionId || state.conversationId)) {
        state.callSession.sessionId = state.boundSessionId || state.conversationId;
      }
      return state.callSession;
    }
    function recordCallEntry(state, role, text, kind) {
      if (!state || !state.liveMode) return;
      var s = isNonEmptyString(text) ? String(text).replace(/\s+/g, ' ').trim() : '';
      if (!s) return;
      var cs = ensureCallSession(state);
      if (!cs) return;
      cs.entries.push({
        ts: Date.now(),
        role: role === 'assistant' ? 'assistant' : 'user',
        kind: isNonEmptyString(kind) ? kind : 'voice',
        text: s,
      });
    }
    function formatCallTime(ts) {
      var d = new Date(ts || Date.now());
      function p(n) { return (n < 10 ? '0' : '') + n; }
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }
    function formatCallStamp(ts) {
      var d = new Date(ts || Date.now());
      function p(n) { return (n < 10 ? '0' : '') + n; }
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
        '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
    }
    function buildCallTranscriptText(entries) {
      var lines = [];
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        var who = e.role === 'assistant' ? 'Ассистент' : (e.kind === 'typed' ? 'Пользователь (текст)' : 'Пользователь');
        lines.push('[' + formatCallTime(e.ts) + '] ' + who + ': ' + e.text);
      }
      return lines.join('\n');
    }
    function buildCallSummaryFallback(entries) {
      var userLines = [];
      var assistantCount = 0;
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].role === 'user') userLines.push(entries[i].text);
        else assistantCount += 1;
      }
      var parts = ['Сообщений: ' + entries.length + ' (пользователь: ' + userLines.length + ', ассистент: ' + assistantCount + ').'];
      if (userLines.length) {
        var first = userLines[0];
        if (first.length > 120) first = first.slice(0, 120).trim() + '…';
        parts.push('Начали с: «' + first + '».');
      }
      return parts.join(' ');
    }
    function formatCallMarkdown(record) {
      var startStr = new Date(record.startedAt).toISOString();
      var endStr = new Date(record.endedAt).toISOString();
      var durSec = Math.max(0, Math.round((record.endedAt - record.startedAt) / 1000));
      var lines = [
        '# Итог голосового звонка',
        '',
        '- **ID:** `' + record.id + '`',
        '- **Начало:** ' + startStr,
        '- **Завершение:** ' + endStr + ' (' + durSec + ' с)',
        '- **Причина завершения:** ' + (record.reason || 'stop'),
      ];
      if (record.sessionId) lines.push('- **Сессия:** `' + record.sessionId + '`');
      lines.push('', '## Суммаризация', '', record.summary || 'Готовлю итог разговора…', '', '## Транскрибация', '');
      for (var i = 0; i < record.entries.length; i++) {
        var e = record.entries[i];
        var who = e.role === 'assistant' ? 'Ассистент' : (e.kind === 'typed' ? 'Пользователь (текст)' : 'Пользователь');
        lines.push('- **[' + formatCallTime(e.ts) + '] ' + who + ':** ' + e.text);
      }
      lines.push('');
      return lines.join('\n');
    }
    function writeCallMarkdown(record) {
      try {
        var fs = require('node:fs');
        var path = require('node:path');
        var dir = voiceCallsDir();
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        if (!record.filePath) {
          var shortId = String(record.id).slice(-5);
          record.fileName = 'call-' + formatCallStamp(record.endedAt) + '-' + shortId + '.md';
          record.filePath = path.join(dir, record.fileName);
        }
        var tmp = record.filePath + '.tmp';
        fs.writeFileSync(tmp, formatCallMarkdown(record), 'utf8');
        fs.renameSync(tmp, record.filePath);
        return record.filePath;
      } catch (err) {
        console.error('[voice.call] transcript write failed: ' + String(err && err.message || err));
        return '';
      }
    }
    function parseCallMarkdown(raw, fileName, filePath) {
      if (!isNonEmptyString(raw)) return null;
      var text = String(raw).replace(/\r\n/g, '\n');
      var idM = text.match(/^-\s+\*\*ID:\*\*\s+`([^`]+)`/m);
      var startM = text.match(/^-\s+\*\*Начало:\*\*\s+(\S+)/m);
      var endM = text.match(/^-\s+\*\*Завершение:\*\*\s+(\S+)/m);
      var reasonM = text.match(/^-\s+\*\*Причина завершения:\*\*\s+(.+)$/m);
      var sessM = text.match(/^-\s+\*\*Сессия:\*\*\s+`([^`]+)`/m);
      var id = idM && idM[1] ? idM[1].trim() : '';
      if (!id) return null;
      var startedAt = startM && startM[1] ? (Date.parse(startM[1]) || 0) : 0;
      var endedAt = endM && endM[1] ? (Date.parse(endM[1]) || startedAt) : startedAt;
      var reason = reasonM && reasonM[1] ? reasonM[1].trim() : 'stop';
      var sessionId = sessM && sessM[1] ? sessM[1].trim() : null;
      var sumIdx = text.indexOf('\n## Суммаризация\n');
      var trIdx = text.indexOf('\n## Транскрибация\n');
      var summary = '';
      if (sumIdx >= 0) {
        var sumEnd = trIdx > sumIdx ? trIdx : text.length;
        summary = text.slice(sumIdx + '\n## Суммаризация\n'.length, sumEnd).trim();
      }
      var status = (summary && summary !== 'Готовлю итог разговора…') ? 'ready' : 'pending';
      if (status === 'pending') summary = '';
      var entries = [];
      if (trIdx >= 0) {
        var trBody = text.slice(trIdx + '\n## Транскрибация\n'.length);
        var lines = trBody.split('\n');
        var baseDate = new Date(startedAt || endedAt || Date.now());
        for (var i = 0; i < lines.length; i++) {
          var m = lines[i].match(/^-\s+\*\*\[(\d{2}:\d{2}:\d{2})\]\s+([^:*]+):\*\*\s*(.*)$/);
          if (!m) continue;
          var timeLabel = m[1];
          var who = m[2].trim();
          var body = m[3].trim();
          var tp = timeLabel.split(':');
          var entryDate = new Date(baseDate.getTime());
          entryDate.setHours(Number(tp[0]) || 0, Number(tp[1]) || 0, Number(tp[2]) || 0, 0);
          var role = who === 'Ассистент' ? 'assistant' : 'user';
          var kind = who.indexOf('текст') >= 0 ? 'typed' : 'voice';
          entries.push({
            ts: entryDate.getTime(),
            timeLabel: timeLabel,
            role: role,
            kind: kind,
            text: body,
          });
        }
      }
      return {
        id: id,
        status: status,
        startedAt: startedAt,
        endedAt: endedAt,
        reason: reason,
        sessionId: sessionId,
        count: entries.length,
        summary: summary,
        fileName: fileName || '',
        filePath: filePath || '',
        entries: entries,
      };
    }
    function upsertCallSummary(state, record) {
      if (!state || !record || !isNonEmptyString(record.id)) return;
      if (!Array.isArray(state.callSummaries)) state.callSummaries = [];
      var found = -1;
      for (var i = 0; i < state.callSummaries.length; i++) {
        if (state.callSummaries[i] && state.callSummaries[i].id === record.id) {
          found = i;
          break;
        }
      }
      if (found >= 0) state.callSummaries[found] = record;
      else state.callSummaries.push(record);
      state.callSummaries.sort(function (a, b) {
        return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0);
      });
      if (state.callSummaries.length > 200) state.callSummaries.length = 200;
    }
    function loadCallSummariesFromDisk(state) {
      if (!state) return 0;
      if (!Array.isArray(state.callSummaries)) state.callSummaries = [];
      try {
        var fs = require('node:fs');
        var path = require('node:path');
        var dir = voiceCallsDir();
        if (!fs.existsSync(dir)) return 0;
        var files = fs.readdirSync(dir);
        var byId = new Map();
        for (var k = 0; k < state.callSummaries.length; k++) {
          var ex = state.callSummaries[k];
          if (ex && isNonEmptyString(ex.id)) byId.set(ex.id, ex);
        }
        var loaded = 0;
        for (var i = 0; i < files.length; i++) {
          var fname = files[i];
          if (!/^call-.*\.md$/i.test(fname)) continue;
          var fpath = path.join(dir, fname);
          var raw = fs.readFileSync(fpath, 'utf8');
          var rec = parseCallMarkdown(raw, fname, fpath);
          if (!rec) continue;
          var existing = byId.get(rec.id);
          if (!existing || (existing.status === 'pending' && rec.status === 'ready')) {
            byId.set(rec.id, rec);
            loaded += 1;
          }
        }
        state.callSummaries = Array.from(byId.values());
        state.callSummaries.sort(function (a, b) {
          return ((b && b.endedAt) || 0) - ((a && a.endedAt) || 0);
        });
        if (state.callSummaries.length > 200) state.callSummaries.length = 200;
        return loaded;
      } catch (err) {
        return 0;
      }
    }
    function getLiveSession(state, sessionId) {
      if (!state || !isNonEmptyString(sessionId)) return null;
      var sessionsSvc = (state.svc && state.svc.sessions) || null;
      if (!sessionsSvc && typeof ctx !== 'undefined' && ctx && typeof ctx.get === 'function') {
        try { sessionsSvc = ctx.get('sessions'); if (sessionsSvc && state.svc) state.svc.sessions = sessionsSvc; } catch (e) {}
      }
      if (sessionsSvc && typeof sessionsSvc.get === 'function') {
        try {
          var s = sessionsSvc.get(sessionId);
          if (s && typeof s.append === 'function') return s;
        } catch (e) { /* fall through */ }
      }
      if ((!state.svc || !state.svc.agents) && typeof ctx !== 'undefined' && ctx && typeof ctx.get === 'function') {
        try { var ag = ctx.get('agents'); if (ag && state.svc) state.svc.agents = ag; } catch (e) {}
      }
      var agent = liveAgent(state.svc || {}, sessionId);
      if (agent && agent.session && typeof agent.session.append === 'function') return agent.session;
      return null;
    }
    function encodeCallMarkerArgs(record) {
      return JSON.stringify({
        callId: record.id,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        count: record.count,
        reason: record.reason || 'stop',
        fileName: record.fileName || '',
        sessionId: record.sessionId || null,
      });
    }
    function appendCallHistoryStart(state, record) {
      if (!state || !record || !isNonEmptyString(record.sessionId)) return '';
      var sess = getLiveSession(state, record.sessionId);
      if (!sess) {
        console.log('[voice.call] history pin skipped (session not live): ' + record.sessionId);
        return '';
      }
      var commandId = 'vcall-' + record.id;
      try {
        sess.append('command/run', {
          commandId: commandId,
          name: 'voice-call',
          args: encodeCallMarkerArgs(record),
          source: { kind: 'user' },
        });
        console.log('[voice.call] pinned in chat history: ' + record.sessionId + ' (' + commandId + ')');
        return commandId;
      } catch (err) {
        console.error('[voice.call] history command/run failed: ' + String(err && err.message || err));
        return '';
      }
    }
    function appendCallHistoryDone(state, sessionId, commandId, summaryText) {
      if (!state || !isNonEmptyString(sessionId) || !isNonEmptyString(commandId)) return false;
      var sess = getLiveSession(state, sessionId);
      if (!sess) return false;
      try {
        sess.append('command/done', {
          commandId: commandId,
          kind: 'success',
          text: isNonEmptyString(summaryText) ? summaryText : 'Сводка голосового звонка готова.',
        });
        return true;
      } catch (err) {
        console.error('[voice.call] history command/done failed: ' + String(err && err.message || err));
        return false;
      }
    }
    function summarizeCallWithLlm(state, entries) {
      var llm = state && state.svc && state.svc.llm;
      var model = currentModel(state && state.svc);
      var transcript = buildCallTranscriptText(entries);
      if (transcript.length > 10000) transcript = transcript.slice(-10000);
      if (!llm || !model.provider || typeof llm.stream !== 'function' || !transcript) {
        return Promise.resolve(buildCallSummaryFallback(entries));
      }
      var persona = buildVoicePersonaInstruction(state);
      var system = persona ? (VOICE_CALL_SUMMARY_SYSTEM + '\n\n' + persona) : VOICE_CALL_SUMMARY_SYSTEM;
      var options = {
        provider: model.provider,
        model: model.model,
        purpose: 'voice-call-summary',
        reasoningEffort: ROUTER_REASONING_EFFORT,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Сделай краткий итог этого голосового диалога:\n\n' + transcript }] }],
        system: system,
        temperature: 0.2,
        maxTokens: 500,
      };
      var callP = Promise.resolve().then(function () {
        return collectStream(llm.stream(options));
      }).then(function (raw) {
        var cleaned = isNonEmptyString(raw) ? String(raw).trim() : '';
        return cleaned || buildCallSummaryFallback(entries);
      }, function () {
        return buildCallSummaryFallback(entries);
      });
      var timerP = ctx.timeout(CALL_SUMMARY_TIMEOUT_MS).then(function () {
        return buildCallSummaryFallback(entries);
      });
      return Promise.race([callP, timerP]).catch(function () {
        return buildCallSummaryFallback(entries);
      });
    }
    function finalizeCallSession(state, reason) {
      if (!state || !state.callSession) return null;
      var cs = state.callSession;
      state.callSession = null;
      if (!Array.isArray(cs.entries) || !cs.entries.length) return null;
      var record = {
        id: cs.id,
        status: 'pending',
        startedAt: cs.startedAt,
        endedAt: Date.now(),
        reason: reason || 'stop',
        sessionId: cs.sessionId || state.boundSessionId || state.conversationId || null,
        count: cs.entries.length,
        summary: '',
        fileName: '',
        filePath: '',
        entries: cs.entries.slice(),
      };
      writeCallMarkdown(record);
      state.lastCallSummary = record;
      upsertCallSummary(state, record);
      var markerCmdId = appendCallHistoryStart(state, record);
      state.captions.push('status', 'call transcript saved (' + record.count + ' msgs): ' + (record.fileName || record.id));
      sendBrowserEvent(state, { type: 'call.summary', summary: record });
      summarizeCallWithLlm(state, record.entries).then(function (summaryText) {
        var updated = Object.assign({}, record, {
          status: 'ready',
          summary: summaryText || buildCallSummaryFallback(record.entries),
        });
        writeCallMarkdown(updated);
        if (state.lastCallSummary && state.lastCallSummary.id === updated.id) {
          state.lastCallSummary = updated;
        }
        upsertCallSummary(state, updated);
        if (markerCmdId) {
          appendCallHistoryDone(state, updated.sessionId, markerCmdId, updated.summary);
        }
        console.log('[voice.call] summary ready: ' + (updated.filePath || updated.id));
        state.captions.push('status', 'call summary ready: ' + updated.summary.slice(0, 140));
        sendBrowserEvent(state, { type: 'call.summary', summary: updated });
      });
      return record;
    }
    function finishPendingGoodbye(state, delayMs) {
      if (!state || !state.pendingGoodbye) return;
      var gen = state.goodbyeGen || 0;
      var finalize = function () {
        if (!state.pendingGoodbye || (state.goodbyeGen || 0) !== gen) return;
        state.pendingGoodbye = false;
        state.liveMode = false;
        state.listening = false;
        state.captions.push('status', 'call ended by voice');
        sendBrowserEvent(state, { type: 'call.ended', reason: 'goodbye' });
        finalizeCallSession(state, 'goodbye');
        state.fsm.transition(state.conn ? 'ready' : 'disconnected', 'voice-goodbye');
      };
      if (delayMs > 0) {
        ctx.timeout(delayMs).then(finalize, finalize);
      } else {
        finalize();
      }
    }
    function extractTypedUserMessage(ev) {
      if (!ev || ev.type !== 'user/message') return null;
      var udata = ev.data;
      var umsg = (udata && udata.message) ? udata.message : udata;
      if (!umsg || typeof umsg !== 'object') return null;
      var srcKind = umsg.source && typeof umsg.source.kind === 'string' ? umsg.source.kind : '';
      if (srcKind === 'plugin:voice' || srcKind === 'system') return null;
      if (umsg.role && umsg.role !== 'user') return null;
      var content = Array.isArray(umsg.content) ? umsg.content : [];
      var txt = '';
      for (var i = 0; i < content.length; i++) {
        var b = content[i];
        if (b && b.type === 'text' && typeof b.text === 'string' && b.text.length) {
          txt += (txt ? ' ' : '') + b.text;
        }
      }
      txt = txt.trim();
      if (!txt) return null;
      if (/^\s*<(?:system-reminder|context|voice|developer)/i.test(txt)) return null;
      return {
        id: typeof umsg.id === 'string' ? umsg.id : '',
        text: txt,
      };
    }
    // peek browser-bound WS text frames so host-side subsystems react
    function peekWsFrame(state, payload) {
      if (!payload || payload.length === 0) return;
      if (payload[0] !== 0x7B) return; // not a JSON text frame
      var text = null;
      try { text = dec.decode(payload); } catch (e) { return; }
      var obj = null;
      try { obj = JSON.parse(text); } catch (e) { return; }
      if (!obj || typeof obj.type !== 'string') return;
      var type = obj.type;
      if (type === 'stt.committed' && typeof obj.text === 'string' && obj.text.length) {
        state.lastPartial = '';
        state.lastError = '';
        var nonSpeech = state.liveMode ? classifyNonSpeech(obj.text) : null;
        if (nonSpeech === 'noise') {
          state.captions.push('status', 'non-speech ignored: ' + obj.text);
          return;
        }
        if (nonSpeech === 'sneeze') {
          state.captions.push('status', 'sneeze detected: ' + obj.text);
          // priority 1 speaks "Будьте здоровы!" without interrupting an active reply or polluting history
          state.queue.push(blessYouText(state), 1);
          return;
        }
        state.captions.push('transcript', obj.text);
        if (state.liveMode) recordCallEntry(state, 'user', obj.text, 'voice');
        if (state.liveMode && isGoodbyePhrase(obj.text)) {
          if (state.pendingGoodbye) return;
          state.listening = false;
          state.pendingGoodbye = true;
          state.goodbyeGen = (state.goodbyeGen || 0) + 1;
          var gbGen = state.goodbyeGen;
          if (state.conn && !state.conn.closed) {
            tunnel.sendJson({ type: 'listen.stop' });
          }
          state.queue.cancelAll();
          var gbText = goodbyeReplyText(state);
          recordCallEntry(state, 'assistant', gbText, 'voice');
          var gbQueued = state.queue.push(gbText, 0);
          if (!gbQueued) {
            finishPendingGoodbye(state, 0);
          } else {
            // Safety fallback in case TTS never delivers a terminal event.
            ctx.timeout(7000).then(function () {
              if (state.pendingGoodbye && (state.goodbyeGen || 0) === gbGen) {
                finishPendingGoodbye(state, 0);
              }
            }, function () {});
          }
          return;
        }
        if (!state.liveMode) state.listening = false;
        state.fsm.transition('thinking', 'committed');
        state.router.route(obj.text).catch(function (err) {
          console.error('[voice.orchestrator] router chain failed: ' + String(err && err.message || err));
        });
        return;
      }
      if (type === 'stt.partial') {
        state.lastPartial = typeof obj.text === 'string' ? obj.text : '';
        if (isTransientSttReset(state.lastError)) state.lastError = '';
        return;
      }
      if (type === 'stt.backend') {
        state.sttBackend = {
          active: obj.backend === 'whisper' ? 'whisper' : 'gemini',
          model: typeof obj.model === 'string' ? obj.model : '',
          fallback: obj.fallback === true,
        };
        return;
      }
      if (type === 'stt.fallback') {
        var fbMsg = isNonEmptyString(obj.message)
          ? obj.message
          : 'Gemini сейчас недоступен, перехожу на локальное распознавание речи.';
        state.sttBackend = {
          active: 'whisper',
          model: typeof obj.model === 'string' ? obj.model : 'faster-whisper:large-v3',
          fallback: true,
        };
        state.lastError = '';
        state.captions.push('status', fbMsg);
        if (state.liveMode) {
          state.queue.push(fbMsg, 1);
        }
        return;
      }
      if (type === 'stt.error') {
        var sttMsg = 'speech error: ' + String(obj.code || 'stt') + ' ' + String(obj.message || '');
        state.captions.push('error', sttMsg);
        var sttRaw = String(obj.message || obj.code || 'STT error').slice(0, 300);
        // Idle/transient 1008 aborts happen on Gemini Live STT rotation or pause;
        // don't latch them as a hard host error that keeps the red banner alive.
        if (!isTransientSttReset(sttRaw)) {
          state.lastError = sttRaw;
        }
        if (obj.code !== 'stt_net') {
          state.listening = false;
          state.liveMode = false;
        }
        state.fsm.transition(state.conn ? 'ready' : 'disconnected', 'stt-error');
        return;
      }
      if (type === 'tts.start') {
        state.fsm.transition('speaking', 'tts-start');
        return;
      }
      if (type === 'tts.audio' && obj.done === true && typeof obj.id === 'string') {
        state.queue.finish(obj.id);
        if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, 900);
        return;
      }
      if (type === 'tts.canceled' && typeof obj.id === 'string') {
        state.queue.finish(obj.id);
        if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, 0);
        return;
      }
      if (type === 'tts.error') {
        state.queue.finish(state.queue.active ? state.queue.active.id : null);
        var ttsDetail = typeof obj.message === 'string' && obj.message.length
          ? ': ' + obj.message.slice(0, 300) : '';
        state.lastError = String(obj.code || 'tts') + ttsDetail;
        state.captions.push('error', 'tts error: ' + state.lastError);
        if (state.pendingGoodbye && !state.queue.active) finishPendingGoodbye(state, 0);
        return;
      }
      if (type === 'session.state') {
        if (obj.state === 'listening') {
          if (isTransientSttReset(state.lastError)) state.lastError = '';
          state.fsm.transition('listening', 'peer');
        }
        if (obj.state === 'idle' && !state.listening && !state.liveMode) state.fsm.transition('ready', 'peer');
        return;
      }
      if (type === 'error') {
        var errDetail = String(obj.message || 'voice error' + (obj.code ? ' [' + obj.code + ']' : ''));
        state.captions.push('error', errDetail);
        state.lastError = errDetail.slice(0, 300);
        return;
      }
    }

    /* ================================================================== *
     * 10. Browser WebSocket upgrade route (/__dsh-voice/ws)
     * ================================================================== */
    // // VERIFY(webServer.registerUpgrade route shape) — verified dsh-host-webserver
    // //   types: WebUpgradeRoute {path, handler(req, socket, head)}; exact-path only,
    // //   duplicate paths throw, handler owns the raw socket. Inspect:
    // //   Service.listService webServer.
    function registerUpgrade(state) {
      var ws = state.svc.webServer;
      if (!ws) { console.log('[voice.orchestrator] webServer absent; ws route disabled'); return; }
      var disposer;
      try {
        disposer = ws.registerUpgrade({
          path: UPGRADE_PATH,
          handler: function (req, socket, head) { return onUpgrade(state, req, socket, head); },
        });
      } catch (err) {
        console.error('[voice.orchestrator] upgrade route failed: ' + String(err && err.message || err));
        return;
      }
      if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
    }
    function onUpgrade(state, req, socket, head) {
      try {
        var token = tokenFromUrl(req.url || '');
        if (!token || !consumeToken(state, token)) {
          refuseSocket(socket, 'invalid or expired token');
          return;
        }
        if (!state.helper.alive || !state.helper.ready) {
          refuseSocket(socket, 'helper not ready');
          return;
        }
        if (state.conn && !state.conn.closed) {
          refuseSocket(socket, 'one connection at a time');
          return;
        }
        // // VERIFY(helper parses the reconstructed upstream request bytes and answers
        // //   101 via the tunnel — PROTOCOL §3: socket.attach precedes tunnel bytes;
        // //   host rebuilds the request line + raw headers + trailing head bytes)
        state.conn = { idx: CONN_IDX, socket: socket, closed: false };
        writeCtrl(state, { type: 'socket.attach', connId: CONN_NAME, url: req.url || UPGRADE_PATH });
        var requestBytes = buildRequestBytes(req, head);
        tunnelWrite(state, CONN_IDX, requestBytes);
        socket.on('data', function (chunk) {
          if (state.conn && state.conn.socket === socket && !state.conn.closed) {
            tunnelWrite(state, CONN_IDX, chunk);
          }
        });
        socket.on('error', function (e) {
          console.error('[voice.orchestrator] socket error: ' + String(e && e.message || e));
        });
        socket.on('close', function () {
          if (state.conn && state.conn.socket === socket && !state.conn.closed) {
            state.conn.closed = true;
            writeCtrl(state, { type: 'socket.detach', connId: CONN_NAME });
            state.conn = null;
            state.fsm.transition('disconnected', 'socket-close');
          }
        });
        state.fsm.transition('ready', 'connect');
      } catch (err) {
        console.error('[voice.orchestrator] upgrade handler failed: ' + String(err && err.message || err));
        refuseSocket(socket, 'internal error');
      }
    }
    function refuseSocket(socket, reason) {
      try {
        var body = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
        socket.write(enc.encode(body));
        socket.end();
        socket.destroy();
      } catch (e) { try { socket.destroy(); } catch (e2) { /* ignore */ } }
      console.log('[voice.orchestrator] refused ws: ' + reason);
    }
    function buildRequestBytes(req, head) {
      var parts = [];
      parts.push(enc.encode(String(req.method || 'GET') + ' ' + String(req.url || '/') + ' HTTP/' + String(req.httpVersion || '1.1') + '\r\n'));
      var raw = req.rawHeaders || [];
      var line = '';
      for (var i = 0; i + 1 < raw.length; i += 2) {
        line += String(raw[i]) + ': ' + String(raw[i + 1]) + '\r\n';
      }
      parts.push(enc.encode(line + '\r\n'));
      if (head && head.length) parts.push(head);
      var total = 0;
      for (var j = 0; j < parts.length; j++) total += parts[j].length;
      var out = new Uint8Array(total);
      var off = 0;
      for (var k = 0; k < parts.length; k++) { out.set(parts[k], off); off += parts[k].length; }
      return out;
    }
    function closeConn(state, code) {
      if (state.conn && !state.conn.closed) {
        state.conn.closed = true;
        try { state.conn.socket.end(); state.conn.socket.destroy(); } catch (e) { /* ignore */ }
        writeCtrl(state, { type: 'socket.detach', connId: CONN_NAME });
        state.conn = null;
      }
      state.fsm.transition('disconnected', 'conn-close-' + code);
    }

    /* ================================================================== *
     * 11. One-time handshake tokens (voice.handshake RPC)
     * ================================================================== */
    function pruneTokens(state) {
      var now = Date.now();
      for (var entry of state.tokens) {
        if (entry[1] < now) state.tokens.delete(entry[0]);
      }
    }
    function mintToken(state) {
      pruneTokens(state);
      var token = makeToken();
      state.tokens.set(token, Date.now() + TOKEN_TTL_MS);
      return token;
    }
    function consumeToken(state, token) {
      var expires = state.tokens.get(token);
      if (expires === undefined) return false;
      state.tokens.delete(token);
      return Date.now() < expires;
    }

    /* ================================================================== *
     * 12. Tunnel writer (host -> helper binary records + injected frames)
     * ================================================================== */
    var tunnel = {
      write: function (connIdx, payload) {
        var h = state.helper.handle;
        if (!h || !h.stdin || !state.helper.alive) return false;
        try { h.stdin.write(tunnel.encoder.record(connIdx, payload)); return true; }
        catch (e) { return false; }
      },
      encoder: null,
      // browser-style C->S messages injected by the HOST (tts.speak, listen.*,
      // tts.cancel) ride the tunnel in bare JSON payload form; the helper parses
      // records whose first byte is '{' are interpreted like host-injected WS text frames.
      // // VERIFY(helper accepts host-injected browser-style frames without a
      // //   masking WS frame — W1 must treat first-byte-{ records accordingly)
      sendJson: function (msg) {
        if (!state.conn || state.conn.closed) return false;
        return tunnel.write(CONN_IDX, enc.encode(JSON.stringify(msg)));
      },
    };
    tunnel.encoder = new TunnelEncoder();
    function tunnelWrite(state, connIdx, payload) { return tunnel.write(connIdx, payload); }

    /* ================================================================== *
     * 13. Settings namespace 'voice' (PROTOCOL §4 defaults)
     * ================================================================== */
    // // VERIFY(settings.register schema construct) — dsh-settings resolve() CALLS
    // //   schema(mergedValue) (lib/types/index.js line ~520), so a callable identity
    // //   function with a .toJSON() description is accepted in place of a schemastery
    // //   Schema object (no schema builder can be pulled into the sandbox). If the
    // //   runtime rejects the shape, registration fails here and every voice.config
    // //   RPC degrades to 'unavailable' — nothing else is affected.
    // //   Inspect: Service.listService settings. Also note: PROTOCOL §4 lists the
    // //   namespace fields. The helper path is derived from this installed plugin
    // //   instead of being user-configurable through the browser control plane.
    var VOICE_DEFAULTS = {
      enabled: true,
      mode: 'ptt',
      voiceName: 'Kore',
      ttsModel: 'gemini-3.8-flash-lite-tts',
      language: 'ru',
      ttsGenderFilter: 'all',
      speakerMuted: false,
      speechRate: 1,
      sttModel: 'gemini-transcribe-live-1',
      sttLanguage: undefined,
      vadSensitivity: 0.5,
      bargeInEnabled: true,
      dailyCreditCap: undefined,
      autoSpeakReports: false,
      fastChat: true,
      hotkey: '',
    };
    var VOICE_TYPES = {
      enabled: { type: 'boolean', description: 'Master switch for the voice layer' },
      mode: { type: 'string', description: 'push-to-talk or always-on (v1: ptt)' },
      voiceName: { type: 'string', description: 'Gemini voice: Kore, Puck, Charon, Fenrir, Aoede or Zephyr' },
      ttsModel: { type: 'string', description: 'TTS model: Gemini model id or cartesia:<callable model>' },
      language: { type: 'string', description: 'TTS language code (e.g. ru, en, de, fr, ...) or auto' },
      ttsGenderFilter: { type: 'string', description: 'Voice picker gender filter and grammatical gender: all, female or male' },
      speakerMuted: { type: 'boolean', description: 'Mute TTS speaker playback in client dock' },
      speechRate: { type: 'number', description: 'TTS playback speed multiplier (0.5..2.5, default 1)' },
      sttModel: { type: 'string', description: 'Gemini Live transcription model' },
      sttLanguage: { type: 'string', description: 'Optional STT language hint' },
      vadSensitivity: { type: 'number', description: 'Voice activity detection sensitivity 0..1' },
      bargeInEnabled: { type: 'boolean', description: 'Interrupt TTS playback automatically when the user starts speaking' },
      dailyCreditCap: { type: 'number', description: 'Optional daily credit cap in credits' },
      autoSpeakReports: { type: 'boolean', description: 'Speak thread/goal status announcements' },
      fastChat: { type: 'boolean', description: 'Live voice uses a fast conversational model call; explicit work is delegated to the agent' },
      hotkey: { type: 'string', description: 'Global push-to-talk hotkey' },
    };
    function makeSettingsSchema(defs) {
      var fn = function identityResolver(value) { return value; };
      fn.toJSON = function () {
        var props = {};
        for (var key of Object.keys(defs)) props[key] = defs[key];
        return { type: 'object', description: 'voice layer settings', properties: props };
      };
      return fn;
    }
    function readVoice(state) {
      var svc = state.svc.settings;
      var base = {};
      for (var key of Object.keys(VOICE_DEFAULTS)) base[key] = VOICE_DEFAULTS[key];
      var v = null;
      if (svc) {
        try { v = svc.get('voice'); } catch (e) { v = null; }
      }
      // Precedence: built-in defaults < legacy settings namespace < persisted
      // per-user overrides. DSH 0.3 removed the legacy namespace register/get
      // API, so state.voiceOverrides (restored from voice-mode-settings.json at
      // startup) is the durable source there.
      var merged = base;
      if (v && typeof v === 'object') merged = Object.assign({}, base, v);
      if (state.voiceOverrides && typeof state.voiceOverrides === 'object') {
        merged = Object.assign({}, merged, state.voiceOverrides);
      }
      var out = {};
      for (var k of Object.keys(VOICE_DEFAULTS)) {
        var raw = merged[k];
        var def = VOICE_DEFAULTS[k];
        if (typeof def === 'boolean') out[k] = raw === true;
        else if (typeof def === 'number') out[k] = (typeof raw === 'number' && isFinite(raw)) ? raw : def;
        else out[k] = (typeof raw === 'string') ? raw : def;
      }
      // Cartesia retired sonic-2 (the TTS endpoint returns HTTP 400 "Model
      // sunsetted"). Migrate persisted/old UI values to the current catalog
      // model so a stale selection cannot wedge the next spoken reply.
      if (out.ttsModel === 'cartesia:sonic-2' || out.ttsModel === 'cartesia:sonic-latest' ||
          out.ttsModel === 'cartesia:sonic-turbo' || out.ttsModel === 'cartesia:sonic') {
        out.ttsModel = 'cartesia:sonic-3.6';
      }
      return out;
    }
    function voiceSettingsFilePath() {
      try {
        var path = require('node:path');
        var os = require('node:os');
        var override = (typeof process !== 'undefined' && process.env && process.env.DSH_VOICE_SETTINGS_PATH) || '';
        if (override) return String(override);
        return path.join(os.homedir(), '.dsh', 'voice-mode-settings.json');
      } catch (e) {
        return '';
      }
    }
    function loadPersistedVoiceSettings() {
      try {
        var fs = require('node:fs');
        var file = voiceSettingsFilePath();
        if (!file || !fs.existsSync(file)) return {};
        var parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        var raw = (parsed && typeof parsed === 'object' && parsed.settings && typeof parsed.settings === 'object')
          ? parsed.settings : (parsed && typeof parsed === 'object' ? parsed : {});
        var out = {};
        for (var key of Object.keys(VOICE_DEFAULTS)) {
          if (hasOwn(raw, key) && raw[key] !== undefined) out[key] = raw[key];
        }
        if (Object.keys(out).length) console.log('[voice.orchestrator] persisted voice settings restored (' + Object.keys(out).length + ' fields)');
        return out;
      } catch (err) {
        console.error('[voice.orchestrator] persisted settings read failed: ' + String(err && err.message || err));
        return {};
      }
    }
    function savePersistedVoiceSettings(state) {
      try {
        var fs = require('node:fs');
        var path = require('node:path');
        var file = voiceSettingsFilePath();
        if (!file) return false;
        var voice = readVoice(state);
        var settings = {};
        for (var key of Object.keys(VOICE_DEFAULTS)) {
          if (typeof voice[key] !== 'undefined') settings[key] = voice[key];
        }
        var payload = JSON.stringify({
          version: 1,
          updatedAt: new Date().toISOString(),
          settings: settings,
        }, null, 2) + '\n';
        var dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true });
        var tmp = file + '.tmp';
        fs.writeFileSync(tmp, payload, 'utf8');
        try { fs.renameSync(tmp, file); }
        catch (renameErr) {
          fs.writeFileSync(file, payload, 'utf8');
          try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
        }
        return true;
      } catch (err) {
        console.error('[voice.orchestrator] persisted settings write failed: ' + String(err && err.message || err));
        return false;
      }
    }
    function registerSettings(state) {
      var svc = state.svc.settings;
      if (!svc) { console.log('[voice.orchestrator] settings service absent'); return; }
      if (typeof svc.register !== 'function') {
        // DSH 0.3 removed this legacy namespace API in favor of Config-derived
        // forms. Do not fail activation; provider settings still reach the
        // helper through the environment and voice.config.* remains usable.
        state.settingsRegistered = false;
        return;
      }
      try {
        svc.register('voice', makeSettingsSchema(VOICE_TYPES), { base: copyJson(VOICE_DEFAULTS) });
        state.settingsRegistered = true;
      } catch (err) {
        // a duplicate namespace or a rejected schema degrades gracefully
        console.error('[voice.orchestrator] settings register failed: ' + String(err && err.message || err));
        state.settingsRegistered = false;
      }
    }

    /* ================================================================== *
     * 14. RPC surface (harness.handle — package-private Client->Host JSON)
     * ================================================================== */
    // // VERIFY(harness.handle(method, handler)) — verified dsh-cordis-host-runner
    // //   guard.js: validates the method name, clone-wraps the result; returns the
    // //   disposer. Inspect: Builtin.listBuiltins (host).
    var WHISPER_MODEL_SIZES = {
      'large-v3': '~3 ГБ',
      small: '~460 МБ',
      base: '~145 МБ',
      tiny: '~75 МБ',
    };
    var STT_STATUS_TTL_MS = 60 * 1000;
    function findWhisperModelInCache(modelName) {
      try {
        var fs = require('node:fs');
        var os = require('node:os');
        var path = require('node:path');
        var roots = [];
        if (typeof process !== 'undefined' && process.env) {
          if (process.env.HUGGINGFACE_HUB_CACHE) roots.push(process.env.HUGGINGFACE_HUB_CACHE);
          if (process.env.HF_HUB_CACHE) roots.push(process.env.HF_HUB_CACHE);
          if (process.env.HF_HOME) roots.push(path.join(process.env.HF_HOME, 'hub'));
        }
        roots.push(path.join(os.homedir(), '.cache', 'huggingface', 'hub'));
        var repoDir = 'models--Systran--faster-whisper-' + modelName;
        for (var i = 0; i < roots.length; i++) {
          var snapsDir = path.join(roots[i], repoDir, 'snapshots');
          if (!fs.existsSync(snapsDir)) continue;
          var entries = fs.readdirSync(snapsDir);
          for (var j = 0; j < entries.length; j++) {
            var binPath = path.join(snapsDir, entries[j], 'model.bin');
            if (fs.existsSync(binPath)) return true;
          }
        }
      } catch (_) { /* ignore */ }
      return false;
    }
    function detectLocalSttStatus(state, refresh) {
      var now = Date.now();
      if (!refresh && state.sttStatusCache && (now - state.sttStatusCache.ts) < STT_STATUS_TTL_MS) {
        return state.sttStatusCache.value;
      }
      var models = {};
      var modelNames = Object.keys(WHISPER_MODEL_SIZES);
      for (var i = 0; i < modelNames.length; i++) {
        var name = modelNames[i];
        models[name] = {
          installed: findWhisperModelInCache(name),
          approxSize: WHISPER_MODEL_SIZES[name],
        };
      }
      var result = {
        ok: true,
        pythonFound: false,
        python: '',
        fasterWhisperInstalled: false,
        cudaAvailable: false,
        models: models,
        installCommand: 'pip install faster-whisper',
      };
      try {
        var fs = require('node:fs');
        var os = require('node:os');
        var path = require('node:path');
        var cp = require('node:child_process');
        var candidates = [];
        if (typeof process !== 'undefined' && process.env && process.env.DSH_WHISPER_PYTHON) {
          candidates.push(String(process.env.DSH_WHISPER_PYTHON));
        }
        var venvWin = path.join(os.homedir(), '.dsh', 'whisper-venv', 'Scripts', 'python.exe');
        var venvPosix = path.join(os.homedir(), '.dsh', 'whisper-venv', 'bin', 'python');
        if (fs.existsSync(venvWin)) candidates.push(venvWin);
        if (fs.existsSync(venvPosix)) candidates.push(venvPosix);
        var anaconda = 'C:\\ProgramData\\anaconda3\\python.exe';
        if (fs.existsSync(anaconda)) candidates.push(anaconda);
        candidates.push('python', 'python3');

        var probeCode =
          'import importlib.util, json; ' +
          'fw = importlib.util.find_spec("faster_whisper") is not None; ' +
          'cuda = False; ' +
          'exec("try:\\n import ctranslate2\\n cuda = bool(ctranslate2.get_supported_compute_types(\'cuda\'))\\nexcept Exception:\\n pass") if fw else None; ' +
          'print(json.dumps({"fw": fw, "cuda": cuda}))';
        for (var c = 0; c < candidates.length; c++) {
          var py = candidates[c];
          if (!py) continue;
          var r = cp.spawnSync(py, ['-c', probeCode], {
            encoding: 'utf8',
            timeout: 5000,
            windowsHide: true,
          });
          if (r && r.status === 0 && r.stdout) {
            result.pythonFound = true;
            result.python = py;
            try {
              var parsed = JSON.parse(String(r.stdout).trim().split('\n').pop());
              result.fasterWhisperInstalled = !!parsed.fw;
              result.cudaAvailable = !!parsed.cuda;
            } catch (_) {}
            if (result.fasterWhisperInstalled) break;
          }
        }
      } catch (_) { /* ignore */ }
      state.sttStatusCache = { ts: now, value: result };
      return result;
    }
    function registerRpc(state) {
      var handlers = {
        'voice.handshake': function () {
          return { ok: true, token: mintToken(state), expiresIn: TOKEN_TTL_MS / 1000 };
        },
        'voice.state.get': function () {
          return { ok: true, state: snapshotState(state) };
        },
        'voice.listen.start': function (args) {
          var v = readVoice(state);
          if (!v.enabled) return { ok: false, error: { code: 'disabled', message: 'voice disabled' } };
          if (!state.conn || state.conn.closed) return { ok: false, error: { code: 'no_session', message: 'no active voice session' } };
          var msg = { type: 'listen.start', commit: 'vad' };
          if (args && (args.commit === 'manual' || args.commit === 'vad')) msg.commit = args.commit;
          if (args && args.ifNeeded) msg.ifNeeded = true;
          if (args && isNonEmptyString(args.language)) msg.language = args.language;
          if (args && isNonEmptyString(args.sessionId)) {
            state.boundSessionId = args.sessionId;
            state.conversationId = args.sessionId;
          }
          state.liveMode = !(args && args.mode === 'ptt');
          if (state.liveMode) ensureCallSession(state);
          state.lastError = '';
          state.lastPartial = '';
          tunnel.sendJson(msg);
          state.listening = true;
          state.fsm.transition('listening', 'rpc-listen-start');
          return { ok: true };
        },
        'voice.listen.stop': function () {
          state.liveMode = false;
          state.listening = false;
          state.lastPartial = '';
          if (!state.conn || state.conn.closed) return { ok: false, error: { code: 'no_session', message: 'no active voice session' } };
          tunnel.sendJson({ type: 'listen.stop' });
          state.fsm.transition('ready', 'rpc-listen-stop');
          return { ok: true };
        },
        'voice.listen.pause': function () {
          // Pause STT upstream while keeping the live call & bound session alive.
          state.listening = false;
          state.lastPartial = '';
          if (!state.conn || state.conn.closed) return { ok: true };
          tunnel.sendJson({ type: 'listen.stop' });
          state.fsm.transition('ready', 'rpc-listen-pause');
          return { ok: true };
        },
        'voice.call.stop': function () {
          if (state.voiceChat) state.voiceChat.cancel('call-stop');
          state.pendingGoodbye = false;
          state.goodbyeGen = (state.goodbyeGen || 0) + 1;
          state.liveMode = false;
          state.listening = false;
          state.lastPartial = '';
          finalizeCallSession(state, 'stop');
          if (state.conn && !state.conn.closed) {
            tunnel.sendJson({ type: 'listen.stop' });
            state.queue.cancelAll();
            state.fsm.transition('ready', 'rpc-call-stop');
          } else {
            state.queue.pending.length = 0;
            state.queue.active = null;
          }
          return { ok: true };
        },
        'voice.calls.list': function (args) {
          loadCallSummariesFromDisk(state);
          var filterSid = (args && isNonEmptyString(args.sessionId)) ? String(args.sessionId) : '';
          var list = state.callSummaries || [];
          if (filterSid) {
            list = list.filter(function (c) { return c && c.sessionId === filterSid; });
          }
          return { ok: true, dir: voiceCallsDir(), calls: list.map(function (c) {
            return {
              id: c.id, status: c.status, startedAt: c.startedAt, endedAt: c.endedAt,
              reason: c.reason, sessionId: c.sessionId, count: c.count,
              summary: c.summary, fileName: c.fileName, filePath: c.filePath,
            };
          }) };
        },
        'voice.calls.get': function (args) {
          var id = args && typeof args.id === 'string' ? args.id : '';
          var list = state.callSummaries || [];
          var found = id ? list.find(function (c) { return c.id === id; }) : (state.lastCallSummary || list[0] || null);
          if (!found) {
            loadCallSummariesFromDisk(state);
            list = state.callSummaries || [];
            found = id ? list.find(function (c) { return c.id === id; }) : (state.lastCallSummary || list[0] || null);
          }
          if (!found) return { ok: false, error: { code: 'not_found', message: 'call summary not found' } };
          return { ok: true, call: found };
        },
        'voice.calls.dismiss': function () {
          state.lastCallSummary = null;
          return { ok: true };
        },
        'voice.session.bind': function (args) {
          var prevSid = state.boundSessionId;
          var sid = args && typeof args.sessionId === 'string' && args.sessionId.length ? args.sessionId : null;
          state.boundSessionId = sid;
          if (sid) state.conversationId = sid;
          if (prevSid && sid && prevSid !== sid && state.voiceChat) {
            state.voiceChat.reset('session-switch');
          }
          return { ok: true, sessionId: state.boundSessionId };
        },
        'voice.error.clear': function () {
          state.lastError = '';
          return { ok: true };
        },
        'voice.tts.cancel': function () {
          if (state.conn && !state.conn.closed) {
            state.queue.cancelAll();
          } else {
            state.queue.pending.length = 0;
            state.queue.active = null;
          }
          if (state.liveMode) {
            state.fsm.transition('listening', 'rpc-tts-cancel');
          } else if (state.conn && !state.conn.closed) {
            state.fsm.transition('ready', 'rpc-tts-cancel');
          }
          return { ok: true };
        },
        'voice.agent.cancel': function (args) {
          if (state.voiceChat) state.voiceChat.cancel('agent-cancel');
          var targetId = (args && isNonEmptyString(args.id))
            ? args.id
            : (state.agentProgress && state.agentProgress.sessionId) || state.boundSessionId || state.conversationId;
          if (!isNonEmptyString(targetId)) {
            releaseThinking(state, null, 'agent-cancel');
            return { ok: false, code: 'no_such_thread' };
          }
          return state.threads.interrupt(targetId).then(function (r) {
            releaseThinking(state, null, 'agent-cancel');
            return r;
          });
        },
        'voice.tts.say': function (args) {
          if (!args || !isNonEmptyString(args.text)) return { ok: false, error: { code: 'bad_args', message: 'text expected' } };
          state.queue.push(args.text, clampInt(args.priority, 0, 3, 0));
          return { ok: true, id: state.queue.active ? state.queue.active.id : null };
        },
        'voice.threads.list': function () {
          return state.threads.refresh().then(function () {
            return { ok: true, threads: state.threads.rows() };
          });
        },
        'voice.thread.create': function (args) {
          var title = args && typeof args.title === 'string' ? args.title : '';
          var text = args && typeof args.text === 'string' ? args.text : '';
          return state.threads.create(title, text);
        },
        'voice.thread.message': function (args) {
          if (!args || !isNonEmptyString(args.id)) return { ok: false, code: 'bad_args', message: 'id expected' };
          return state.threads.message(args.id, args.text || '');
        },
        'voice.thread.interrupt': function (args) {
          if (!args || !isNonEmptyString(args.id)) return { ok: false, code: 'bad_args', message: 'id expected' };
          return state.threads.interrupt(args.id);
        },
        'voice.history.recent': function (args) {
          var n = args && typeof args.limit === 'number' ? Math.floor(args.limit) : undefined;
          return { ok: true, captions: state.captions.recent(n), partial: state.lastPartial || '' };
        },
        'voice.config.get': function () {
          return { ok: true, config: readVoice(state) };
        },
        'voice.config.set': function (args) {
          var svc = state.svc.settings;
          if (!args || typeof args.patch !== 'object' || args.patch === null) {
            return { ok: false, error: { code: 'bad_args', message: 'patch expected' } };
          }
          // A deliberate model/voice change supersedes the previous TTS/STT
          // error; leaving lastError latched would make the client's periodic
          // refresh flash the old red strip during the neutral switch.
          state.lastError = '';
          var prevVoice = readVoice(state);
          var needsRestart = (
            (hasOwn(args.patch, 'voiceName') && args.patch.voiceName !== prevVoice.voiceName) ||
            (hasOwn(args.patch, 'ttsModel') && args.patch.ttsModel !== prevVoice.ttsModel) ||
            (hasOwn(args.patch, 'sttModel') && args.patch.sttModel !== prevVoice.sttModel) ||
            (hasOwn(args.patch, 'language') && args.patch.language !== prevVoice.language)
          );
          if (!state.settingsRegistered || !svc || typeof svc.update !== 'function') {
            state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, args.patch);
            if (needsRestart && (state.helper.alive || state.helper.starting)) {
              closeConn(state, 1000);
              stopHelper(state);
            }
            applyPowerState(state);
            savePersistedVoiceSettings(state);
            return Promise.resolve({ ok: true, config: readVoice(state) });
          }
          return svc.update('voice', args.patch).then(function () {
            // Keep the local durable snapshot in sync with the settings
            // namespace (otherwise stale restored overrides would mask a later
            // legacy svc.update result in readVoice).
            state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, args.patch);
            if (needsRestart && (state.helper.alive || state.helper.starting)) {
              closeConn(state, 1000);
              stopHelper(state);
            }
            applyPowerState(state);
            savePersistedVoiceSettings(state);
            return { ok: true, config: readVoice(state) };
          }).catch(function (err) {
            return { ok: false, error: { code: 'update_failed', message: String(err && err.message || err) } };
          });
        },
        'voice.tts.voices': function (args) {
          var provider = args && typeof args.provider === 'string' ? args.provider : '';
          var model = args && typeof args.model === 'string' ? args.model : '';
          if (provider !== 'cartesia' && model.indexOf('cartesia:') !== 0) {
            return { ok: true, provider: provider || 'gemini', voices: [], total: 0, cached: false };
          }
          return fetchCartesiaVoices(state, !!(args && args.refresh)).then(function (result) {
            return {
              ok: true,
              provider: 'cartesia',
              voices: result.voices,
              total: result.voices.length,
              cached: result.cached,
            };
          }, function (err) {
            return {
              ok: false,
              error: { code: 'voices_unavailable', message: String(err && err.message || err) },
            };
          });
        },
        'voice.stt.status': function (args) {
          return detectLocalSttStatus(state, !!(args && args.refresh));
        },
        'voice.diag.ping': function () {
          return {
            ok: true,
            pong: true,
            ts: Date.now(),
            fsm: state.fsm.phase,
            helper: { running: state.helper.alive, ready: state.helper.ready, pid: state.helper.pid, failed: state.helper.failed },
            conn: !!(state.conn && !state.conn.closed),
            queue: { pending: state.queue.pending.length, active: !!state.queue.active },
            threads: state.threads.registry.size,
            activeThreads: state.threads.rows(),
            recentCaptions: state.captions.recent(20),
            lastCallSummary: state.lastCallSummary ? {
              id: state.lastCallSummary.id,
              status: state.lastCallSummary.status,
              count: state.lastCallSummary.count,
              filePath: state.lastCallSummary.filePath,
              summary: state.lastCallSummary.summary,
            } : null,
            tokens: state.tokens.size,
            router: state.routeDiag,
          };
        },
      };
      var names = Object.keys(handlers);
      // Transport A (static composition): plain JSON-over-HTTP routes on the
      // harness's own server — same-origin fetch from the client half. One
      // prefix route; method comes from the path suffix. Works in BOTH modes.
      var wsSvc = state.svc.webServer;
      if (wsSvc && typeof wsSvc.register === 'function') {
        try {
          var routeDisposer = wsSvc.register({
            kind: 'prefix',
            path: '/__dsh-voice/rpc',
            handler: function (req, res) { return handleRpcHttp(state, req, res, handlers); },
          });
          if (typeof routeDisposer === 'function') ctx.effect(function () { return routeDisposer; });
        } catch (err) {
          console.error('[voice.orchestrator] rpc http route failed: ' + String(err && err.message || err));
        }
      }
      // Transport B (dynamic runner): package-private host.call plumbing.
      if (typeof harness !== 'undefined' && harness && typeof harness.handle === 'function') {
        ctx.effect(function () {
          for (var i = 0; i < names.length; i++) {
            (function (name) {
              var disposer = harness.handle(name, function (args) {
                var fn = handlers[name];
                return Promise.resolve().then(function () { return fn(args); }).catch(function (err) {
                  return { ok: false, error: { code: 'handler_error', message: String(err && err.message || err) } };
                });
              });
              batchDisposers.push(disposer);
            })(names[i]);
          }
          return function () {
            for (var j = 0; j < batchDisposers.length; j++) {
              try { if (batchDisposers[j]) batchDisposers[j](); } catch (e) { /* ignore */ }
            }
            batchDisposers.length = 0;
          };
        });
      }
    }
    function handleRpcHttp(state, req, res, handlers) {
      // POST /__dsh-voice/rpc/<method>  body: JSON args  → JSON result
      var urlPath = String(req.url || '');
      var qIdx = urlPath.indexOf('?');
      if (qIdx >= 0) urlPath = urlPath.slice(0, qIdx);
      var methodName = urlPath.replace(/^\/__dsh-voice\/rpc\/?/, '');
      function reply(status, obj) {
        try {
          var bodyText = JSON.stringify(obj);
          res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyText) });
          res.end(bodyText);
        } catch (e) { try { res.end(); } catch (e2) { /* ignore */ } }
      }
      if (req.method !== 'POST') { reply(405, { ok: false, error: { code: 'method_not_allowed', message: 'POST expected' } }); return; }
      var headers = req.headers || {};
      var remoteAddress = req.socket && req.socket.remoteAddress;
      if (!isLoopbackAddress(remoteAddress)) {
        reply(403, { ok: false, error: { code: 'loopback_required', message: 'voice RPC is local-only' } });
        return;
      }
      var host = String(headers.host || '');
      if (!isLoopbackHost(host)) {
        reply(403, { ok: false, error: { code: 'loopback_host_required', message: 'localhost host required' } });
        return;
      }
      var origin = String(headers.origin || '');
      var fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
      // DSH Desktop proxies dsh-app://app requests through Electron's main
      // process: it strips Origin/Sec-Fetch-Site and replaces the private host
      // session cookie before the request reaches this already-authenticated
      // loopback route. Allow exactly that headerless shape; browser-originated
      // requests still have to carry a same-origin Origin below.
      var electronForwarded = !origin && !fetchSite;
      if (!electronForwarded && (!origin || (origin !== 'http://' + host && origin !== 'https://' + host))) {
        reply(403, { ok: false, error: { code: 'origin_denied', message: 'same-origin request required' } });
        return;
      }
      if (fetchSite && fetchSite !== 'same-origin') {
        reply(403, { ok: false, error: { code: 'origin_denied', message: 'cross-site request denied' } });
        return;
      }
      var contentType = String(headers['content-type'] || '').toLowerCase();
      if (contentType.indexOf('application/json') !== 0) {
        reply(415, { ok: false, error: { code: 'content_type_required', message: 'application/json expected' } });
        return;
      }
      var fn = handlers[methodName];
      if (!fn) { reply(404, { ok: false, error: { code: 'no_such_method', message: methodName || '(empty)' } }); return; }
      var chunks = [];
      var total = 0;
      var done = false;
      req.on('data', function (c) {
        total += c.length;
        if (total > 1048576) { if (!done) { done = true; reply(413, { ok: false, error: { code: 'too_large', message: 'body > 1MiB' } }); req.destroy(); } return; }
        chunks.push(c);
      });
      req.on('end', function () {
        if (done) return;
        done = true;
        var args = null;
        var raw = Buffer.concat(chunks).toString('utf8');
        if (raw.length) { try { args = JSON.parse(raw); } catch (e) { reply(400, { ok: false, error: { code: 'bad_json', message: String(e && e.message || e) } }); return; } }
        Promise.resolve().then(function () { return fn(args); }).then(function (value) {
          reply(200, value === undefined ? { ok: true } : value);
        }, function (err) {
          reply(200, { ok: false, error: { code: 'handler_error', message: String(err && err.message || err) } });
        });
      });
      req.on('error', function () { if (!done) { done = true; try { res.destroy(); } catch (e) { /* ignore */ } } });
    }
    function snapshotState(state) {
      var v = state.voice || readVoice(state);
      return {
        phase: state.fsm.phase,
        muted: state.muted,
        listening: state.listening,
        liveMode: state.liveMode === true,
        partial: state.lastPartial || '',
        lastError: state.lastError || '',
        boundSessionId: state.boundSessionId || null,
        agentProgress: state.agentProgress || null,
        chatProgress: state.chatProgress || null,
        chat: state.chatDiag || null,
        captions: state.captions.recent(50),
        speaking: state.queue.active ? state.queue.active.text : '',
        helper: { running: state.helper.alive, ready: state.helper.ready, pid: state.helper.pid },
        models: {
          stt: v.sttModel || VOICE_DEFAULTS.sttModel,
          tts: v.ttsModel || VOICE_DEFAULTS.ttsModel,
          voice: v.voiceName || VOICE_DEFAULTS.voiceName,
          language: v.language || VOICE_DEFAULTS.language,
        },
        sttBackend: state.sttBackend || null,
        filters: {
          gender: v.ttsGenderFilter || VOICE_DEFAULTS.ttsGenderFilter,
        },
        speakerMuted: v.speakerMuted === true,
        bargeInEnabled: v.bargeInEnabled !== false,
        lastCallSummary: state.lastCallSummary || null,
        speechRate: (typeof v.speechRate === 'number' && isFinite(v.speechRate)) ? Math.max(0.5, Math.min(2.5, v.speechRate)) : 1,
        providers: (function () {
          var env = (typeof process !== 'undefined' && process.env) ? process.env : {};
          var credText = '';
          try {
            var _fs = require('node:fs');
            var _os = require('node:os');
            var _path = require('node:path');
            var credPath = _path.join(_os.homedir(), '.dsh', '.credentials.yaml');
            if (_fs.existsSync(credPath)) credText = _fs.readFileSync(credPath, 'utf8');
          } catch (_) { /* ignore */ }
          var hasKey = function (names) {
            for (var i = 0; i < names.length; i++) {
              var n = names[i];
              if (env[n] && String(env[n]).trim()) return true;
              if (credText && new RegExp('^\\s*' + n + '\\s*:\\s*["\']?\\S+', 'm').test(credText)) return true;
            }
            return false;
          };
          return {
            gemini: hasKey(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
            cartesia: hasKey(['CARTESIA_API_KEY']),
            elevenlabs: hasKey(['ELEVENLABS_API_KEY', 'XI_API_KEY']),
          };
        })(),
        threads: state.threads.rows().length,
        enabled: v.enabled,
        mode: v.mode,
        router: state.routeDiag,
      };
    }

    /* ================================================================== *
     * 14b. Cartesia voice catalog (all available voices, all languages)
     * ================================================================== */
    function normalizeCartesiaGender(gender) {
      var g = typeof gender === 'string' ? gender.trim().toLowerCase() : '';
      if (g === 'feminine' || g === 'female') return 'female';
      if (g === 'masculine' || g === 'male') return 'male';
      if (g === 'gender_neutral' || g === 'neutral') return 'neutral';
      return '';
    }
    function cartesiaVoiceLanguage(voice) {
      if (voice && typeof voice.language === 'string' && voice.language.trim()) {
        return voice.language.trim().toLowerCase();
      }
      // Newer API shape: exact locale lives in accents[].locale.
      if (voice && Array.isArray(voice.accents)) {
        for (var i = 0; i < voice.accents.length; i++) {
          var a = voice.accents[i];
          if (a && typeof a.locale === 'string' && a.locale.length) {
            return a.locale.split('-')[0].toLowerCase();
          }
        }
      }
      return '';
    }
    function normalizeCartesiaVoice(voice) {
      if (!voice || typeof voice !== 'object' || typeof voice.id !== 'string' || !voice.id) return null;
      var name = (typeof voice.name === 'string' && voice.name.trim()) ? voice.name.trim() : voice.id;
      return {
        id: voice.id,
        name: name,
        language: cartesiaVoiceLanguage(voice),
        gender: normalizeCartesiaGender(voice.gender),
      };
    }
    // Fetch the whole voice library, not a single language page: the product
    // filter used to show only the five hard-coded Russian voices. GET /voices
    // is paginated (100/page, 1037 voices at the time of writing), so follow
    // next_page to return every available voice with language + gender.
    function fetchCartesiaVoices(state, refresh) {
      var now = Date.now();
      if (!refresh && state.voiceCatalog && now - state.voiceCatalog.ts < CARTESIA_VOICES_TTL_MS) {
        return Promise.resolve({ voices: state.voiceCatalog.voices, cached: true });
      }
      var key = readCartesiaApiKey();
      if (!key) return Promise.reject(new Error('CARTESIA_API_KEY is not configured'));
      if (typeof fetch !== 'function') return Promise.reject(new Error('fetch is not available'));
      var items = [];
      var seen = {};
      var seenCursors = {};
      var pages = 0;
      function fetchPage(cursor) {
        pages += 1;
        var url = 'https://api.cartesia.ai/voices?limit=100' +
          (cursor ? '&starting_after=' + encodeURIComponent(cursor) : '');
        return fetch(url, {
          method: 'GET',
          headers: { 'X-API-Key': key, 'Cartesia-Version': CARTESIA_VOICES_VERSION },
        }).then(function (res) {
          if (!res.ok) {
            return res.text().then(function (txt) {
              throw new Error('Cartesia voices HTTP ' + res.status + ': ' + String(txt || '').slice(0, 240));
            });
          }
          return res.json();
        }).then(function (body) {
          var data = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
          for (var i = 0; i < data.length; i++) {
            var v = normalizeCartesiaVoice(data[i]);
            if (v && !seen[v.id]) {
              seen[v.id] = true;
              items.push(v);
            }
          }
          var next = body && typeof body.next_page === 'string' ? body.next_page : '';
          if (body && body.has_more && next && !seenCursors[next] && pages < 50) {
            seenCursors[next] = true;
            return fetchPage(next);
          }
          items.sort(function (a, b) {
            var la = a.language || 'zz';
            var lb = b.language || 'zz';
            if (la !== lb) return la < lb ? -1 : 1;
            var na = a.name.toLowerCase();
            var nb = b.name.toLowerCase();
            if (na === nb) return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
            return na < nb ? -1 : 1;
          });
          state.voiceCatalog = { ts: Date.now(), voices: items };
          return { voices: items, cached: false };
        });
      }
      return fetchPage(null);
    }

    /* ================================================================== *
     * 15. Dynamic Tool voice_say + /voice command
     * ================================================================== */
    // // VERIFY(harness.defineTool DSL + registerTool contract) — verified
    // //   dsh-cordis-host-runner guard.js: options {name?, description?,
    // //   parameters (root {type:'object', properties} + optional needs-array),
    // //   output {schema, render(args,value)->ContentBlock[], presentationMeta?},
    // //   execute(args,exec)->JSON}; registerTool(ctx, tool) returns the disposer.
    // //   Inspect: Builtin.listBuiltins (host) + Tool.listTools for conflicts.
    function registerTool(state) {
      var tool;
      var build = function () { return {
          name: 'voice_say',
          description: 'Queue a short spoken announcement (TTS). The orchestrator speaks it over the voice channel and mirrors it to captions.',
          parameters: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'The text to speak aloud (keep short)' },
              priority: { type: 'integer', description: '0 user reply, 1 ack, 2 status, 3 ambient (default 1)' },
            },
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                queued: { type: 'boolean' },
                id: { type: 'string' },
              },
            },
            render: function (args, value) {
              return [{ type: 'text', text: value.queued ? 'Announcement queued for voice.' : 'Voice is disabled / muted; announcement recorded to captions only.' }];
            },
          },
          execute: function (args) {
            if (!args || !isNonEmptyString(args.text)) return { queued: false, id: null };
            var queued = state.queue.push(args.text, clampInt(args.priority, 0, 3, 1));
            return { queued: queued, id: state.queue.active ? state.queue.active.id : null };
          },
        }; };
      // Dynamic runner: normalized+marked through the harness pair. Static
      // composition: plain tools.register with the same definition shape.
      if (typeof harness !== 'undefined' && harness && typeof harness.defineTool === 'function') {
        try {
          var tool = harness.defineTool(build());
          var disposer = harness.registerTool(ctx, tool);
          ctx.effect(function () { return disposer; });
        } catch (err) {
          console.error('[voice.orchestrator] tool register (dynamic) failed: ' + String(err && err.message || err));
        }
        return;
      }
      var toolsSvc = state.svc.tools;
      if (!toolsSvc || typeof toolsSvc.register !== 'function') {
        console.log('[voice.orchestrator] tools service absent; voice_say disabled');
        return;
      }
      try {
        var d2 = toolsSvc.register(build());
        if (typeof d2 === 'function') ctx.effect(function () { return d2; });
      } catch (err) {
        console.error('[voice.orchestrator] tool register (static) failed: ' + String(err && err.message || err));
      }
    }
    // // VERIFY(commands.register CommandDefinition) — verified dsh-commands types:
    // //   {name (no slash), description, handler(invocation)->CommandResult
    // //   {kind:'success'|'error', text?}}. Inspect: Service.listService commands.
    function registerCommand(state) {
      var cmds = state.svc.commands;
      if (!cmds) { console.log('[voice.orchestrator] commands service absent'); return; }
      var disposer;
      try {
        disposer = cmds.register({
          name: 'voice',
          description: 'Control the voice layer: /voice on|off|status|say <text>',
          handler: function (invocation) {
            var input = (invocation && typeof invocation.rawInput === 'string' ? invocation.rawInput : '').trim();
            var space = input.indexOf(' ');
            var sub = (space < 0 ? input : input.slice(0, space)).toLowerCase();
            var rest = space < 0 ? '' : input.slice(space + 1).trim();
            if (sub === 'on' || sub === 'off') {
              var nextEnabled = sub === 'on';
              var svc = state.svc.settings;
              if (!state.settingsRegistered || !svc || typeof svc.update !== 'function') {
                state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, { enabled: nextEnabled });
                applyPowerState(state);
                savePersistedVoiceSettings(state);
                return { kind: 'success', text: 'voice ' + (nextEnabled ? 'enabled' : 'powered off') };
              }
              return svc.update('voice', { enabled: nextEnabled }).then(function () {
                state.voiceOverrides = Object.assign({}, state.voiceOverrides || {}, { enabled: nextEnabled });
                applyPowerState(state);
                savePersistedVoiceSettings(state);
                return { kind: 'success', text: 'voice ' + (nextEnabled ? 'enabled' : 'powered off') };
              }).catch(function (err) {
                return { kind: 'error', text: String(err && err.message || err) };
              });
            }
            if (sub === 'status') {
              var s = snapshotState(state);
              return { kind: 'success', text: 'voice ' + s.phase + (s.muted ? ' (muted)' : '') + ', helper ' + (s.helper.ready ? 'ready' : 'down') + ', ' + s.threads + ' thread(s)' };
            }
            if (sub === 'say') {
              if (!rest) return { kind: 'error', text: '/voice say needs text' };
              state.queue.push(rest, 1);
              return { kind: 'success', text: 'speaking: ' + rest.slice(0, 60) };
            }
            return { kind: 'error', text: 'usage: /voice on|off|status|say <text>' };
          },
        });
      } catch (err) {
        console.error('[voice.orchestrator] command register failed: ' + String(err && err.message || err));
        return;
      }
      if (typeof disposer === 'function') ctx.effect(function () { return disposer; });
    }

    /* ================================================================== *
     * 16. Process-wide event wiring (announcements, priority 2)
     * ================================================================== */
    // // VERIFY(Host event payloads) — verified Event.listEvents: agent/status
    // //   {agent,status}, agent/error {agent,turn,step,error}, agent/turn-stopping
    // //   {agent,turn,signal} (serial), subagent/end {info:{id,stopReason}},
    // //   goal/changed {agent,change}. Only scalar leaves are read off live agents.
    function registerEvents(state) {
      ctx.on('agent/status', function (payload) {
        try {
          var agent = payload && payload.agent;
          var id = agent && typeof agent.id === 'string' ? agent.id : null;
          if (!id) return;
          var status = payload.status === 'running' ? 'running' : (payload.status === 'idle' ? 'idle' : 'unknown');
          var entry = state.threads.registry.get(id);
          if (entry) { entry.status = status; entry.lastActivity = Date.now(); }
          // conversation replies: when a watched thread's agent goes idle, speak
          // the last assistant text back (priority 0 user reply). Must run before
          // the status announce so the reply suppresses the "is idle" chatter.
          if (status === 'idle') {
            var w = state.replyWatch.get(id);
            if (w) {
              if (Date.now() - w.armedAt > REPLY_WATCH_MAX_MS) {
                state.replyWatch.delete(id);
                releaseThinking(state, id, 'reply-expired');
              } else {
                var spoke = state.threads.speakReply(id);
                // Guaranteed exit from `thinking` when a turn ends with no text
                // (tool-only, cancelled, empty reply) or when TTS is unavailable.
                if (!spoke && w.claimed) {
                  releaseThinking(state, id, 'empty-reply');
                }
              }
            } else if (state.agentProgress && state.agentProgress.sessionId === id) {
              releaseThinking(state, id, 'agent-idle');
            }
          }
          var ruStatus = status === 'running' ? 'выполняется' : (status === 'idle' ? 'готова' : status);
          state.threads.announce(id, 'status', 'Задача «' + threadName(state, id) + '» ' + ruStatus);
        } catch (e) { console.error('[voice.orchestrator] agent/status listener: ' + String(e && e.message || e)); }
      });
      ctx.on('agent/error', function (payload) {
        try {
          var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
          if (!id) return;
          state.threads.announce(id, 'error', 'Задача «' + threadName(state, id) + '» завершилась с ошибкой');
          state.captions.push('error', 'thread error: ' + threadName(state, id));
          state.replyWatch.delete(id);
          releaseThinking(state, id, 'agent-error');
        } catch (e) { console.error('[voice.orchestrator] agent/error listener: ' + String(e && e.message || e)); }
      });
      ctx.on('agent/turn-stopping', function (payload) {
        try {
          var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
          if (!id) return;
          var entry = state.threads.registry.get(id);
          if (entry) { entry.lastActivity = Date.now(); }
        } catch (e) { /* ignore */ }
      });
      ctx.on('subagent/end', function (info) {
        try {
          var childId = info && typeof info.id === 'string' ? info.id : null;
          if (!childId) return;
          var reason = info.stopReason === 'complete' ? 'finished' : 'settled';
          state.threads.announce(childId, 'end', 'Thread "' + threadName(state, childId) + '" ' + reason);
        } catch (e) { console.error('[voice.orchestrator] subagent/end listener: ' + String(e && e.message || e)); }
      });
      ctx.on('goal/changed', function (payload) {
        try {
          var id = payload && payload.agent && typeof payload.agent.id === 'string' ? payload.agent.id : null;
          if (!id) return;
          // // VERIFY(goal/changed change field vocabulary) — defensively read only
          // //   scalar fields; the change object shape is merge-extensible
          var label = '';
          var change = payload.change;
          if (change) {
            if (typeof change.action === 'string' && change.action.length) label = change.action;
            else if (typeof change.phase === 'string' && change.phase.length) label = change.phase;
            else label = 'changed';
          }
          state.threads.announce(id, 'goal', 'Goal ' + label + ' on "' + threadName(state, id) + '"');
        } catch (e) { /* ignore */ }
      });
      // / VERIFY(SessionEvent publication) — dsh-session publishes every committed
      // /   event to the process bus, scoped to its live session; listeners receive
      // /   (session, event) with event = {type, seq, time, data} (verified
      // /   dsh-session lib/types/index.js append(): callbackArgs = [this, event]).
      // /   This is how the web GUI streams live session events, so the watch can
      // /   accumulate the conversation's assistant text in real time.
      ctx.on('session/event', function (session, event) {
        try {
          var sid = session && typeof session.id === 'string' ? session.id : null;
          if (!sid) return;
          var w = state.replyWatch.get(sid);
          if (!w) {
            // If the user sends a typed text message in the bound chat while a
            // live voice call is active, watch the reply and speak it aloud.
            var activeSid = state.boundSessionId || state.conversationId;
            if (state.liveMode && activeSid && sid === activeSid) {
              var typed = extractTypedUserMessage(event);
              if (typed) {
                var newW = state.threads.armReply(sid, typed.id || ('typed-' + Date.now()));
                newW.claimed = true;
                newW.texts = [];
                state.conversationId = sid;
                if (state.voiceChat) state.voiceChat.remember('user', typed.text);
                recordCallEntry(state, 'user', typed.text, 'typed');
                if (!state.queue.active) {
                  var ackLang = state.voice && typeof state.voice.language === 'string'
                    ? state.voice.language.trim().toLowerCase().split('-')[0] : 'ru';
                  var ack = ackLang === 'en' ? 'Got your message, checking now.' : 'Вижу сообщение, сейчас посмотрю.';
                  state.queue.push(ack, 1);
                }
              }
            }
            return;
          }
          if (Date.now() - w.armedAt > REPLY_WATCH_MAX_MS) {
            state.replyWatch.delete(sid);
            releaseThinking(state, sid, 'watch-expired');
            return;
          }
          state.threads.touchReply(sid, event);
        } catch (e) { /* observer must never throw into session publication */ }
      });
      // claim gate for reply watches: the exact message we sent entered a turn.
      // // VERIFY('agent/inbox/claimed' payload) — dsh-agent-loop Inbox emits
      // //   {message, turn} agent-scoped (agent injected); the claim fires when
      // //   the loop pulls the queued message into a turn.
      ctx.on('agent/inbox/claimed', function (payload) {
        try {
          var m = payload && payload.message;
          var msgId = m && typeof m.id === 'string' ? m.id : null;
          if (!msgId) return;
          var agent = payload && payload.agent;
          var id = agent && typeof agent.id === 'string' ? agent.id : null;
          if (id) state.threads.claimReply(id, msgId);
          else state.threads.claimReplyByMessageId(msgId);
        } catch (e) { /* observer never throws */ }
      });
    }
    function threadName(state, id) {
      var entry = state.threads.registry.get(id);
      if (entry && entry.title) return entry.title;
      return id.slice(0, 12);
    }

    /* ================================================================== *
     * 17. apply(): assemble everything on the owning fiber
     * ================================================================== */
    var state = {
      tokenSeq: 1,
      svc: {
        settings: ctx.get('settings'),
        credentials: ctx.get('credentials'),
        subprocess: ctx.get('subprocess'),
        webServer: ctx.get('webServer'),
        commands: ctx.get('commands'),
        llm: ctx.get('llm'),
        agentLoop: ctx.get('agentLoop'),
        tools: ctx.get('tools'),
        agents: ctx.get('agents'),
        sessions: ctx.get('sessions'),
        sessionQuery: ctx.get('sessionQuery'),
        subagents: ctx.get('subagents'),
        agentDefaultModel: ctx.get('agentDefaultModel'),
        agentPresets: ctx.get('agentPresets'),
        sandboxPolicy: ctx.get('sandboxPolicy'),
      },
      voice: {},
      voiceOverrides: {},
      settingsRegistered: false,
      tokens: new Map(),
      fsm: new Fsm(),
      captions: new Captions(),
      muted: false,
      listening: false,
      liveMode: false,
      lastPartial: '',
      lastError: '',
      boundSessionId: null,
      agentProgress: null,
      chatProgress: null,
      chatDiag: null,
      voiceCatalog: null,
      sttBackend: null,
      sttStatusCache: null,
      pendingGoodbye: false,
      goodbyeGen: 0,
      callSession: null,
      lastCallSummary: null,
      callSummaries: [],
      // The session the voice channel is "in conversation with" (last route_current
      // target). Its replies are spoken bare; other threads get an "On ..." prefix.
      conversationId: null,
      // sessionId -> { texts: string[], armedAt: number } armed by every voice
      // message; fed by the session/event firehose; spoken on agent idle.
      replyWatch: new Map(),
      conn: null,
      helper: {
        handle: null,
        pid: -1,
        alive: false,
        ready: false,
        failed: false,
        stopped: false,
        proto: 0,
        readyResolve: null,
        gen: 0,
      },
      queue: null,
      threads: null,
      router: null,
      voiceChat: null,
      routeDiag: null,
      tunnel: tunnel,
    };
    var batchDisposers = [];
    var persistedVoice = loadPersistedVoiceSettings();
    if (persistedVoice && Object.keys(persistedVoice).length) state.voiceOverrides = persistedVoice;
    registerSettings(state);
    state.voice = readVoice(state);
    state.muted = !state.voice.enabled;
    state.queue = new SpeakQueue(state);
    state.threads = new ThreadManager(state);
    state.threads.defaultCwd = null;   // seeded by refresh(); see ThreadManager.refresh
    state.threads.defaultPreset = null; // seeded by refresh(); see ThreadManager.refresh
    state.threads.refresh().catch(function () { /* best-effort cwd/preset corpus */ });
    state.router = new IntentRouter(state);
    state.voiceChat = new VoiceChat(state);
    loadCallSummariesFromDisk(state);

    registerRpc(state);
    registerTool(state);
    registerCommand(state);
    registerUpgrade(state);
    registerEvents(state);
    // helper subprocess: spawned on the owning fiber, killed on teardown
    ctx.effect(function () {
      startHelper(state);
      return function () { stopHelper(state); };
    });

    console.log('[voice.orchestrator] activated (voice plugin host half)');
  },
};

/* SideMemo 웹 클라이언트
 * 데스크톱 앱(sidememo.py)과 같은 Supabase 테이블을 그대로 사용합니다.
 *   sidememo_notes    : user_id, note_id, position, payload(jsonb), deleted, updated_at
 *   sidememo_settings : user_id, payload(jsonb), updated_at
 * payload 안에는 데스크톱 앱의 메모 딕셔너리 형태가 그대로 들어 있습니다.
 */
(function () {
  "use strict";

  var CFG = window.SIDEMEMO_CONFIG || {};
  var NOTES_TABLE = "sidememo_notes";
  var SETTINGS_TABLE = "sidememo_settings";
  var PUSH_DELAY = 800;
  var THEMES = {
    "노랑": ["#fff2b6", "#d9bd45"],
    "분홍": ["#fad6e6", "#d989ad"],
    "파랑": ["#dce9fb", "#91afd8"],
    "초록": ["#dcf3df", "#94c99f"],
    "보라": ["#eadcf8", "#ae8ad4"]
  };

  function $(id) { return document.getElementById(id); }
  var ui = {
    ver: $("ver"), account: $("account"), rail: $("rail"), editor: $("editor"),
    title: $("title"), attach: $("attach"), status: $("status"),
    syncBtn: $("sync-btn"), themeBtn: $("theme-btn"),
    backupExportBtn: $("backup-export-btn"), backupImportBtn: $("backup-import-btn"),
    backupFile: $("backup-file"),
    loginBtn: $("login-btn"), logoutBtn: $("logout-btn"),
    addBtn: $("add-btn"), delBtn: $("del-btn"),
    dlg: $("login-dialog"), email: $("email"), password: $("password"),
    loginErr: $("login-error"), signinBtn: $("signin-btn"),
    signupBtn: $("signup-btn"), closeDlg: $("close-dialog"),
    fontSize: $("font-size"), checkBtn: $("check-btn"), toolbar: $("toolbar"),
  };

  var db = null;
  var user = null;
  var notes = [];
  var active = -1;
  var tombstones = {};   /* note_id -> true : 삭제 표시 */
  var settings = {};
  var pushTimer = null;
  var channel = null;
  var busy = false;

  /* ------------------------------------------------------------- 공통 유틸 */
  function setStatus(msg, isError) {
    ui.status.textContent = msg;
    ui.status.classList.toggle("error", !!isError);
  }

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "");
    return "n" + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
  }

  function themeColors(note) {
    if (note && note.theme === "커스텀" && Array.isArray(note.custom_color) && note.custom_color.length === 2) {
      return [String(note.custom_color[0]), String(note.custom_color[1])];
    }
    var name = (note && note.theme) || "노랑";
    return THEMES[name] || THEMES["노랑"];
  }

  function clean(html) {
    // Rebuild inert parsed content. Never copy attributes or foreign namespaces.
    var template = document.createElement("template");
    template.innerHTML = String(html || "");
    var out = document.createElement("div");
    var allowed = /^(P|DIV|SPAN|BR|B|STRONG|I|EM|U|S|STRIKE|DEL|UL|OL|LI|BLOCKQUOTE|PRE|CODE|H[1-6])$/;
    var blocked = /^(SCRIPT|STYLE|IFRAME|OBJECT|EMBED|SVG|MATH|TEMPLATE|LINK|META|BASE|IMG|AUDIO|VIDEO|SOURCE)$/;
    function copy(node, parent) {
      if (node.nodeType === 3) { parent.appendChild(document.createTextNode(node.data)); return; }
      if (node.nodeType !== 1 || node.namespaceURI !== "http://www.w3.org/1999/xhtml" || blocked.test(node.tagName)) return;
      var target = parent;
      if (allowed.test(node.tagName)) {
        target = document.createElement(node.tagName.toLowerCase());
        var rules = { "text-align": /^(left|right|center|justify)$/, "font-weight": /^(normal|bold|[1-9]00)$/, "font-style": /^(normal|italic)$/, "text-decoration-line": /^(underline|line-through|none)$/, "font-size": /^(?:[8-9]|[1-6][0-9]|7[0-2])(?:px|pt)$/ };
        Object.keys(rules).forEach(function (key) {
          var value = node.style.getPropertyValue(key).trim();
          if (rules[key].test(value)) target.style.setProperty(key, value);
        });
        parent.appendChild(target);
      }
      Array.prototype.forEach.call(node.childNodes, function (child) { copy(child, target); });
    }
    Array.prototype.forEach.call(template.content.childNodes, function (node) { copy(node, out); });
    return out.innerHTML;
  }

  function now() {
    var d = new Date();
    function p(v) { return String(v).padStart(2, "0"); }
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  /* --------------------------------------------------------------- 상태 변환 */
  function blankNote(index) {
    return {
      id: uuid(),
      title: "NOTE " + (index + 1),
      theme: "노랑",
      font: settings.font || "맑은 고딕",
      font_size: 16,
      tab_slot: (index + 1) + "번 칸",
      html: "",
      attachment: "",
      synced_at: null
    };
  }

  function noteFromRow(row) {
    var payload = {};
    var src = row.payload || {};
    for (var key in src) { if (Object.prototype.hasOwnProperty.call(src, key)) payload[key] = src[key]; }
    payload.id = row.note_id;
    payload.synced_at = row.updated_at || null;
    if (!payload.title) payload.title = "NOTE";
    if (!payload.theme) payload.theme = "노랑";
    if (!payload.font) payload.font = settings.font || "맑은 고딕";
    if (!payload.font_size) payload.font_size = 16;
    return payload;
  }

  function validRemoteRow(row) {
    if (!row || typeof row !== "object" || typeof row.note_id !== "string" ||
        !row.note_id || row.note_id.length > 128 || typeof row.deleted !== "boolean" ||
        !Number.isInteger(row.position) || row.position < -1 || row.position > 10000 ||
        typeof row.updated_at !== "string" || row.updated_at.length > 80) return false;
    if (row.deleted) return true;
    var p = row.payload;
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    if (p.title != null && (typeof p.title !== "string" || p.title.length > 24)) return false;
    if (p.html != null && (typeof p.html !== "string" || p.html.length > 2 * 1024 * 1024)) return false;
    if (p.font != null && (typeof p.font !== "string" || p.font.length > 128)) return false;
    if (p.font_size != null && (!Number.isInteger(p.font_size) || p.font_size < 8 || p.font_size > 72)) return false;
    if (p.theme != null && (typeof p.theme !== "string" || !["노랑", "분홍", "파랑", "초록", "보라", "커스텀"].includes(p.theme))) return false;
    if (p.custom_color != null && (!Array.isArray(p.custom_color) || p.custom_color.length !== 2 ||
        !p.custom_color.every(function (color) { return typeof color === "string" && /^#[0-9a-fA-F]{6}$/.test(color); }))) return false;
    if (p.attachment_data != null && (typeof p.attachment_data !== "string" || p.attachment_data.length > 10 * 1024 * 1024 ||
        !/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(p.attachment_data))) return false;
    if (p.attachment != null && (typeof p.attachment !== "string" || p.attachment.length > 512)) return false;
    if (p.tab_slot != null && (typeof p.tab_slot !== "string" || p.tab_slot.length > 32)) return false;
    return true;
  }

  function rowFromNote(note, position) {
    var payload = {};
    for (var key in note) {
      if (!Object.prototype.hasOwnProperty.call(note, key)) continue;
      if (key === "synced_at") continue;
      payload[key] = note[key];
    }
    payload.id = note.id;
    return {
      user_id: user.id,
      note_id: note.id,
      position: position,
      payload: payload,
      deleted: false
    };
  }

  function findNote(noteId) {
    for (var i = 0; i < notes.length; i++) if (notes[i].id === noteId) return notes[i];
    return null;
  }

  /* ------------------------------------------------------------------ 렌더링 */
  function render() { renderRail(); renderEditor(); }

  function renderRail() {
    ui.rail.innerHTML = "";
    if (!notes.length) {
      var empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "메모가 없습니다";
      ui.rail.appendChild(empty);
      return;
    }
    notes.forEach(function (note, index) {
      var colors = themeColors(note);
      var tab = document.createElement("button");
      tab.className = "tab" + (index === active ? " active" : "");
      tab.style.background = colors[0];
      tab.style.borderColor = colors[1];
      tab.textContent = note.title || "NOTE";
      tab.addEventListener("click", function () { selectNote(index); });
      ui.rail.appendChild(tab);
    });
  }

  function renderEditor() {
    var note = notes[active];
    var locked = !user || !note;
    ui.title.value = note ? (note.title || "") : "";
    ui.editor.innerHTML = note ? clean(note.html) : "";
    strikeCheckedLines();
    ui.editor.style.fontFamily = "'" + ((note && note.font) || settings.font || "맑은 고딕") + "', 'Segoe UI', sans-serif";
    ui.editor.style.fontSize = ((note && note.font_size) || 16) + "px";
    ui.editor.contentEditable = locked ? "false" : "true";
    ui.editor.style.opacity = locked ? ".6" : "1";
    if (note && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(note.attachment_data || "")) {
      ui.attach.src = note.attachment_data;
      ui.attach.classList.remove("hidden");
    } else {
      ui.attach.removeAttribute("src");
      ui.attach.classList.add("hidden");
    }
    [ui.title, ui.addBtn, ui.delBtn].forEach(function (node) { node.disabled = locked; });
    Array.prototype.forEach.call(ui.toolbar.querySelectorAll("button, select"), function (node) {
      node.disabled = locked;
    });
  }

  function selectNote(index) {
    flushEdits();
    active = index;
    render();
  }

  function noteFromEditor() {
    var note = notes[active];
    if (!note || !user) return false;
    var html = ui.editor.innerHTML === "<br>" ? "" : ui.editor.innerHTML;
    var title = (ui.title.value || "").slice(0, 6);
    if (html === (note.html || "") && title === (note.title || "")) return false;
    note.html = html;
    note.title = title || "NOTE";
    note.synced_at = null;   /* 로컬 수정 → 다시 올려야 함 */
    return true;
  }

  function flushEdits() {
    if (noteFromEditor()) {
      renderRail();
      schedulePush();
    }
  }

  /* --------------------------------------------------------------- 저장/동기화 */
  function schedulePush() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { pushTimer = null; pushDirty(); }, PUSH_DELAY);
  }

  function dirtyRows() {
    if (!user) return [];
    var rows = [];
    notes.forEach(function (note, index) {
      if (note.synced_at || tombstones[note.id]) return;
      rows.push(rowFromNote(note, index));
    });
    Object.keys(tombstones).forEach(function (noteId) {
      if (tombstones[noteId] !== true) return;   /* 서버가 확인해 준 삭제는 다시 보내지 않음 */
      rows.push({
        user_id: user.id, note_id: noteId, position: -1,
        payload: { id: noteId }, deleted: true
      });
    });
    return rows;
  }

  function postgrest() { return db.from(NOTES_TABLE); }

  function pushDirty() {
    if (!db || !user || busy) return Promise.resolve(false);
    noteFromEditor();
    var rows = JSON.parse(JSON.stringify(dirtyRows()));
    if (!rows.length) return Promise.resolve(true);
    var owner = user.id;
    busy = true;
    setStatus("동기화 중…");
    return postgrest()
      .upsert(rows, { onConflict: "user_id,note_id" })
      .select("note_id,deleted,updated_at")
      .then(function (res) {
        if (res.error) throw res.error;
        if (!user || user.id !== owner) return false;
        noteFromEditor();
        (res.data || []).forEach(function (row) {
          var sent = rows.find(function (item) { return item.note_id === row.note_id; });
          if (!sent) return;
          if (row.deleted) {
            if (sent.deleted && tombstones[row.note_id] === true) tombstones[row.note_id] = row.updated_at || true;
            return;
          }
          var note = findNote(row.note_id);
          if (note && !tombstones[note.id] && JSON.stringify(rowFromNote(note, notes.indexOf(note))) === JSON.stringify(sent)) {
            note.synced_at = row.updated_at;
          }
        });
        setStatus(dirtyRows().length ? "변경 내용을 추가로 저장하는 중…" : "저장했습니다 · " + now());
        return true;
      })
      .catch(function (err) { setStatus("동기화 실패: " + describe(err), true); return false; })
      .then(function (ok) {
        busy = false;
        if (ok && user && user.id === owner && dirtyRows().length) schedulePush();
        return ok;
      });
  }

  function describe(err) {
    if (!err) return "알 수 없는 오류";
    var text = err.message || err.error_description || err.details || String(err);
    if (/relation .* does not exist/i.test(text)) return "테이블이 없습니다. supabase-schema.sql을 실행했는지 확인해 주세요.";
    if (/Invalid login credentials/i.test(text)) return "이메일 또는 비밀번호가 올바르지 않습니다.";
    if (/Email not confirmed/i.test(text)) return "가입 확인 메일의 링크를 먼저 눌러 주세요.";
    if (/row-level security/i.test(text)) return "로그인이 필요합니다.";
    if (/Failed to fetch|NetworkError/i.test(text)) return "네트워크에 연결하지 못했습니다.";
    if (/duplicate key/i.test(text)) return "이미 등록된 항목이 있습니다.";
    return text;
  }

  function pullAll() {
    if (!db || !user) return Promise.resolve();
    var owner = user.id;
    return postgrest()
      .select("note_id,position,payload,deleted,updated_at")
      .order("position", { ascending: true })
      .then(function (res) {
        if (res.error) throw res.error;
        if (!user || user.id !== owner) throw new Error("계정이 변경되어 불러오기를 취소했습니다.");
        applyRemoteRows(res.data || []);
      })
      .catch(function (err) { setStatus("불러오기 실패: " + describe(err), true); throw err; });
  }

  function applyRemoteRows(rows) {
    flushEdits();
    var changed = false;
    rows.forEach(function (row) {
      if (!validRemoteRow(row)) { setStatus("서버 메모 형식이 올바르지 않아 해당 항목을 건너뛰었습니다.", true); return; }
      var local = findNote(row.note_id);
      if (row.deleted) {
        if (local && !local.synced_at) return;
        if (local) { notes.splice(notes.indexOf(local), 1); changed = true; }
        tombstones[row.note_id] = row.updated_at || true;
        return;
      }
      if (tombstones[row.note_id]) return;
      if (local && !local.synced_at) return;                    /* 로컬 수정 우선 */
      if (local && local.synced_at === row.updated_at) return;   /* 이미 같은 상태 */
      var incoming = noteFromRow(row);
      if (local) notes[notes.indexOf(local)] = incoming;
      else { notes.push(incoming); delete tombstones[row.note_id]; }
      changed = true;
    });
    if (!changed) return;
    notes.forEach(function (n, i) { n.tab_slot = (i + 1) + "번 칸"; });
    if (!notes.length) notes.push(blankNote(0));
    if (active < 0 || active >= notes.length) active = 0;
    render();
  }

  function pullSettings() {
    if (!db || !user) return Promise.resolve();
    return db.from(SETTINGS_TABLE).select("payload,updated_at").limit(1)
      .then(function (res) {
        if (res.error) throw res.error;
        if (res.data && res.data[0] && res.data[0].payload) settings = res.data[0].payload;
      })
      .catch(function () { /* 설정이 없어도 동작합니다. */ });
  }

  function syncNow() {
    if (!user) { ui.dlg.showModal(); return Promise.resolve(); }
    return pullAll()
      .then(function () { return pushDirty(); })
      .then(function (ok) { if (ok && !dirtyRows().length) setStatus("동기화 완료 · " + now()); })
      .catch(function (err) { setStatus("동기화 실패: " + describe(err), true); });
  }

  function downloadBackup() {
    if (!user) { setStatus("백업하려면 먼저 로그인해 주세요.", true); return; }
    flushEdits();
    var payload = {
      format: "sidememo-web-backup",
      version: 1,
      created_at: new Date().toISOString(),
      notes: notes.map(function (note) {
        var copy = JSON.parse(JSON.stringify(note));
        delete copy.synced_at;
        return copy;
      })
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = "SideMemo-web-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus("메모 " + notes.length + "개를 이 기기에 백업했습니다.");
  }

  function restoreBackupFile(file) {
    if (!user) { setStatus("백업을 복원하려면 먼저 로그인해 주세요.", true); return; }
    if (!file || file.size > 25 * 1024 * 1024) {
      setStatus("백업 파일이 없거나 25MB 제한을 초과했습니다.", true);
      return;
    }
    file.text().then(function (text) {
      var backup = JSON.parse(text);
      if (!backup || backup.format !== "sidememo-web-backup" || backup.version !== 1 ||
          !Array.isArray(backup.notes) || backup.notes.length > 500) {
        throw new Error("SideMemo 웹 백업 형식이 아닙니다.");
      }
      var seen = Object.create(null);
      var incoming = backup.notes.map(function (source, index) {
        if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("백업 메모 형식이 올바르지 않습니다.");
        var id = typeof source.id === "string" && source.id.length <= 128 ? source.id : "";
        if (!id || seen[id]) throw new Error("백업에 비어 있거나 중복된 메모 ID가 있습니다.");
        seen[id] = true;
        var note = {
          id: id,
          title: typeof source.title === "string" ? source.title : "NOTE",
          html: clean(typeof source.html === "string" ? source.html : ""),
          font: typeof source.font === "string" ? source.font : "맑은 고딕",
          font_size: Number.isInteger(source.font_size) ? source.font_size : 16,
          theme: typeof source.theme === "string" ? source.theme : "노랑",
          tab_slot: (index + 1) + "번 칸"
        };
        if (Array.isArray(source.custom_color)) note.custom_color = source.custom_color.slice();
        if (typeof source.attachment_data === "string") note.attachment_data = source.attachment_data;
        var row = { note_id: id, position: index, payload: note, deleted: false, updated_at: "backup" };
        if (!validRemoteRow(row)) throw new Error("백업에 지원하지 않거나 잘못된 메모 항목이 있습니다.");
        note.synced_at = null;
        return note;
      });
      if (!window.confirm("백업의 메모 " + incoming.length + "개를 복원합니다. 기존 메모는 삭제하지 않으며, 같은 ID의 메모는 백업 내용으로 덮어씁니다. 계속할까요?")) return;
      flushEdits();
      incoming.forEach(function (note) {
        var existing = findNote(note.id);
        if (existing) notes[notes.indexOf(existing)] = note;
        else notes.push(note);
        delete tombstones[note.id];
      });
      notes.forEach(function (note, index) { note.tab_slot = (index + 1) + "번 칸"; });
      if (active < 0 || active >= notes.length) active = 0;
      render();
      schedulePush();
      setStatus("백업 메모 " + incoming.length + "개를 복원했습니다. 클라우드에 저장하는 중입니다.");
    }).catch(function (err) {
      setStatus("백업 복원 실패: " + (err.message || "파일을 읽을 수 없습니다."), true);
    }).then(function () { if (ui.backupFile) ui.backupFile.value = ""; });
  }

  /* ------------------------------------------------------------------ 실시간 */
  function subscribe() {
    if (channel) { db.removeChannel(channel); channel = null; }
    channel = db.channel("sidememo-web")
      .on("postgres_changes", { event: "*", schema: "public", table: NOTES_TABLE },
        function (payload) {
          var row = payload.new || payload.old;
          if (!user || !row || (row.user_id && row.user_id !== user.id)) return;
          applyRemoteRows([row]);
        })
      .subscribe();
  }

  /* ------------------------------------------------------------------ 로그인 */
  function showLoginError(msg) {
    ui.loginErr.textContent = msg;
    ui.loginErr.classList.remove("hidden");
  }

  function renderAccount() {
    var signed = !!user;
    ui.account.textContent = signed ? (user.email || "로그인됨") : "로그인되지 않음";
    ui.loginBtn.classList.toggle("hidden", signed);
    ui.logoutBtn.classList.toggle("hidden", !signed);
    if (ui.backupExportBtn) ui.backupExportBtn.disabled = !signed;
    if (ui.backupImportBtn) ui.backupImportBtn.disabled = !signed;
    renderEditor();
  }

  function afterSignIn() {
    renderAccount();
    setStatus("메모를 불러오는 중…");
    return pullSettings()
      .then(function () { return pullAll(); })
      .then(function () {
        if (!notes.length) {
          notes.push(blankNote(0));
          active = 0;
          render();
          return pushDirty().then(function (ok) { if (!ok) throw new Error("새 메모를 저장하지 못했습니다."); });
        }
        if (active < 0 || active >= notes.length) active = 0;
        render();
      })
      .then(subscribe)
      .then(function () { setStatus("로그인했습니다 · " + now()); })
      .catch(function (err) { setStatus("동기화 실패: " + describe(err), true); });
  }

  function signIn(signUp) {
    var email = (ui.email.value || "").trim();
    var password = ui.password.value || "";
    ui.loginErr.classList.add("hidden");
    if (!email || password.length < 6) {
      showLoginError("이메일과 6자 이상의 비밀번호를 입력해 주세요.");
      return;
    }
    var call = signUp
      ? db.auth.signUp({ email: email, password: password })
      : db.auth.signInWithPassword({ email: email, password: password });
    call.then(function (res) {
      if (res.error) throw res.error;
      if (signUp && !res.data.session) {
        showLoginError("가입 확인 메일을 보냈습니다. 메일의 링크를 누른 뒤 로그인해 주세요.");
        return;
      }
      ui.dlg.close();
    }).catch(function (err) { showLoginError(describe(err)); });
  }

  function signOut() {
    if (channel) { db.removeChannel(channel); channel = null; }
    db.auth.signOut().then(function () {
      notes = []; tombstones = {}; active = -1; user = null;
      renderAccount(); render();
      setStatus("로그아웃했습니다.");
    }).catch(function (err) { setStatus("로그아웃 실패: " + describe(err), true); });
  }

  /* -------------------------------------------------------------------- 툴바 */
  function exec(cmd, value) {
    ui.editor.focus();
    document.execCommand("styleWithCSS", false, true);
    document.execCommand(cmd, false, value || null);
    flushEdits();
  }

  function setFontSize(size) {
    var px = parseInt(size, 10);
    if (!px) return;
    var sel = window.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      ui.editor.focus();
      document.execCommand("styleWithCSS", false, true);
      document.execCommand("fontSize", false, "7");
      Array.prototype.forEach.call(ui.editor.querySelectorAll('font[size="7"]'), function (node) {
        var span = document.createElement("span");
        span.style.fontSize = px + "px";
        while (node.firstChild) span.appendChild(node.firstChild);
        node.parentNode.replaceChild(span, node);
      });
    } else {
      ui.editor.focus();
      document.execCommand("insertHTML", false, '<span style="font-size:' + px + 'px">\u200b</span>');
    }
    flushEdits();
  }

  /* ------------------------------------------------------------ 체크리스트 */
  /* 데스크톱과 같은 형식: 줄 맨 앞의 ☐/☑ 글자, 체크된 줄은 취소선. */
  var BLOCK_TAG = /^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE)$/;
  var BOX = /^[\s ​]*[☐☑]/;

  function isBlock(node) { return node && node.nodeType === 1 && BLOCK_TAG.test(node.tagName); }

  /* 노드가 속한 줄의 블록. 편집 영역 바로 아래 글자(첫 줄 등)는 div로 감싸 줄을 만든다. */
  function lineBlock(node) {
    if (!node || !ui.editor.contains(node) || node === ui.editor) return null;
    var cur = node;
    while (cur && cur !== ui.editor) {
      if (isBlock(cur)) return cur;
      if (cur.parentNode === ui.editor) break;
      cur = cur.parentNode;
    }
    if (!cur || cur === ui.editor) return null;
    var start = cur, end = cur;
    while (start.previousSibling && !isBlock(start.previousSibling) && start.previousSibling.nodeName !== "BR") start = start.previousSibling;
    while (end.nextSibling && !isBlock(end.nextSibling) && end.nextSibling.nodeName !== "BR") end = end.nextSibling;
    var div = document.createElement("div");
    ui.editor.insertBefore(div, start);
    var n = start;
    while (n) {
      var next = n === end ? null : n.nextSibling;
      div.appendChild(n);
      n = next;
    }
    if (div.nextSibling && div.nextSibling.nodeName === "BR") ui.editor.removeChild(div.nextSibling);
    return div;
  }

  /* 블록 안의 첫 체크박스 글자 위치 {node, offset} */
  function findBox(block) {
    if (!BOX.test(block.textContent || "")) return null;
    var walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
    var t;
    while ((t = walker.nextNode())) {
      var m = /[☐☑]/.exec(t.data);
      if (m) return { node: t, offset: m.index };
      if (/[^\s ​]/.test(t.data)) return null;
    }
    return null;
  }

  function setStrike(block, on) {
    block.style.textDecoration = on ? "line-through" : "";
    if (!block.getAttribute("style")) block.removeAttribute("style");
    if (on) return;
    /* 데스크톱 앱은 취소선을 글자(span) 서식으로 저장하므로 해제할 때 안쪽 것도 지운다 */
    Array.prototype.forEach.call(block.querySelectorAll("[style]"), function (el) {
      var line = el.style.getPropertyValue("text-decoration-line");
      if (line && line.indexOf("line-through") >= 0) {
        var rest = line.replace("line-through", "").trim();
        el.style.removeProperty("text-decoration");
        if (rest) el.style.textDecorationLine = rest;
        if (!el.getAttribute("style")) el.removeAttribute("style");
      }
    });
    Array.prototype.forEach.call(block.querySelectorAll("s,strike,del"), function (el) {
      while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
      el.parentNode.removeChild(el);
    });
  }

  /* 체크(☑)된 줄은 항상 줄 전체에 취소선. 예전 데스크톱이 첫 화면 줄에만 넣은 경우도 바로잡는다. */
  function strikeCheckedLines() {
    Array.prototype.forEach.call(ui.editor.querySelectorAll("p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre"), function (b) {
      var box = findBox(b);
      if (box && box.node.data.charAt(box.offset) === "☑" && b.style.textDecorationLine.indexOf("line-through") < 0) {
        setStrike(b, true);
      }
    });
  }

  function toggleBoxAt(block) {
    var box = block && findBox(block);
    if (!box) return false;
    var checked = box.node.data.charAt(box.offset) === "☐";
    box.node.replaceData(box.offset, 1, checked ? "☑" : "☐");
    setStrike(block, checked);
    flushEdits();
    return true;
  }

  function selectedLines() {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount) return [];
    var range = sel.getRangeAt(0);
    if (!ui.editor.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== ui.editor) return [];
    var start = range.startContainer;
    if (start.nodeType === 1 && start.childNodes.length) {
      start = start.childNodes[Math.min(range.startOffset, start.childNodes.length - 1)];
    }
    if (range.collapsed) {
      var only = lineBlock(start);
      return only ? [only] : [];
    }
    /* 선택 범위의 모든 줄: 감싸지지 않은 줄도 블록으로 만든 뒤 교차하는 블록을 모은다.
       노드를 옮기면 선택 범위가 틀어지므로 경계를 저장했다가 되돌린다. */
    var saved = [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
    Array.prototype.slice.call(ui.editor.childNodes).filter(function (n) {
      return !isBlock(n) && n.nodeName !== "BR" && range.intersectsNode(n);
    }).forEach(function (n) { if (n.parentNode === ui.editor) lineBlock(n); });
    if (ui.editor.contains(saved[0]) && ui.editor.contains(saved[2])) {
      try {
        var restored = document.createRange();
        restored.setStart(saved[0], saved[1]);
        restored.setEnd(saved[2], saved[3]);
        sel.removeAllRanges();
        sel.addRange(restored);
        range = restored;
      } catch (e) { /* 편집 영역 기준 오프셋이 바뀐 경우: 현재 범위를 쓴다 */ }
    }
    var first = lineBlock(start);
    var out = [];
    Array.prototype.forEach.call(ui.editor.querySelectorAll("p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre"), function (b) {
      if (!range.intersectsNode(b)) return;
      if (b.querySelector("p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre")) return;  /* 가장 안쪽 줄만 */
      out.push(b);
    });
    if (!out.length && first) out.push(first);
    return out;
  }

  function insertChecklist() {
    ui.editor.focus();
    var lines = selectedLines();
    if (!lines.length) {
      /* 빈 편집기: 첫 줄을 만들어 체크박스를 넣는다 */
      var div = document.createElement("div");
      div.textContent = "☐ ";
      ui.editor.innerHTML = "";
      ui.editor.appendChild(div);
      placeCaret(div.firstChild, 2);
      flushEdits();
      return;
    }
    var remove = lines.every(function (b) { return findBox(b); });
    lines.forEach(function (b) {
      var box = findBox(b);
      if (remove) {
        var data = box.node.data;
        var len = /[  ]/.test(data.charAt(box.offset + 1)) ? 2 : 1;
        box.node.deleteData(box.offset, len);
        setStrike(b, false);
        if (!b.textContent && !b.querySelector("br")) b.appendChild(document.createElement("br"));
      } else if (!box) {
        if (b.childNodes.length === 1 && b.firstChild.nodeName === "BR") b.removeChild(b.firstChild);
        b.insertBefore(document.createTextNode("☐ "), b.firstChild);
      }
    });
    if (!remove && lines.length === 1) {
      var t = findBox(lines[0]);
      var sel = window.getSelection();
      if (t && sel && sel.isCollapsed && t.node.data.length >= t.offset + 2 && lineText(lines[0]).length <= 2) placeCaret(t.node, t.offset + 2);
    }
    flushEdits();
  }

  function lineText(block) { return (block.textContent || "").replace(/[​]/g, ""); }

  function placeCaret(node, offset) {
    var sel = window.getSelection();
    var r = document.createRange();
    r.setStart(node, offset);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  /* 체크박스 줄에서 Enter → 새 줄에 빈 체크박스. 체크박스만 있는 줄이면 체크리스트를 끝낸다. */
  function continueChecklist(event) {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
    var block = lineBlock(sel.getRangeAt(0).startContainer);
    if (!block || !findBox(block)) return;
    event.preventDefault();
    if (!/[^\s ​☐☑]/.test(lineText(block))) {
      var box = findBox(block);
      box.node.deleteData(box.offset, Math.min(2, box.node.data.length - box.offset));
      setStrike(block, false);
      if (!block.textContent) { block.innerHTML = ""; block.appendChild(document.createElement("br")); }
      placeCaret(block, 0);
      flushEdits();
      return;
    }
    /* 커서 뒤 내용을 새 줄로 옮긴다 */
    var range = sel.getRangeAt(0);
    var tail = document.createRange();
    tail.setStart(range.startContainer, range.startOffset);
    tail.setEnd(block, block.childNodes.length);
    var rest = tail.extractContents();
    var line = document.createElement(block.tagName === "LI" ? "li" : block.tagName === "P" ? "p" : "div");
    ["text-align", "font-size"].forEach(function (k) {
      var v = block.style.getPropertyValue(k);
      if (v) line.style.setProperty(k, v);
    });
    var lead = document.createTextNode("☐ ");
    line.appendChild(lead);
    line.appendChild(rest);
    /* 줄 안의 취소선(데스크톱이 글자 서식으로 넣은 것)은 새 줄에 넘기지 않는다 */
    Array.prototype.forEach.call(line.querySelectorAll("[style]"), function (el) {
      el.style.textDecoration = "";
      if (!el.getAttribute("style")) el.removeAttribute("style");
    });
    if (!block.textContent && !block.querySelector("br")) block.appendChild(document.createElement("br"));
    block.parentNode.insertBefore(line, block.nextSibling);
    placeCaret(lead, 2);
    flushEdits();
  }

  /* 체크박스 글자를 누르면 ☐ ↔ ☑, 체크된 줄은 취소선 */
  function clickChecklist(event) {
    if (event.button !== 0 || ui.editor.getAttribute("contenteditable") !== "true") return;
    var pos = null;
    if (document.caretPositionFromPoint) {
      var cp = document.caretPositionFromPoint(event.clientX, event.clientY);
      if (cp) pos = { node: cp.offsetNode, offset: cp.offset };
    } else if (document.caretRangeFromPoint) {
      var cr = document.caretRangeFromPoint(event.clientX, event.clientY);
      if (cr) pos = { node: cr.startContainer, offset: cr.startOffset };
    }
    if (!pos || pos.node.nodeType !== 3) return;
    var data = pos.node.data;
    var hit = "☐☑".indexOf(data.charAt(pos.offset)) >= 0 ? pos.offset
      : "☐☑".indexOf(data.charAt(pos.offset - 1)) >= 0 ? pos.offset - 1 : -1;
    if (hit < 0) return;
    var block = lineBlock(pos.node);
    var box = block && findBox(block);
    if (!box || box.node !== pos.node || box.offset !== hit) return;  /* 줄 맨 앞 체크박스만 */
    event.preventDefault();
    toggleBoxAt(block);
  }

  /* ------------------------------------------------------------------ 초기화 */
  /* A cached older index.html can be served with a newer app.js for a few
     minutes after a deploy (GitHub Pages caches both). Skip controls that
     page does not have instead of aborting start-up. */
  function on(el, type, handler) {
    if (el) el.addEventListener(type, handler);
  }

  function bindUi() {
    on(ui.editor, "paste", function (event) {
      event.preventDefault();
      var data = event.clipboardData;
      if (!data) return;
      var html = data.getData("text/html");
      if (html) exec("insertHTML", clean(html));
      else exec("insertText", data.getData("text/plain"));
    });
    on(ui.editor, "drop", function (event) { event.preventDefault(); });
    on(ui.title, "input", function () {
      if (noteFromEditor()) { renderRail(); schedulePush(); }
    });
    on(ui.editor, "input", function () {
      if (noteFromEditor()) { renderRail(); schedulePush(); }
    });
    on(ui.editor, "keydown", continueChecklist);
    on(ui.editor, "click", clickChecklist);
    on(ui.addBtn, "click", function () {
      flushEdits();
      notes.push(blankNote(notes.length));
      active = notes.length - 1;
      render(); schedulePush();
    });
    on(ui.delBtn, "click", function () {
      var note = notes[active];
      if (!note) return;
      if (!window.confirm('"' + (note.title || "메모") + '" 메모를 삭제할까요?')) return;
      notes.splice(active, 1);
      tombstones[note.id] = true;
      if (!notes.length) notes.push(blankNote(0));
      active = Math.max(0, Math.min(active, notes.length - 1));
      notes.forEach(function (n, i) { n.tab_slot = (i + 1) + "번 칸"; });
      render();
      pushDirty();
    });
    if (ui.toolbar) Array.prototype.forEach.call(ui.toolbar.querySelectorAll("button[data-cmd]"), function (button) {
      button.addEventListener("mousedown", function (e) { e.preventDefault(); });
      button.addEventListener("click", function () { exec(button.getAttribute("data-cmd")); });
    });
    on(ui.checkBtn, "mousedown", function (e) { e.preventDefault(); });
    on(ui.checkBtn, "click", insertChecklist);
    on(ui.fontSize, "change", function () { setFontSize(ui.fontSize.value); });
    on(ui.syncBtn, "click", function () { syncNow(); });
    on(ui.backupExportBtn, "click", downloadBackup);
    on(ui.backupImportBtn, "click", function () { if (ui.backupFile) ui.backupFile.click(); });
    on(ui.backupFile, "change", function () { restoreBackupFile(ui.backupFile.files && ui.backupFile.files[0]); });
    on(ui.loginBtn, "click", function () { ui.loginErr.classList.add("hidden"); ui.dlg.showModal(); });
    on(ui.logoutBtn, "click", signOut);
    on(ui.signinBtn, "click", function () { signIn(false); });
    on(ui.signupBtn, "click", function () { signIn(true); });
    on(ui.closeDlg, "click", function () { ui.dlg.close(); });
    on(ui.dlg, "submit", function (e) { e.preventDefault(); signIn(false); });
    on(ui.themeBtn, "click", function () {
      document.body.classList.toggle("dark");
      var dark = document.body.classList.contains("dark");
      ui.themeBtn.textContent = dark ? "라이트 모드" : "다크 모드";
      try { localStorage.setItem("sidememo-theme", dark ? "dark" : "light"); } catch (e) {}
    });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && user) syncNow();
    });
    window.addEventListener("beforeunload", flushEdits);
  }

  function connectDb() {
    db = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey);
    ui.ver.textContent = CFG.version ? "웹 " + CFG.version : "웹";
    db.auth.getSession().then(function (res) {
      var session = res.data ? res.data.session : null;
      user = session ? session.user : null;
      if (user) afterSignIn();
      else { renderAccount(); setStatus("로그인하면 메모가 자동으로 동기화됩니다."); }
    });
    db.auth.onAuthStateChange(function (event, session) {
      setTimeout(function () {
        var next = session ? session.user : null;
        var wasSigned = !!user;
        user = next;
        if (next && !wasSigned) { notes = []; active = -1; afterSignIn(); }
        else if (!next) { notes = []; tombstones = {}; active = -1; renderAccount(); render(); setStatus("로그인하면 메모가 자동으로 동기화됩니다."); }
      }, 0);
    });
  }

  function init() {
    try {
      if (localStorage.getItem("sidememo-theme") === "dark") {
        document.body.classList.add("dark");
        ui.themeBtn.textContent = "라이트 모드";
      }
    } catch (e) {}
    bindUi();
    notes = [];
    active = -1;
    renderAccount();
    render();

    if (!CFG.supabaseUrl || !CFG.supabaseAnonKey) {
      notes = [blankNote(0)];
      active = 0;
      render();
      ui.ver.textContent = "오류";
      setStatus("Supabase 연결 정보가 설정되어 있지 않습니다.", true);
      return;
    }
    if (!window.supabase || !window.supabase.createClient) {
      notes = [blankNote(0)];
      active = 0;
      render();
      ui.ver.textContent = "오프라인";
      setStatus("Supabase 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.", true);
      return;
    }
    connectDb();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();


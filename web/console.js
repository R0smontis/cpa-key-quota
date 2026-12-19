
"use strict";
(() => {
  const API = "/v0/management/plugins/key-quota";
  const $ = (id) => document.getElementById(id);
  const S = {
    token: "", keys: [], config: null, revision: 0, views: {}, models: [], current: null,
    draft: null, dirty: false, defDraft: null, defOn: false, defDirty: false, prices: null, priceDirty: false, tab: "keys",
  };
  const METRIC = { requests: "请求次数", tokens: "Token", cost: "金额" };
  const UNIT = { requests: "次", tokens: "Token", cost: "USD" };
  const WINDOW = { total: "累计", hour: "每小时", day: "每天", week: "每周", month: "每月" };

  // CPAMC stores the management key as reversible XOR obfuscation (enc::v2 drops
  // the UA from the key; enc::v1 is the legacy form).
  function decodeStored(raw) {
    if (!raw) return null;
    const v2 = raw.startsWith("enc::v2::"), v1 = raw.startsWith("enc::v1::");
    if (!v1 && !v2) return raw;
    const bytes = Uint8Array.from(atob(raw.slice(9)), (c) => c.charCodeAt(0));
    const salt = "cli-proxy-api-webui::secure-storage|" + location.host + (v1 ? "|" + navigator.userAgent : "");
    const key = new TextEncoder().encode(salt);
    return new TextDecoder().decode(bytes.map((b, i) => b ^ key[i % key.length]));
  }
  function sessionKey() {
    try {
      const s = JSON.parse(decodeStored(localStorage.getItem("cli-proxy-auth")));
      const k = (s?.state ?? s)?.managementKey;
      return typeof k === "string" ? k.trim() : "";
    } catch (_) { return ""; }
  }

  async function api(path, opt = {}) {
    const r = await fetch(path, {
      method: opt.method || "GET",
      cache: "no-store",
      headers: { Accept: "application/json", Authorization: "Bearer " + S.token, ...(opt.body ? { "Content-Type": "application/json" } : {}), ...(opt.headers || {}) },
      body: opt.body ? JSON.stringify(opt.body) : undefined,
    });
    let data = null;
    try { data = await r.json(); } catch (_) {}
    if (!r.ok) {
      const e = new Error((data && (data.error?.message || data.error)) || "请求失败 (" + r.status + ")");
      e.status = r.status;
      throw e;
    }
    return data;
  }

  async function sha256(text) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  function mask(k) {
    if (k.length < 8) return "••••••";
    if (k.length < 16) return k.slice(0, 2) + "••••" + k.slice(-2);
    const p = (/^[A-Za-z]{2,4}[-_]/.exec(k) || [""])[0];
    return k.slice(0, p.length + 4) + "••••" + k.slice(-4);
  }

  async function loadKeys() {
    const res = await api("/v0/management/api-keys");
    const raw = (res && res["api-keys"]) || [];
    const vals = raw.map((v) => String(v).trim()).filter(Boolean);
    const out = [], seen = new Set();
    for (const v of vals) {
      const scope = await sha256("cli-proxy-api:caller-scope:v1\0" + v);
      if (seen.has(scope)) continue;
      seen.add(scope);
      out.push({ scope, mask: mask(v) });
    }
    vals.fill(""); raw.fill("");
    return out;
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const fmt = (n, metric) => metric === "cost" ? "$" + (+n).toFixed(n !== 0 && Math.abs(n) < 1 ? 4 : 2) : Math.round(n).toLocaleString();
  // Compact form for the usage figures, where both ends must fit one line: 4,123万, 1.2亿.
  const short = (n, metric) => {
    if (metric === "cost") return fmt(n, metric);
    const a = Math.abs(n);
    if (a >= 1e8) return +(n / 1e8).toFixed(a >= 1e9 ? 0 : 2) + "亿";
    if (a >= 1e5) return Math.round(n / 1e4).toLocaleString() + "万";
    return Math.round(n).toLocaleString();
  };
  const ratio = (l) => l.max > 0 ? l.used / l.max : (l.used > 0 ? 1 : 0);
  const level = (r) => r >= 1 ? "bad" : r >= 0.8 ? "warn" : "";
  const when = (d) => d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const hm = (d) => d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  const nameOf = (k) => S.config.policies[k.scope]?.label || k.mask;
  const peak = (v) => (v?.limits || []).reduce((m, l) => Math.max(m, ratio(l)), 0);
  const gauge = (r) => '<div class="gauge"><i class="' + level(r) + '" data-pct="' + Math.min(100, r * 100) + '"></i></div>';
  // CSP forbids inline style attributes; widths go through CSSOM.
  const paint = (root) => root.querySelectorAll("[data-pct]").forEach((el) => el.style.setProperty("width", el.dataset.pct + "%"));

  // ---- dialog, toast ----
  const dlg = $("dlg");
  function ask(message, { value, ok = "确定", danger = false } = {}) {
    return new Promise((resolve) => {
      $("dlgMsg").textContent = message;
      const inp = $("dlgInput");
      inp.hidden = value === undefined;
      if (value !== undefined) inp.value = value;
      const okBtn = $("dlgOk");
      okBtn.textContent = ok;
      okBtn.className = "btn " + (danger ? "danger-solid" : "primary");
      const done = (v) => { dlg.close(); cleanup(); resolve(v); };
      const onOk = () => done(value === undefined ? true : inp.value);
      const onCancel = () => done(null);
      const onKey = (e) => { if (e.key === "Enter" && value !== undefined) { e.preventDefault(); onOk(); } };
      const onClose = () => { cleanup(); resolve(null); };
      function cleanup() {
        okBtn.removeEventListener("click", onOk);
        $("dlgCancel").removeEventListener("click", onCancel);
        inp.removeEventListener("keydown", onKey);
        dlg.removeEventListener("cancel", onClose);
      }
      okBtn.addEventListener("click", onOk);
      $("dlgCancel").addEventListener("click", onCancel);
      inp.addEventListener("keydown", onKey);
      dlg.addEventListener("cancel", onClose);
      dlg.showModal();
      if (value !== undefined) { inp.focus(); inp.select(); } else okBtn.focus();
    });
  }
  function toast(msg, bad) {
    const t = $("toast");
    t.textContent = msg; t.className = "toast" + (bad ? " bad" : ""); t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), bad ? 5000 : 2200);
  }
  const anyDirty = () => S.dirty || S.defDirty || S.priceDirty;
  const leaveOk = async () => !anyDirty() || !!(await ask("有未保存的修改，确定放弃？", { ok: "放弃修改", danger: true }));

  // ---- data ----
  async function refresh(keepCurrent) {
    S.keys = await loadKeys();
    const st = await api(API + "/state", { method: "POST", body: { scopes: S.keys.map((k) => k.scope) } });
    S.channels = st.channels || [];
    S.warning = st.channel_error;
    S.models = [...new Set(S.channels.flatMap(c => c.models || []))].sort();
    S.quotes = st.quotes || [];
    S.backfill = st.backfill || {};
    S.config = st.config; S.revision = st.revision; S.views = st.keys || {};
    S.config.policies ||= {};
    S.config.pricing ||= [];
    // Policies whose key no longer exists stay listed so they are never lost silently.
    for (const scope of Object.keys(S.config.policies)) {
      if (!S.keys.some((k) => k.scope === scope)) S.keys.push({ scope, mask: "已删除的 Key", stale: true });
    }
    if (!keepCurrent || !S.keys.some((k) => k.scope === S.current)) S.current = S.keys[0]?.scope || null;
    S.draft = null; S.dirty = false;
    S.defDirty = false; S.priceDirty = false;
    $("stamp").textContent = "更新于 " + hm(new Date());
    renderAll();
  }

  async function saveConfig(mutate, okMsg) {
    if (S.saving) return;
    S.saving = true;
    $("app").inert = true;
    try {
      const next = clone(S.config);
      mutate(next);
      const r = await api(API + "/policy", { method: "PUT", body: next, headers: { "If-Match": '"rev-' + S.revision + '"' } });
      S.revision = r.revision;
      S.config = next;
      toast(okMsg || "已保存");
      await refresh(true);
    } catch (e) {
      toast(e.message, true);
    } finally {
      $("app").inert = false;
      S.saving = false;
    }
  }

  async function setCounter(scope, limitId, used) {
    if (used === 0 && !(await ask(limitId ? "将该项已用量清零？" : "将此 Key 的全部已用量清零？", { ok: "重置" }))) return;
    try {
      await api(API + "/usage", { method: "POST", body: { scope, limit_id: limitId || "", used } });
      toast(used === 0 ? "已重置" : "已调整");
      const keep = { draft: S.draft, dirty: S.dirty };
      await refresh(true);
      if (keep.dirty) { S.draft = keep.draft; S.dirty = true; renderKey(); }
    } catch (e) { toast(e.message, true); }
  }

  async function adjust(scope, l) {
    const v = await ask("「" + METRIC[l.metric] + " · " + WINDOW[l.window] + "」已用量（" + UNIT[l.metric] + "）", { value: String(+(+l.used).toPrecision(10)), ok: "保存" });
    if (v === null) return;
    const n = Number(v);
    if (v.trim() === "" || !Number.isFinite(n) || n < 0) return toast("请输入非负数字", true);
    setCounter(scope, l.id, n);
  }

  // ---- render ----
  function renderAll() { renderSummary(); renderList(); renderKey(); renderDefault(); renderPricing(); initHistory(); }

  function renderSummary() {
    const live = S.keys.filter((k) => !k.stale);
    const own = live.filter(k => S.config.policies[k.scope]).length;
    const off = live.filter(k => (S.config.policies[k.scope] || S.config.default)?.disabled).length;
    const near = live.filter((k) => peak(S.views[k.scope]) >= 0.8).length;
    $("summary").innerHTML =
      "<div><span>Key</span><b>" + live.length + "</b></div>" +
      "<div><span>独立策略</span><b>" + own + "</b></div>" +
      "<div><span>已停用</span><b>" + off + "</b></div>" +
      "<div><span>接近或超出上限</span><b" + (near ? ' class="hot"' : "") + ">" + near + "</b></div>";
    $("nKeys").textContent = live.length;
    $("nPrices").textContent = S.config.pricing.length + S.quotes.length || "";
  }

  function statusPill(k) {
    const p = S.config.policies[k.scope];
    if (k.stale) return '<span class="pill off">Key 已删除</span>';
    if ((p || S.config.default)?.disabled) return '<span class="pill off">已停用</span>';
    if (p) return '<span class="pill own">独立策略</span>';
    if (S.config.default) return '<span class="pill">默认策略</span>';
    return '<span class="pill">不受限</span>';
  }

  function renderList() {
    const q = $("filter").value.trim().toLowerCase();
    const list = $("keyList");
    list.innerHTML = "";
    const rows = S.keys.filter((k) => !q || (nameOf(k) + " " + k.mask).toLowerCase().includes(q));
    if (!rows.length) { list.innerHTML = '<div class="empty-list">' + (S.keys.length ? "无匹配 Key" : "暂无 Key") + "</div>"; return; }
    for (const k of rows) {
      const p = S.config.policies[k.scope];
      const v = S.views[k.scope];
      const r = peak(v);
      const b = document.createElement("button");
      b.type = "button"; b.className = "key";
      b.setAttribute("aria-current", String(k.scope === S.current));
      const sub = [p?.label ? k.mask : "", v?.totals?.requests ? v.totals.requests.toLocaleString() + " 次请求" : ""].filter(Boolean).join(" · ");
      b.innerHTML =
        '<span class="name' + (p?.label ? "" : " mono") + '">' + esc(nameOf(k)) + "</span>" +
        '<span class="use">' + (v?.limits?.length ? '<span class="num">' + Math.round(r * 100) + "%</span>" + gauge(r) : statusPill(k)) + "</span>" +
        '<span class="sub">' + (sub ? esc(sub) : "&nbsp;") + "</span>";
      b.addEventListener("click", async () => {
        if (k.scope === S.current || !(await leaveOk())) return;
        S.current = k.scope; S.draft = null; S.dirty = false;
        renderList(); renderKey();
      });
      list.appendChild(b);
    }
    paint(list);
  }

  function statsHtml(t) {
    return '<div class="stats">' +
      "<div><span>累计请求</span><b>" + (t.requests || 0).toLocaleString() + "</b></div>" +
      "<div><span>累计 Token</span><b>" + (t.tokens || 0).toLocaleString() + "</b></div>" +
      "<div><span>已计金额</span><b>" + fmt(t.cost || 0, "cost") + "</b>" + (t.unpriced ? '<span class="unpriced">' + t.unpriced + " 次未定价</span>" : "") + "</div>" +
      "<div><span>最近使用</span><b>" + (t.last_used ? when(new Date(t.last_used * 1000)) : '<span class="muted">—</span>') + "</b></div>" +
      "</div>";
  }

  function headHtml(k, acts) {
    const p = S.config.policies[k.scope];
    const title = (S.draft?.label ?? p?.label) || k.mask;
    const labeled = !!((S.draft?.label ?? p?.label));
    return '<div class="head"><div class="who"><div class="line"><h2' + (labeled ? "" : ' class="mono"') + ">" + esc(title) + "</h2>" + statusPill(k) + "</div>" +
      (labeled ? '<span class="mono">' + esc(k.mask) + "</span>" : "") + "</div>" +
      (acts ? '<div class="acts">' + acts + "</div>" : "") + "</div>";
  }

  function usageCell(l) {
    if (!l) return '<span class="muted">—</span>';
    const r = ratio(l);
    // Exact figures stay in the tooltip; the cell shows the compact form.
    return '<div class="usage" title="' + esc(fmt(l.used, l.metric) + " / " + fmt(l.max, l.metric)) + '"><div class="fig"><b>' + short(l.used, l.metric) + '</b><span class="muted">/ ' + short(l.max, l.metric) + "</span></div>" + gauge(r) +
      (l.resets_at ? '<div class="reset">' + when(new Date(l.resets_at)) + " 重置</div>" : "") + "</div>";
  }

  const channelName = c => c.provider + " · " + c.account;
  const accountName = id => {
    const c = S.channels.find(c => c.id === id);
    return c ? channelName(c) : "已移除 · " + id.slice(0, 8);
  };
  function channelOptions(current) {
    const ids = S.channels.map(c => c.id);
    if (current && !ids.includes(current)) ids.push(current);
    return '<option value="">全部账号</option>' + ids.map(id =>
      '<option value="' + esc(id) + '">' + esc(accountName(id)) + '</option>').join("");
  }

  function policySummary(p = {}) {
    const labels = p.allow_channels?.map(accountName);
    const row = (label, value) => '<div><span>' + label + '</span><b>' + esc(value) + '</b></div>';
    return '<div class="sec overview">' +
      row("渠道账号", labels ? labels.join("、") || "全部拒绝" : "全部账号") +
      row("白名单", p.allow_models?.join("、") || "全部模型") +
      row("黑名单", p.deny_models?.join("、") || "无") + '</div>';
  }

  function accountEditor(root, policy, touch) {
    const selected = new Set(policy.allow_channels || []);
    root.innerHTML = '<div class="sec-head"><h3>渠道账号</h3><span class="muted" data-count></span><span class="grow"></span>' +
      '<select aria-label="渠道访问方式"><option value="all">全部账号</option><option value="selected">仅允许所选账号</option></select></div>' +
      '<div class="accountGrid"></div><div class="err" hidden></div>';
    const mode = root.querySelector("select"), grid = root.querySelector(".accountGrid");
    mode.value = policy.allow_channels ? "selected" : "all";
    const update = (dirty = true) => {
      const all = mode.value === "all";
      if (all) delete policy.allow_channels;
      else policy.allow_channels = [...selected];
      const count = S.channels.filter(c => !c.disabled && (all || selected.has(c.id))).length;
      root.querySelector("[data-count]").textContent = count + " / " + S.channels.length;
      const err = root.querySelector(".err");
      err.textContent = S.warning || (!all && !count ? "无可用账号，将拒绝全部渠道" : "");
      err.hidden = !err.textContent;
      grid.hidden = all;
      if (dirty) touch();
    };
    const draw = () => {
      grid.replaceChildren();
      const items = S.channels.slice();
      for (const id of selected) {
        if (!items.some(c => c.id === id)) items.push({id,provider:"已移除",account:id.slice(0,8),disabled:true});
      }
      for (const c of items) {
        const item = document.createElement("label");
        item.innerHTML = '<input type="checkbox"><span><b>' + esc(c.provider) + '</b><small>' +
          esc(c.account) + '</small></span><em>' + (c.disabled ? "已停用" : (c.models?.length || 0) + " 个模型") + '</em>';
        const box = item.querySelector("input");
        box.checked = selected.has(c.id);
        box.onchange = () => {
          if (box.checked) selected.add(c.id); else selected.delete(c.id);
          update();
        };
        grid.append(item);
      }
    };
    mode.onchange = () => { draw(); update(); };
    draw();
    update(false);
  }

  function pickModels(title, values, apply) {
    const dialog = $("picker"), rows = dialog.querySelector(".pickRows");
    const search = $("findModel"), channel = $("findChannel");
    const selected = new Set(values);
    const models = [...new Set([...S.models, ...values])];
    $("pickTitle").textContent = title;
    search.value = "";
    channel.innerHTML = channelOptions();
    let visible = [];
    const count = () => { $("picked").textContent = "已选 " + selected.size + " · 匹配 " + visible.length; };
    const draw = () => {
      const needle = search.value.trim().toLowerCase();
      const ids = S.channels.find(c => c.id === channel.value)?.models;
      visible = models.filter(m => (!channel.value || ids?.includes(m)) && m.toLowerCase().includes(needle));
      rows.innerHTML = visible.length ? "" : '<div class="empty-list">无匹配模型</div>';
      for (const m of visible) {
        const label = document.createElement("label"), box = document.createElement("input");
        box.type = "checkbox"; box.checked = selected.has(m);
        box.onchange = () => { if (box.checked) selected.add(m); else selected.delete(m); count(); };
        label.append(box, m); rows.append(label);
      }
      $("pickAll").disabled = $("pickNone").disabled = !visible.length;
      count();
    };
    search.oninput = channel.onchange = draw;
    $("pickAll").onclick = () => { visible.forEach(m => selected.add(m)); draw(); };
    $("pickNone").onclick = () => { visible.forEach(m => selected.delete(m)); draw(); };
    $("clearAll").onclick = () => { selected.clear(); draw(); };
    $("cancelPick").onclick = () => dialog.close();
    $("applyPick").onclick = () => { apply([...selected]); dialog.close(); };
    draw(); dialog.showModal(); search.focus();
  }

  function quoteTable() {
    const names = {upstream:"渠道单价",total:"渠道总额",manual:"手动价格",unpriced:"未定价"};
    const rows = S.quotes.map(q => {
      const sub = [q.upstream !== q.model ? q.upstream : "",q.tier].filter(Boolean).join(" · ");
      return '<tr data-source="' + esc(q.source) + '"><td>' + esc(accountName(q.channel)) + '<small>' +
        when(new Date(q.at*1000)) + '</small></td><td>' + esc(q.model) + '<small>' + esc(sub) + '</small></td>' +
        ["input","output","cache_read","cache_write"].map(k => '<td>' + (q[k] ?? "—") + '</td>').join("") +
        '<td><span class="pill ' + (q.source==="unpriced"?"warn":"own") + '">' + names[q.source] + '</span></td><td>' +
        (q.cost == null ? "—" : "$" + Number(q.cost.toPrecision(7))) + '</td></tr>';
    }).join("");
    return '<div class="sec"><div class="sec-head"><h2>最近报价</h2><span class="muted">USD / 百万 Token</span><span class="grow"></span>' +
      '<input type="search" id="quoteSearch" placeholder="搜索模型或账号" aria-label="搜索模型或账号">' +
      '<select id="quoteFilter" aria-label="计价方式"><option value="">全部来源</option>' +
      Object.entries(names).map(([k,v]) => '<option value="' + k + '">' + v + '</option>').join("") + '</select></div>' +
      '<div class="tbl"><table class="quotes"><thead><tr><th>渠道账号</th><th>模型</th><th>输入</th><th>输出</th><th>缓存读取</th><th>缓存写入</th><th>计价方式</th><th>本次金额</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table><div class="none" id="noQuotes"' + (rows ? " hidden" : "") + '>暂无报价记录</div></div></div>';
  }

  function filterQuotes() {
    const query = $("quoteSearch").value.trim().toLowerCase(), filter = $("quoteFilter").value;
    let matches = 0;
    for (const row of document.querySelectorAll(".quotes tbody tr")) {
      row.hidden = !!((filter && row.dataset.source !== filter) || !row.textContent.toLowerCase().includes(query));
      if (!row.hidden) matches++;
    }
    $("noQuotes").hidden = matches > 0;
  }

  function tokenField(container, list, onChange, label) {
    container.innerHTML = "";
    const box = document.createElement("div"); box.className = "tokens";
    const draw = () => {
      box.querySelectorAll(".chip").forEach((c) => c.remove());
      list.forEach((m, i) => {
        const c = document.createElement("span"); c.className = "chip";
        c.append(m);
        const x = document.createElement("button"); x.type = "button"; x.textContent = "×"; x.setAttribute("aria-label", "移除 " + m);
        x.addEventListener("click", (e) => { e.stopPropagation(); list.splice(i, 1); onChange(); draw(); });
        c.appendChild(x);
        box.insertBefore(c, input);
      });
      input.placeholder = list.length ? "" : (label === "allow" ? "全部模型" : "无");
    };
    const input = document.createElement("input");
    input.type = "text"; input.setAttribute("list", "models"); input.setAttribute("aria-label", label === "allow" ? "允许的模型" : "禁止的模型");
    const add = () => {
      const v = input.value.trim();
      input.value = "";
      const next = [...new Set(v.split(/[，,\s]+/).filter(m => m && !list.includes(m)))];
      if (next.length) { list.push(...next); onChange(); draw(); }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); }
      else if (e.key === "Backspace" && !input.value && list.length) { list.pop(); onChange(); draw(); }
    });
    input.addEventListener("change", add);
    input.addEventListener("blur", add);
    box.addEventListener("click", () => input.focus());
    box.appendChild(input);
    const pick = document.createElement("button");
    pick.type = "button"; pick.className = "btn sm"; pick.textContent = "批量选择";
    const title = label === "allow" ? "模型白名单" : "模型黑名单";
    pick.setAttribute("aria-label", "批量选择" + title);
    pick.onclick = () => pickModels(title, list, selected => {
      list.splice(0, list.length, ...selected); onChange(); draw();
    });
    container.append(box, pick);
    draw();
  }

  function ensureDatalist() {
    let dl = $("models");
    if (!dl) { dl = document.createElement("datalist"); dl.id = "models"; document.body.appendChild(dl); }
    dl.innerHTML = ["*", ...S.models].map((m) => '<option value="' + esc(m) + '">').join("");
  }

  // The editor for one policy. `live` maps limit id -> current counter view.
  function policyEditor(root, policy, live, o) {
    ensureDatalist();
    policy.allow_models ||= [];
    policy.deny_models ||= [];
    policy.limits ||= [];
    root.innerHTML = (o.head || "") + (o.stats || "") +
      (o.base ? '<div class="sec"><div class="base">' +
        '<label class="field"><span>备注名</span><input type="text" data-f="label" maxlength="80" placeholder="未命名"></label>' +
        '<label class="switch"><input type="checkbox" data-f="disabled"> 停用此 Key</label></div></div>' : "") +
      (o.lead || "") +
      '<div class="sec" data-f="accounts"></div>' +
      '<div class="sec"><div class="sec-head"><h3>模型权限</h3><span class="muted" data-f="conflict"></span></div><div class="cols">' +
        '<div class="field"><span>白名单</span><div data-f="allow"></div></div>' +
        '<div class="field"><span>黑名单</span><div data-f="deny"></div></div></div></div>' +
      '<div class="sec"><div class="sec-head"><h3>用量限制</h3><span class="grow"></span><button type="button" class="btn sm" data-f="addLimit">添加限制</button></div>' +
        // The default policy has no single counter to show (each key counts its own), so it drops the 已用 column.
        '<div class="tbl"><table class="limits"><colgroup><col class="metric"><col class="window"><col class="max"><col>' + (o.counters ? '<col class="used">' : "") + '<col class="act' + (o.counters ? "" : " narrow") + '"></colgroup>' +
        "<thead><tr><th>指标</th><th>周期</th><th>上限</th><th>适用模型</th>" + (o.counters ? "<th>已用</th>" : "") + '<th></th></tr></thead><tbody data-f="limits"></tbody></table></div></div>' +
      '<div class="savebar"><span class="dirty" data-f="dirty" hidden>未保存</span><span class="grow"></span>' +
        '<button type="button" class="btn" data-f="discard">还原</button><button type="button" class="btn primary" data-f="save">保存</button></div>';
    const q = (f) => root.querySelector('[data-f="' + f + '"]');
    const sync = () => {
      const d = o.isDirty();
      q("dirty").hidden = !d;
      q("discard").disabled = !d;
      q("save").disabled = !d;
    };
    const touch = () => { o.markDirty(); sync(); };

    if (o.base) {
      q("label").value = policy.label || "";
      q("label").addEventListener("input", () => { policy.label = q("label").value; touch(); });
      q("disabled").checked = !!policy.disabled;
      q("disabled").addEventListener("change", () => { policy.disabled = q("disabled").checked; touch(); });
    }
    accountEditor(q("accounts"), policy, touch);
    const conflict = () => {
      const n = policy.allow_models.filter(m => policy.deny_models.includes(m)).length;
      q("conflict").textContent = n ? n + " 项重复，黑名单优先" : "";
    };
    const changeModels = () => { touch(); conflict(); };
    tokenField(q("allow"), policy.allow_models, changeModels, "allow");
    tokenField(q("deny"), policy.deny_models, changeModels, "deny");
    conflict();

    const tbody = q("limits");
    const drawLimits = () => {
      tbody.innerHTML = "";
      if (!policy.limits.length) { tbody.innerHTML = '<tr><td colspan="' + (o.counters ? 6 : 5) + '" class="none">不限</td></tr>'; return; }
      policy.limits.forEach((l, i) => {
        const tr = document.createElement("tr");
        const lv = live[l.id];
        const editable = lv && o.onCounter && lv.metric === l.metric && lv.window === l.window;
        tr.innerHTML =
          '<td><select data-k="metric" aria-label="指标">' + Object.entries(METRIC).map(([k, v]) => '<option value="' + k + '">' + v + "</option>").join("") + "</select></td>" +
          '<td><select data-k="window" aria-label="周期">' + Object.entries(WINDOW).map(([k, v]) => '<option value="' + k + '">' + v + "</option>").join("") + "</select></td>" +
          '<td><div class="with-unit"><input data-k="max" type="number" min="0" step="any" class="num" aria-label="上限"><em data-k="unit"></em></div></td>' +
          '<td><div class="limitModels"><input data-k="models" type="text" placeholder="全部" list="models" aria-label="适用模型"><button class="btn sm" data-a="pick" aria-label="批量选择适用模型">多选</button></div></td>' +
          (o.counters ? "<td>" + usageCell(editable ? lv : null) + "</td>" : "") +
          '<td class="act">' + (editable ? '<button type="button" class="btn ghost sm" data-a="reset">重置</button><button type="button" class="btn ghost sm" data-a="set">调整</button>' : "") +
            '<button type="button" class="btn ghost sm danger" data-a="del">删除</button></td>';
        const sel = (k) => tr.querySelector('[data-k="' + k + '"]');
        sel("metric").value = l.metric; sel("window").value = l.window; sel("max").value = l.max;
        sel("unit").textContent = UNIT[l.metric];
        tr.querySelector('[data-a="pick"]').onclick = () => pickModels("适用模型", l.models || [], selected => {
          l.models = selected; sel("models").value = selected.join(", "); touch();
        });
        sel("models").value = (l.models || []).join(", ");
        sel("metric").addEventListener("change", () => { l.metric = sel("metric").value; sel("unit").textContent = UNIT[l.metric]; touch(); });
        sel("window").addEventListener("change", () => { l.window = sel("window").value; touch(); });
        sel("max").addEventListener("input", () => { l.max = Math.max(0, Number(sel("max").value) || 0); touch(); });
        sel("models").addEventListener("input", () => { l.models = sel("models").value.split(/[，,\s]+/).map((s) => s.trim()).filter(Boolean); touch(); });
        tr.querySelector('[data-a="del"]').addEventListener("click", () => { policy.limits.splice(i, 1); touch(); drawLimits(); });
        tr.querySelector('[data-a="reset"]')?.addEventListener("click", () => o.onCounter(l.id, 0));
        tr.querySelector('[data-a="set"]')?.addEventListener("click", () => adjust(o.scope, lv));
        tbody.appendChild(tr);
      });
      paint(tbody);
    };
    drawLimits();
    q("addLimit").addEventListener("click", () => {
      const ids = new Set(policy.limits.map((l) => l.id));
      let n = policy.limits.length + 1; while (ids.has("l" + n)) n++;
      policy.limits.push({ id: "l" + n, metric: "requests", window: "day", max: 100, models: [] });
      touch(); drawLimits();
      tbody.lastElementChild?.querySelector('[data-k="max"]')?.focus();
    });
    q("discard").addEventListener("click", o.onDiscard);
    q("save").onclick = async () => {
      if ([...root.querySelectorAll('[data-k="max"]')].some(i => !i.value || !i.validity.valid))
        return toast("请输入非负上限", true);
      if (policy.allow_channels?.length === 0 && (o.base || S.defOn) &&
          !(await ask("没有选中任何账号，保存后将拒绝全部渠道。", {ok:"确认保存", danger:true}))) return;
      o.onSave();
    };
    sync();
  }

  function renderKey() {
    const root = $("keyPanel");
    const k = S.keys.find((x) => x.scope === S.current);
    if (!k) { root.innerHTML = '<div class="cta muted">暂无 Key</div>'; return; }
    const own = S.config.policies[k.scope];
    const view = S.views[k.scope] || { limits: [], totals: {} };
    const live = Object.fromEntries((view.limits || []).map((l) => [l.id, l]));
    const stats = statsHtml(view.totals || {});

    if (!own && !S.draft) {
      const rows = (view.limits || []).map((l) =>
        "<tr><td>" + METRIC[l.metric] + "</td><td>" + WINDOW[l.window] + "</td><td>" + usageCell(l) + '</td><td class="act">' +
        '<button type="button" class="btn ghost sm" data-reset="' + esc(l.id) + '">重置</button><button type="button" class="btn ghost sm" data-set="' + esc(l.id) + '">调整</button></td></tr>').join("");
      root.innerHTML = headHtml(k) + stats + policySummary(S.config.default) +
        (rows ? '<div class="sec"><div class="sec-head"><h3>用量限制</h3></div><div class="tbl"><table class="limits ro"><colgroup><col class="metric"><col class="window"><col class="used"><col class="act"></colgroup><thead><tr><th>指标</th><th>周期</th><th>已用</th><th></th></tr></thead><tbody>' + rows + "</tbody></table></div></div>" : "") +
        '<div class="cta"><button type="button" class="btn primary" id="mkOwn">设置独立策略</button></div>';
      paint(root);
      root.querySelectorAll("[data-reset]").forEach((b) => b.addEventListener("click", () => setCounter(k.scope, b.dataset.reset, 0)));
      root.querySelectorAll("[data-set]").forEach((b) => b.addEventListener("click", () => adjust(k.scope, live[b.dataset.set])));
      $("mkOwn").addEventListener("click", () => {
        S.draft = clone(S.config.default || {});
        delete S.draft.label;
        S.dirty = true;
        renderKey(); renderList();
      });
      return;
    }
    const isNew = !own;
    if (!S.draft) S.draft = clone(own);
    const acts = isNew ? "" :
      '<button type="button" class="btn ghost sm" data-x="resetAll">重置全部已用量</button>' +
      '<button type="button" class="btn ghost sm danger" data-x="drop">移除独立策略</button>';
    policyEditor(root, S.draft, live, {
      head: headHtml(k, acts), stats, base: true, counters: true, scope: k.scope,
      isDirty: () => S.dirty, markDirty: () => { S.dirty = true; },
      onDiscard: () => { S.draft = null; S.dirty = false; renderKey(); },
      onCounter: isNew ? null : (id, v) => setCounter(k.scope, id, v),
      onSave: () => { const d = clone(S.draft); d.label = (d.label || "").trim(); saveConfig((c) => { c.policies[k.scope] = d; }); },
    });
    root.querySelector('[data-x="drop"]')?.addEventListener("click", async () => {
      if (!(await ask("移除后此 Key " + (S.config.default ? "改用默认策略" : "不再受限") + "。", { ok: "移除", danger: true }))) return;
      saveConfig((c) => { delete c.policies[k.scope]; }, "已移除");
    });
    root.querySelector('[data-x="resetAll"]')?.addEventListener("click", () => setCounter(k.scope, "", 0));
    // Keep the header title in step with the label field.
    root.querySelector('[data-f="label"]')?.addEventListener("input", (e) => {
      const h = root.querySelector(".head h2");
      const v = e.target.value.trim();
      h.textContent = v || k.mask;
      h.classList.toggle("mono", !v);
    });
  }

  function renderDefault() {
    const root = $("tab-default");
    if (!S.defDirty) { S.defDraft = clone(S.config.default || {}); S.defOn = !!S.config.default; }
    policyEditor(root, S.defDraft, {}, {
      head: '<div class="head"><div class="who"><div class="line"><h2>默认策略</h2></div></div><div class="acts"><label class="switch"><input type="checkbox" id="defOn"> 启用</label></div></div>',
      isDirty: () => S.defDirty, markDirty: () => { S.defDirty = true; },
      onDiscard: () => { S.defDirty = false; renderDefault(); },
      onSave: () => { const on = S.defOn, d = clone(S.defDraft); saveConfig((c) => { if (on) c.default = d; else delete c.default; }); },
    });
    const sw = $("defOn");
    sw.checked = S.defOn;
    root.querySelectorAll(".sec").forEach(el => {el.hidden = !S.defOn;});
    sw.addEventListener("change", () => {
      S.defOn = sw.checked;
      root.querySelectorAll(".sec").forEach(el => {el.hidden = !S.defOn;}); S.defDirty = true;
      const q = (f) => root.querySelector('[data-f="' + f + '"]');
      q("dirty").hidden = false; q("discard").disabled = false; q("save").disabled = false;
    });
  }

  function renderPricing() {
    const root = $("tab-pricing");
    if (!S.priceDirty) S.prices = clone(S.config.pricing);
    ensureDatalist();
    root.innerHTML = quoteTable() +
      '<div class="head"><div class="who"><div class="line"><h2>手动价格</h2><span class="unit muted">USD / 百万 Token</span></div></div><div class="acts"><button type="button" class="btn sm" id="addPrice">添加</button></div></div>' +
      '<div class="sec">' +
      '<div class="tbl"><table class="prices"><colgroup><col><col><col class="p"><col class="p"><col class="p"><col class="p"><col class="act"></colgroup><thead><tr><th>渠道账号</th><th>模型</th><th>输入</th><th>输出</th><th>缓存读取</th><th>缓存写入</th><th></th></tr></thead><tbody id="priceRows"></tbody></table></div></div>' +
      '<div class="savebar"><span class="dirty" id="priceDirty" hidden>未保存</span><span class="grow"></span>' +
      '<button type="button" class="btn" id="priceDiscard">还原</button><button type="button" class="btn primary" id="priceSave">保存</button></div>';
    const sync = () => { $("priceDirty").hidden = !S.priceDirty; $("priceDiscard").disabled = !S.priceDirty; $("priceSave").disabled = !S.priceDirty; };
    const touch = () => { S.priceDirty = true; sync(); };
    const draw = () => {
      const tb = $("priceRows");
      tb.innerHTML = "";
      if (!S.prices.length) { tb.innerHTML = '<tr><td colspan="7" class="none">未设置</td></tr>'; return; }
      S.prices.forEach((r, i) => {
        const tr = document.createElement("tr");
        tr.innerHTML = '<td><select aria-label="价格适用账号">' + channelOptions(r.channel) + '</select></td><td><input data-k="pattern" type="text" list="models" placeholder="模型名或通配符" aria-label="模型"></td>' +
          ["input", "output", "cache_read", "cache_write"].map((k) => '<td><input data-k="' + k + '" type="number" min="0" step="any" class="num" aria-label="' + k + '"></td>').join("") +
          '<td class="act"><button type="button" class="btn ghost sm danger">删除</button></td>';
        const account = tr.querySelector("select");
        account.value = r.channel || "";
        account.onchange = () => {r.channel = account.value; touch();};
        tr.querySelectorAll("input").forEach((inp) => {
          const k = inp.dataset.k;
          inp.value = r[k] ?? "";
          inp.addEventListener("input", () => { r[k] = k === "pattern" ? inp.value : Math.max(0, Number(inp.value) || 0); touch(); });
        });
        tr.querySelector("button").addEventListener("click", () => { S.prices.splice(i, 1); touch(); draw(); });
        tb.appendChild(tr);
      });
    };
    draw();
    $("quoteSearch").oninput = filterQuotes;
    $("quoteFilter").onchange = filterQuotes;
    $("addPrice").addEventListener("click", () => {
      S.prices.push({ pattern: "", input: 0, output: 0, cache_read: 0, cache_write: 0 });
      touch(); draw();
      $("priceRows").lastElementChild?.querySelector("input")?.focus();
    });
    $("priceDiscard").addEventListener("click", () => { S.priceDirty = false; renderPricing(); });
    $("priceSave").addEventListener("click", () => {
      if (S.prices.some(r => !r.pattern.trim())) return toast("请填写模型名称或通配符", true);
      if ([...$("priceRows").querySelectorAll("input[type=number]")].some(i => !i.value || !i.validity.valid))
        return toast("请输入非负单价，免费项填 0", true);
      const p = clone(S.prices).map((r) => ({ ...r, pattern: r.pattern.trim() }));
      saveConfig((c) => { c.pricing = p; });
    });
    sync();
  }

  let historySeq = 0, historyOffset = 0;
  function historyLabel(scope) {
    const k = S.keys.find(x => x.scope === scope && !x.stale);
    return k ? nameOf(k) + (k.mask === "••••••" ? " · " + scope.slice(0,6) : "") : "历史 Key · " + scope.slice(0,8);
  }

  function initHistory() {
    const select = $("historyKey"), previous = select.value;
    const scopes = new Set([...S.keys.map(k => k.scope), ...Object.keys(S.backfill)]);
    select.replaceChildren(new Option("全部 Key", ""));
    for (const scope of scopes) select.add(new Option(historyLabel(scope),scope));
    if (scopes.has(previous)) select.value = previous;
    if (S.tab === "history") loadHistory(0);
  }

  async function loadHistory(offset) {
    const seq = ++historySeq, scope = $("historyKey").value;
    const summary = $("historySummary"), rows = $("historyRows");
    const imported = Object.entries(S.backfill).filter(([id]) => !scope || id === scope);
    $("pastCost").textContent = imported.length ? "历史补算 " +
      fmt(imported.reduce((n, [, r]) => n + r.cost, 0),"cost") : "";
    summary.textContent = "读取中…";
    rows.replaceChildren();
    $("prevPage").disabled = $("nextPage").disabled = true;
    $("historyPage").textContent = "";
    try {
      const r = await api(API + "/history", {method:"POST", body:{
        scope, offset, query:$("historySearch").value.trim(), status:$("historyStatus").value
      }});
      if (seq !== historySeq) return;
      historyOffset = offset;
      summary.textContent = r.count ? [r.count.toLocaleString() + " 次调用", "已计 " + fmt(r.cost,"cost"),
        r.unpriced + " 次未定价", r.failed + " 次失败"].join("　") : "暂无匹配记录";
      const source = {upstream:"渠道单价",total:"渠道总额",historical:"历史报价",manual:"手动价格",legacy:"已入账",unpriced:"未定价"};
      for (const c of r.calls) {
        const tr = document.createElement("tr");
        const cell = (value, sub) => {
          const td = tr.insertCell();
          td.textContent = value;
          if (sub) {
            const small = document.createElement("small");
            small.textContent = sub; td.append(small);
          }
          return td;
        };
        const at = new Date(c.at_ms);
        cell(at.toLocaleDateString("zh-CN"),at.toLocaleTimeString("zh-CN",{hour12:false}));
        cell(historyLabel(c.scope), c.latency_ms.toLocaleString() + " ms");
        const channel = S.channels.find(x => x.id === c.channel);
        cell(c.model,channel ? channelName(channel) : c.provider + (c.channel ? " · " + c.channel.slice(0,8) : ""));
        cell(c.input.toLocaleString(),c.output.toLocaleString());
        cell(c.cache_read.toLocaleString(),c.cache_write.toLocaleString());
        const status = cell(c.cost == null ? "—" : "$" + Number(c.cost.toPrecision(8)),
          c.failed ? "失败" : source[c.source]);
        if (c.failed || c.cost == null) status.className = c.failed ? "err" : "unpriced";
        rows.append(tr);
      }
      $("historyPage").textContent = r.count ? (1 + offset/r.page_size) + " / " + Math.ceil(r.count/r.page_size) : "";
      $("prevPage").disabled = offset===0;
      $("nextPage").disabled = offset+r.page_size >= r.count;
      $("prevPage").onclick = () => loadHistory(Math.max(0,historyOffset-r.page_size));
      $("nextPage").onclick = () => loadHistory(historyOffset+r.page_size);
      rows.closest(".tbl").scrollTop=0;
    } catch (e) {
      if (seq===historySeq) summary.textContent = e.message;
    }
  }

  let searchDelay;
  $("historySearch").oninput = () => {
    clearTimeout(searchDelay);
    searchDelay = setTimeout(() => loadHistory(0),250);
  };
  $("historyKey").onchange = $("historyStatus").onchange = () => loadHistory(0);

  // ---- wiring ----
  $("filter").addEventListener("input", renderList);
  $("reload").addEventListener("click", async () => { if (await leaveOk()) refresh(true).catch((e) => toast(e.message, true)); });
  document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", async () => {
    if (S.tab === b.dataset.tab || !(await leaveOk())) return;
    if (anyDirty()) {
      S.draft = null; S.dirty = S.priceDirty = S.defDirty = false;
      renderAll();
    }
    S.tab = b.dataset.tab;
    document.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    for (const t of ["keys", "default", "pricing", "history"]) $("tab-" + t).hidden = t !== S.tab;
    if (S.tab === "history") loadHistory(0);
  }));
  addEventListener("beforeunload", (e) => { if (anyDirty()) e.preventDefault(); });

  async function start(token) {
    S.token = token;
    try {
      await refresh(false);
      $("login").hidden = true; $("app").hidden = false;
    } catch (e) {
      S.token = "";
      $("app").hidden = true; $("login").hidden = false;
      const err = $("loginErr");
      err.textContent = e.status === 401 ? "管理密钥无效" : e.message; err.hidden = false;
    }
  }
  $("connect").addEventListener("click", () => { const v = $("mgmt").value.trim(); $("mgmt").value = ""; if (v) start(v); });
  $("mgmt").addEventListener("keydown", (e) => { if (e.key === "Enter") $("connect").click(); });

  const k = sessionKey();
  if (k) start(k); else $("login").hidden = false;
})();

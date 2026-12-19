// 解体届出アプリ：画面で入れた内容をパソコンのフォルダに JSON で保存し、
// 書類はアプリの中の Python（Pyodide）で作って、同じフォルダに書き出す。
{
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const BAD = /[\\/:*?"<>|]/;
const PYV = "py/";

let desktop = null, disk = null, py = null, SPEC = null, ROOT = "", SEP = "/";
let pyReady = null; // Promise
const st = { view: "home", cur: null, tab: 0, data: null, master: null, sites: [], last: null };
const hot = self.claude?.hot;
hot?.snapshot(() => ({ view: st.view, cur: st.cur, tab: st.tab }));

const J = (...a) => a.filter((x) => x !== "").join(SEP);
const status = (t, ms = 2500) => { const s = $("#status"); s.textContent = t; clearTimeout(status.t); if (t && ms) status.t = setTimeout(() => (s.textContent = ""), ms); };
const errText = (e) => String(e?.message || e).split("\n").filter(Boolean).slice(-3).join(" / ");

// ---------- 起動 ----------
// Claude なしの版：パソコンの中の小さなサーバーが fs と書類作成を受け持つ
const TOKEN = new URLSearchParams(location.search).get("token");
const LOCAL = !!TOKEN && location.hostname === "127.0.0.1";
// ウェブ版：何も入れずにブラウザだけで使う。入力はブラウザの中に残し、書類はダウンロードで渡す
let WEB = document.documentElement.dataset.mode === "web";
const T = {
  get dir() { return WEB ? "ZIPでダウンロード" : "フォルダを開く"; },
  get open() { return WEB ? "ダウンロード" : "開く"; },
  get site() { return WEB ? "この現場をまとめてダウンロード" : "現場のフォルダを開く"; },
  get out() { return WEB ? "書類をまとめてダウンロード（ZIP）" : "出力フォルダを開く"; },
  get check() { return WEB ? "提出前チェックをダウンロード" : "提出前チェックを開く"; },
  get sub() { return WEB ? "この書類をダウンロード（ZIP）" : "この書類のフォルダを開く"; },
};
let downloads = null, persist = false;
async function saveFile(filename, data) {
  if (downloads) {
    try { await downloads.save({ filename, data }); return status("ダウンロードしました：" + filename); }
    catch (e) { if (e?.code === "declined") return; if (!["unavailable", "not_granted", "capability_disabled", "capability_removed"].includes(e?.code)) throw new Error(e?.message || e); }
  }
  // Claude の外（ふつうのウェブページ）ではブラウザのダウンロードを使う
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data])); a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
let syncT = null;
function syncSoon() {
  if (!persist) return;
  clearTimeout(syncT);
  syncT = setTimeout(() => py.FS.syncfs(false, (e) => e && status("ブラウザに保存できませんでした", 5000)), 400);
}
async function webDesktop() {
  await pyReady;
  const FS = py.FS;
  FS.mkdirTree("/data");
  try {
    FS.mount(FS.filesystems.IDBFS, {}, "/data");
    await new Promise((ok, ng) => FS.syncfs(true, (e) => (e ? ng(e) : ok())));
    persist = true;
  } catch { persist = false; }
  const isDir = (p) => FS.isDir(FS.stat(p).mode);
  const zipOf = (p) => {
    py.runPython(`import shutil\nshutil.make_archive("/tmp/dl", "zip", ${JSON.stringify(p.split("/").slice(0, -1).join("/"))}, ${JSON.stringify(p.split("/").at(-1))})`);
    return FS.readFile("/tmp/dl.zip");
  };
  return {
    permissions: { state: async () => "granted" },
    os: { platform: async () => "web", homedir: async () => "/data" },
    window: {}, app: {},
    fs: {
      readFile: async (p, enc) => (enc === "utf8" ? FS.readFile(p, { encoding: "utf8" }) : FS.readFile(p)),
      writeFile: async (p, d) => { FS.writeFile(p, d); syncSoon(); },
      readdir: async (p) => FS.readdir(p).filter((n) => n !== "." && n !== "..").map((n) => { const m = FS.stat(p + "/" + n).mode; return { name: n, isFile: FS.isFile(m), isDirectory: FS.isDir(m), isSymbolicLink: false }; }),
      exists: async (p) => FS.analyzePath(p).exists,
      mkdir: async (p) => { FS.mkdirTree(p); syncSoon(); },
      stat: async (p) => { const st = FS.stat(p); return { size: st.size, isFile: FS.isFile(st.mode), isDirectory: FS.isDir(st.mode) }; },
    },
    shell: {
      openPath: async (p) => { const name = p.split("/").at(-1); if (isDir(p)) await saveFile(name + ".zip", zipOf(p)); else await saveFile(name, FS.readFile(p)); },
      showItemInFolder: async (p) => saveFile(p.split("/").at(-1), FS.readFile(p)),
      trashItem: async (p) => { py.runPython(`import os, shutil\np=${JSON.stringify(p)}\nshutil.rmtree(p) if os.path.isdir(p) else os.remove(p)`); syncSoon(); },
    },
  };
}
async function rpc(fn, ...args) {
  const r = await fetch("/api", { method: "POST", headers: { "X-Token": TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ fn, args }) });
  if (r.status === 403) throw new Error("アプリが終了しています。アプリを開き直してください");
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.ok;
}
function localDesktop() {
  const b64 = (u) => { let s = ""; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
  return {
    permissions: { state: async () => "granted" },
    os: { platform: () => rpc("platform"), homedir: () => rpc("homedir"), root: () => rpc("root") },
    window: {}, app: {},
    fs: {
      readFile: async (p, enc) => (enc === "utf8" ? rpc("readText", p) : b64ToBytes(await rpc("readB64", p))),
      writeFile: (p, d) => (typeof d === "string" ? rpc("writeText", p, d) : rpc("writeB64", p, b64(d))),
      readdir: (p) => rpc("readdir", p), exists: (p) => rpc("exists", p), mkdir: (p) => rpc("mkdir", p), stat: (p) => rpc("stat", p),
    },
    shell: { openPath: (p) => rpc("open", p), showItemInFolder: (p) => rpc("reveal", p), trashItem: (p) => rpc("trash", p) },
  };
}
async function loadLocal() {
  SPEC = await rpc("spec");
  py = { local: true };
  const m = $("#engine"); if (m) m.textContent = "";
  setInterval(() => rpc("ping").catch(() => status("アプリが終了しています。アプリを開き直してください", 0)), 20000);
  return py;
}

async function boot() {
  desktop = LOCAL ? localDesktop() : window.__testDesktop || (await window.claude?.use?.("desktop").catch(() => null));
  pyReady = LOCAL ? loadLocal() : loadPython();
  if (WEB) return startWeb();
  if (!desktop?.fs) return offerInstall();
  disk = makeDisk(desktop);
  drawIcon();
  desktop.window?.setOptions?.({ width: 1280, height: 860, minWidth: 900, minHeight: 600 })?.catch(() => {});
  let perm = "granted";
  try { perm = await desktop.permissions.state("full-access"); } catch {}
  if (perm === "granted") return start();
  $("#bootMsg").textContent = perm === "unavailable"
    ? "パソコンのフォルダを使う許可が、まだ確認できません。少し待ってから下のボタンを押してください。"
    : "書類をパソコンのフォルダに保存するため、最初に一度だけ許可が必要です。";
  const b = document.createElement("button");
  b.className = "main"; b.textContent = perm === "denied" ? "許可の設定を開く" : "はじめる";
  b.onclick = async () => {
    try {
      if (perm === "denied") await desktop.permissions.manage();
      else await desktop.permissions.request(["full-access"]);
      if ((await desktop.permissions.state("full-access")) === "granted") start();
      else $("#bootMsg").textContent = "許可されなかったので、フォルダに保存できません。もう一度ボタンを押すと、やり直せます。";
    } catch (e) { $("#bootMsg").textContent = "許可を確認できませんでした：" + errText(e); }
  };
  $("#bootBtns").replaceChildren(b);
}

async function startWeb() {
  WEB = true;
  $("#bootMsg").textContent = "準備しています…（はじめは1分ほどかかります）";
  $("#bootBtns").replaceChildren();
  try {
    downloads = (await window.claude?.use?.("downloads").catch(() => null)) || null;
    desktop = await webDesktop();
    disk = makeDisk(desktop);
  } catch (e) { $("#bootMsg").textContent = "準備できませんでした：" + errText(e); return; }
  return start();
}

async function offerInstall() {
  const msg = $("#bootMsg"), box = $("#bootBtns");
  let state = "unavailable";
  try { state = await desktop?.install?.state(); } catch {}
  if (state === "available" || (state === "installed" && desktop.install.open)) {
    msg.textContent = state === "installed"
      ? "このパソコンにはアプリが入っています。下のボタンで開いてください。"
      : "このアプリはパソコンに入れて使います。下のボタンを押すと、Mac でも Windows でもアプリとして入ります。";
    const b = document.createElement("button");
    b.className = "main"; b.textContent = state === "installed" ? "アプリを開く" : "アプリとして入れる";
    b.onclick = async () => {
      const r = await desktop.install[state === "installed" ? "open" : "request"]().catch(() => "failed");
      if (r === "installed") msg.textContent = "入れました。アプリの一覧（Mac は Launchpad、Windows はスタートメニュー）から「解体届出アプリ」を開いてください。";
      else if (r === "failed" || r === "unavailable") msg.textContent = "うまくいきませんでした。Claude のデスクトップアプリで開き直してください。";
    };
    box.replaceChildren(b);
  } else {
    msg.textContent = "このアプリはパソコンに入れて使います。Claude のデスクトップアプリ（Mac・Windows）でこのページを開くと、「アプリとして入れる」ボタンが出ます。";
  }
}

async function start() {
  try {
    const plat = await desktop.os.platform();
    SEP = plat === "win32" ? "\\" : "/";
    const home = await desktop.os.homedir();
    ROOT = LOCAL ? await desktop.os.root() : WEB ? "/data/解体届出" : J(home, "Documents", "解体届出");
    await disk.mkdir(J(ROOT, "現場"));
    await disk.mkdir(J(ROOT, "マスタ"));
  } catch (e) {
    $("#bootMsg").textContent = "フォルダを用意できませんでした：" + errText(e);
    return;
  }
  $("#boot").hidden = true; $("#app").hidden = false;
  $("#rootPath").textContent = WEB ? (persist ? "入力はこのブラウザに保存されます。書類はダウンロードで受け取ります" : "このブラウザでは入力が残りません。閉じる前に書類をダウンロードしてください") : "保存先：" + ROOT;
  if (WEB) $("#openRoot").textContent = "全部をZIPでダウンロード";
  $("#newSite").onclick = newSiteDialog;
  $("#sampleBtn").onclick = sampleDialog;
  $("#masterBtn").onclick = () => openMaster();
  $("#openRoot").onclick = () => disk.open(ROOT).catch((e) => status("開けませんでした：" + errText(e)));
  st.master = await readJSON(J(ROOT, "マスタ", "会社マスタ.json"), { 会社情報: {}, 重機: [], 処分先: [] });
  await refreshSites();
  const restore = (d) => { if (d?.view === "site" && st.sites.includes(d.cur)) openSite(d.cur, d.tab); else if (d?.view === "master") openMaster(); else home(); };
  hot ? hot.ready(restore) : restore(null);
}

function makeDisk(d) {
  const fs = d.fs, sh = d.shell;
  return {
    readText: (p) => fs.readFile(p, "utf8"), writeText: (p, s) => fs.writeFile(p, s, "utf8"),
    readBytes: (p) => fs.readFile(p), writeBytes: (p, b) => fs.writeFile(p, b),
    list: (p) => fs.readdir(p), mkdir: (p) => fs.mkdir(p, { recursive: true }), exists: (p) => fs.exists(p),
    stat: (p) => fs.stat(p), open: (p) => sh.openPath(p), reveal: (p) => sh.showItemInFolder(p), trash: (p) => sh.trashItem(p),
  };
}

async function readJSON(p, dflt) {
  try { return JSON.parse(await disk.readText(p)); } catch (e) { return dflt; }
}

// ---------- Python（書類を作る仕組み） ----------
// zip・whl は .b64.txt（base64 の文字）で置いてあるので、読むときに元に戻す
const realFetch = window.fetch.bind(window);
function b64ToBytes(t) {
  const bin = atob(t.trim()), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
window.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url || String(input);
  if (/\.(zip|whl)(\?.*)?$/.test(url)) {
    const r = await realFetch(url.replace(/(\?.*)?$/, ".b64.txt")); // 元の init には zip の integrity が入っているので渡さない
    if (!r.ok) return r;
    return new Response(b64ToBytes(await r.text()), { status: 200, headers: { "Content-Type": "application/octet-stream" } });
  }
  return realFetch(input, init);
};
async function fetchBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + " を読めません（" + r.status + "）");
  return new Uint8Array(await r.arrayBuffer());
}

async function loadPython() {
  const say = (t) => { const m = $("#engine"); if (m) m.textContent = t; };
  try {
    if (!window.loadPyodide) await new Promise((ok, ng) => { const s = document.createElement("script"); s.src = PYV + "pyodide.js"; s.onload = ok; s.onerror = () => ng(new Error("pyodide.js を読めません")); document.head.appendChild(s); });
    const base = new URL(PYV, document.baseURI).href;
    const p = await window.loadPyodide({ indexURL: base });
    await p.loadPackage(["lxml", "pillow"], { messageCallback: () => {} });
    const files = await (await fetch(PYV + "files.json")).json();
    for (const w of files.wheels) p.unpackArchive(await fetchBytes(PYV + w), "wheel", { extractDir: "/lib/python3.13/site-packages" });
    p.FS.mkdirTree("/app");
    p.unpackArchive(await fetchBytes("engine.zip"), "zip", { extractDir: "/app" });
    await p.runPythonAsync("import sys, os\nsys.path.insert(0, '/app')\nos.chdir('/app')\nimport todoke.app");
    SPEC = JSON.parse(p.pyimport("todoke.app").spec("/app"));
    py = p;
    say("");
    return p;
  } catch (e) {
    say("書類を作る仕組みを読み込めませんでした：" + errText(e));
    throw e;
  }
}

const pyApp = () => py.pyimport("todoke.app");
function pyWrite(path, data) {
  py.FS.mkdirTree(path.split("/").slice(0, -1).join("/"));
  py.FS.writeFile(path, data);
}
function pyRm(path) {
  py.runPython(`import shutil, os\np=${JSON.stringify(path)}\nif os.path.exists(p): shutil.rmtree(p)`);
}

// パソコンのフォルダ → アプリの中へ（素材と前回の出力の控え）
async function copyIn(pcDir, vDir) {
  if (!(await disk.exists(pcDir))) return;
  for (const e of await disk.list(pcDir)) {
    if (e.name.startsWith(".")) continue;
    const a = J(pcDir, e.name), b = vDir + "/" + e.name;
    if (e.isDirectory) { py.FS.mkdirTree(b); await copyIn(a, b); }
    else if (e.isFile) {
      try { pyWrite(b, await disk.readBytes(a)); }
      catch (err) { throw new Error(`「${e.name}」を読めませんでした（${errText(err)}）。大きすぎるときは小さくしてから入れ直してください`); }
    }
  }
}

// ---------- 現場の一覧 ----------
async function refreshSites() {
  let names = [];
  try { names = (await disk.list(J(ROOT, "現場"))).filter((e) => e.isDirectory && !e.name.startsWith(".")).map((e) => e.name); } catch {}
  names.sort((a, b) => a.localeCompare(b, "ja"));
  st.sites = names;
  const info = await Promise.all(names.map((n) => readJSON(J(ROOT, "現場", n, "現場入力.json"), null)));
  $("#siteList").innerHTML = names.length
    ? names.map((n, i) => {
        const g = info[i]?.現場 || {};
        const sub = [g.工事場所_市区町村, g.工事着手日 && "着手 " + g.工事着手日].filter(Boolean).join("　");
        return `<button data-site="${esc(n)}" aria-current="${st.view === "site" && st.cur === n}">${esc(n)}<small>${esc(sub || (info[i] ? "入力中" : "アプリの入力なし"))}</small></button>`;
      }).join("")
    : `<p class="note" style="color:#b9d6cc">まだ現場がありません。「新しい現場」から始めてください。</p>`;
  for (const b of $("#siteList").querySelectorAll("button")) b.onclick = () => openSite(b.dataset.site);
}

function markNav() {
  for (const b of $("#siteList").querySelectorAll("button")) b.setAttribute("aria-current", String(st.view === "site" && st.cur === b.dataset.site));
}

function home() {
  st.view = "home"; st.cur = null; markNav();
  $("#main").innerHTML = `
  <section class="hero">
    <div><h2>入れたら、書類ができる。</h2>
    <p>現場の情報を画面で入れて「書類を作る」を押すと、届出書・別表・工程表・委任状・石綿の掲示・提出前チェックが、現場ごとのフォルダに入ります。工期を変えて作り直すと、新しい版として全部の書類に反映されます。</p>
    <p class="note" style="color:#b9d6cc">${WEB ? "ウェブ版：何も入れずに使えます。できた書類はダウンロードで受け取ります" : "保存先：" + esc(ROOT)}</p>
    <p id="engine" class="note" style="color:#e6f5c8">${py ? "" : "書類を作る仕組みを読み込み中…（はじめは少し時間がかかります）"}</p></div>
    <div class="flow">
      <div><b>1</b>会社の情報を一度だけ入れる（元請・代理人・重機・処分先）</div>
      <div><b>2</b>「新しい現場」で現場名を決め、場所・建物・工期を入れる</div>
      <div><b>3</b>写真・位置図などを「写真・図面」に入れる</div>
      <div><b>4</b>「書類を作る」を押す → フォルダに書類が入る</div>
      <div><b>5</b>「提出前チェック」を見て、担当者が確認して提出</div>
    </div>
  </section>
  <div class="card"><h3>最終確認と提出は担当者が行います</h3>
  <p style="margin:0">分からない所や確認が要る所は「要確認」として残り、その手続きは「保留」になります。空欄の要否は「不要」にはしません。窓口のログイン・送信・受付状況の確認は担当者が行ってください。</p></div>`;
}

// ---------- ダイアログ ----------
function dialog(html, onOk, okLabel = "OK") {
  const d = $("#dlg");
  $("#dlgBody").innerHTML = html + `<p class="err" id="dlgErr"></p><div class="row"><button id="dlgNo">やめる</button><button class="main" id="dlgOk">${esc(okLabel)}</button></div>`;
  d.hidden = false;
  const close = () => (d.hidden = true);
  $("#dlgNo").onclick = close;
  $("#dlgOk").onclick = async () => {
    $("#dlgOk").disabled = true;
    try { const r = await onOk(); if (r !== false) close(); }
    catch (e) { $("#dlgErr").textContent = errText(e); }
    $("#dlgOk").disabled = false;
  };
  $("#dlgBody").querySelector("input,select")?.focus();
}

function checkName(n) {
  n = n.trim();
  if (!n) throw new Error("現場名を入れてください");
  if (BAD.test(n)) throw new Error('現場名に \\ / : * ? " < > | は使えません');
  if (st.sites.includes(n)) throw new Error("同じ名前の現場があります");
  return n;
}

function newSiteDialog() {
  dialog(`<h3>新しい現場</h3><div class="f"><label for="nsName">現場名</label><input id="nsName" placeholder="例：山田邸"><small>フォルダ名とファイル名に使います</small></div>`, async () => {
    const n = checkName($("#nsName").value);
    const dir = J(ROOT, "現場", n);
    await disk.mkdir(dir);
    for (const k of SPEC?.素材 || ["写真", "位置図", "配置図", "交通安全対策図", "石綿", "その他"]) await disk.mkdir(J(dir, "素材", k));
    await disk.writeText(J(dir, "現場入力.json"), JSON.stringify({ 現場: { 現場名: n, 工事名称: n + " 解体工事" }, 工程: [], 休工日: [], 資材: [], 機械: [], 石綿: {}, 石綿結果: [] }, null, 1));
    await refreshSites();
    openSite(n);
  }, "作る");
}

async function sampleDialog() {
  if (!py) { status("書類を作る仕組みを読み込み中です。少し待ってください", 4000); await pyReady.catch(() => {}); if (!py) return; }
  const opts = ["高槻市（代理届）", "大阪市（本人届・写真なし）", "神戸市（石綿除去あり）", "京都市（代理届）"];
  dialog(`<h3>見本の現場を入れる</h3><p class="note" style="margin:0">架空のデータで、入れ方と出来上がりを試せます。会社の情報が空なら、見本の会社も入ります。</p>
  <div class="f"><label for="smWhich">見本</label><select id="smWhich">${opts.map((o) => `<option>${esc(o)}</option>`).join("")}</select></div>
  <div class="f"><label for="smName">現場名</label><input id="smName" value="見本_高槻"></div>`, async () => {
    const n = checkName($("#smName").value);
    if (WEB) {
      pyApp().sample(ROOT, $("#smWhich").value, n);
      syncSoon();
      st.master = await readJSON(J(ROOT, "マスタ", "会社マスタ.json"), st.master);
      await refreshSites();
      return openSite(n);
    }
    if (py.local) {
      await rpc("sample", $("#smWhich").value, n);
      st.master = await readJSON(J(ROOT, "マスタ", "会社マスタ.json"), st.master);
      await refreshSites();
      return openSite(n);
    }
    const hadMaster = await disk.exists(J(ROOT, "マスタ", "会社マスタ.json"));
    pyRm("/app/マスタ"); pyRm("/app/現場");
    if (hadMaster) pyWrite("/app/マスタ/会社マスタ.json", new TextEncoder().encode(JSON.stringify(st.master)));
    const r = JSON.parse(pyApp().sample("/app", $("#smWhich").value, n));
    const files = r.ファイル.concat(hadMaster ? [] : ["マスタ/会社マスタ.json"]);
    for (const f of files) {
      const parts = f.split("/");
      await disk.mkdir(J(ROOT, ...parts.slice(0, -1)));
      await disk.writeBytes(J(ROOT, ...parts), py.FS.readFile("/app/" + f));
    }
    for (const k of SPEC.素材) await disk.mkdir(J(ROOT, "現場", n, "素材", k));
    if (!hadMaster) st.master = await readJSON(J(ROOT, "マスタ", "会社マスタ.json"), st.master);
    await refreshSites();
    openSite(n);
  }, "入れる");
  const sel = $("#smWhich");
  sel.onchange = () => { $("#smName").value = "見本_" + sel.value.replace(/（.*/, ""); };
}

// ---------- 入力画面 ----------
const TABS = [
  { name: "場所・建物", kv: ["基本", "建物"] },
  { name: "発注者・届出者", kv: ["発注者", "届出者", "元請"] },
  { name: "工期・工程表", kv: ["工期"], tables: ["工程", "休工日"], koutei: true },
  { name: "届出の要否", kv: ["要否"] },
  { name: "特定建設作業", kv: ["特定建設作業"], tables: ["機械"] },
  { name: "道路使用", kv: ["道路使用"] },
  { name: "石綿", sek: true, tables: ["石綿結果"] },
  { name: "廃棄物", tables: ["資材"] },
  { name: "写真・図面", sozai: true },
  { name: "書類を作る", build: true },
];
const blankSite = () => ({ 現場: {}, 工程: [], 休工日: [], 資材: [], 機械: [], 石綿: {}, 石綿結果: [] });

async function openSite(name, tab = 0) {
  if (!SPEC) {
    $("#main").innerHTML = `<p class="note" id="engine">書類を作る仕組みを読み込み中…（はじめは少し時間がかかります）</p>`;
    await pyReady.catch(() => {});
    if (!SPEC) return;
  }
  st.view = "site"; st.cur = name; st.tab = tab; st.last = null;
  st.data = Object.assign(blankSite(), await readJSON(J(ROOT, "現場", name, "現場入力.json"), {}));
  markNav();
  renderSite();
}

function renderSite() {
  const t = TABS[st.tab];
  $("#main").innerHTML = `
  <div class="top"><h2>${esc(st.cur)}</h2><span class="saved" id="saved"></span>
    <button class="small" id="openSiteDir">${T.site}</button></div>
  <div class="tabs" role="tablist">${TABS.map((x, i) => `<button role="tab" aria-selected="${i === st.tab}" data-tab="${i}">${esc(x.name)}</button>`).join("")}</div>
  <div id="pane"></div>`;
  for (const b of $("#main").querySelectorAll("[data-tab]")) b.onclick = () => { st.tab = +b.dataset.tab; renderSite(); };
  $("#openSiteDir").onclick = () => disk.open(J(ROOT, "現場", st.cur)).catch((e) => status(errText(e)));
  const pane = $("#pane");
  if (t.kv) pane.insertAdjacentHTML("beforeend", t.kv.map((g) => kvGroup(g, SPEC.現場.filter((f) => f.区分 === g), "現場")).join(""));
  if (t.koutei) pane.insertAdjacentHTML("beforeend", kouteiTools());
  if (t.sek) pane.insertAdjacentHTML("beforeend", kvGroup("石綿の事前調査", SPEC.石綿, "石綿"));
  for (const tb of t.tables || []) pane.insertAdjacentHTML("beforeend", tableBlock(tb, SPEC.表[tb], "site"));
  if (t.sozai) renderSozai(pane);
  if (t.build) renderBuild(pane);
  bindFields(pane, st.data, saveSite);
  if (t.koutei) { $("#autoKoutei").onclick = autoKoutei; drawGantt(); }
}

function fieldInput(f, val, id) {
  const v = val ?? "";
  if (f.種類 === "list") {
    const opts = f.選択肢 || [];
    const extra = v !== "" && !opts.includes(v) ? [v] : [];
    return `<select id="${id}"><option value="">（未選択）</option>${opts.concat(extra).map((o) => `<option${o === v ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
  }
  const type = { date: "date", datetime: "datetime-local", time: "time", number: "number" }[f.種類] || "text";
  let vv = String(v);
  if (type === "datetime-local") vv = vv.replace(" ", "T").slice(0, 16);
  if (type === "time") vv = vv.slice(0, 5);
  return `<input id="${id}" type="${type}"${type === "number" ? ' step="any" inputmode="decimal"' : ""} value="${esc(vv)}">`;
}

const label = (k) => k.replace(/_/g, " ");

function kvGroup(title, fields, sect) {
  if (!fields.length) return "";
  return `<section class="grp"><h3>${esc(title)}</h3><div class="fields">${fields.map((f) => {
    const id = `kv-${sect}-${f.項目}`;
    return `<div class="f"><label for="${esc(id)}">${esc(label(f.項目))}</label>${fieldInput(f, st.data?.[sect]?.[f.項目] ?? (sect === "会社情報" ? st.master.会社情報[f.項目] : undefined), esc(id))}${f.説明 ? `<small>${esc(f.説明)}</small>` : ""}</div>`;
  }).join("")}</div></section>`;
}

function tableBlock(name, def, owner) {
  const rows = (owner === "site" ? st.data[name] : st.master[name]) || [];
  const cols = def.列;
  return `<section class="grp" data-table="${esc(name)}" data-owner="${owner}"><h3>${esc(name === "資材" ? "廃棄物（特定建設資材）" : name)}</h3>
  <p class="note" style="margin:-4px 0 8px">${esc(def.説明)}</p>
  <div class="scroll"><table><thead><tr>${cols.map((c) => `<th>${esc(label(c.列))}</th>`).join("")}<th class="x"></th></tr></thead>
  <tbody>${rows.map((r, i) => `<tr>${cols.map((c) => `<td>${fieldInput({ 種類: c.種類, 選択肢: c.選択肢 }, r[c.列], esc(`tb-${owner}-${name}-${i}-${c.列}`))}</td>`).join("")}<td class="x"><button class="small" data-del="${i}" aria-label="${i + 1}行目を消す">×</button></td></tr>`).join("")}</tbody></table></div>
  <div class="tblbar"><button class="small" data-add>＋ 行を足す</button></div></section>`;
}

function readVal(el, kind) {
  let v = el.value;
  if (v === "") return undefined;
  if (kind === "number") { const n = Number(v); return Number.isFinite(n) ? n : v; }
  return v;
}

// 入力欄の変更を受け取り、すぐ保存する
function bindFields(root, data, save) {
  const kinds = {};
  for (const f of SPEC.現場) kinds["現場/" + f.項目] = f.種類;
  for (const f of SPEC.石綿) kinds["石綿/" + f.項目] = f.種類;
  for (const f of SPEC.会社) kinds["会社情報/" + f.項目] = f.種類;
  root.addEventListener("input", (ev) => {
    const el = ev.target;
    if (!el.id) return;
    let m;
    if ((m = el.id.match(/^kv-([^-]+)-(.+)$/))) {
      const [, sect, key] = m;
      const tgt = sect === "会社情報" ? st.master.会社情報 : (data[sect] ||= {});
      const v = readVal(el, kinds[sect + "/" + key]);
      if (v === undefined) delete tgt[key]; else tgt[key] = v;
      sect === "会社情報" ? saveMaster() : save();
    } else if ((m = el.id.match(/^tb-(site|master)-([^-]+)-(\d+)-(.+)$/))) {
      const [, owner, name, i, col] = m;
      const rows = owner === "site" ? data[name] : st.master[name];
      const def = (owner === "site" ? SPEC.表 : SPEC.会社表)[name].列.find((c) => c.列 === col);
      const v = readVal(el, def.種類);
      if (v === undefined) delete rows[+i][col]; else rows[+i][col] = v;
      owner === "site" ? save() : saveMaster();
      if (name === "工程" || name === "休工日") drawGantt();
    }
  });
  for (const sec of root.querySelectorAll("[data-table]")) {
    const name = sec.dataset.table, owner = sec.dataset.owner;
    const rows = () => (owner === "site" ? (data[name] ||= []) : (st.master[name] ||= []));
    const redraw = () => { owner === "site" ? (saveSite(), renderSite()) : (saveMaster(), openMaster()); };
    sec.querySelector("[data-add]").onclick = () => { rows().push({}); redraw(); };
    for (const b of sec.querySelectorAll("[data-del]")) b.onclick = () => { rows().splice(+b.dataset.del, 1); redraw(); };
  }
}

let saveT = null;
function saveSite() {
  const name = st.cur, data = st.data;
  const s = $("#saved"); if (s) s.textContent = "保存中…";
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    try {
      await disk.writeText(J(ROOT, "現場", name, "現場入力.json"), JSON.stringify(data, null, 1));
      const s2 = $("#saved"); if (s2 && st.cur === name) s2.textContent = "保存しました";
    } catch (e) { status("保存できませんでした：" + errText(e), 6000); }
  }, 500);
}
let saveMT = null;
function saveMaster() {
  const s = $("#saved"); if (s) s.textContent = "保存中…";
  clearTimeout(saveMT);
  saveMT = setTimeout(async () => {
    try {
      await disk.writeText(J(ROOT, "マスタ", "会社マスタ.json"), JSON.stringify(st.master, null, 1));
      const s2 = $("#saved"); if (s2) s2.textContent = "保存しました";
    } catch (e) { status("保存できませんでした：" + errText(e), 6000); }
  }, 500);
}

// ---------- 工程表 ----------
const PLAN = [
  ["仮設工事（足場・養生）", "仮設", "手作業", 0.1],
  ["内装材・設備の撤去", "建築設備・内装材等", "手作業", 0.2],
  ["屋根ふき材の撤去", "屋根ふき材", "手作業", 0.1],
  ["上部構造の解体", "外装材・上部構造部分", "手作業・機械作業の併用", 0.3, true],
  ["基礎の撤去", "基礎・基礎ぐい", "手作業・機械作業の併用", 0.18, true],
  ["整地・片付け", "整地・完了", "手作業・機械作業の併用", 0.12],
];
const pd = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return y ? new Date(y, m - 1, d) : null; };
const fd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function workDays(a, b) {
  const off = st.data.現場.休工の曜日 || "なし";
  const rest = new Set((st.data.休工日 || []).map((r) => r.日付).filter(Boolean));
  const out = [];
  for (let d = new Date(a); d <= b; d.setDate(d.getDate() + 1)) {
    const w = d.getDay();
    if ((off.includes("日") && w === 0) || (off.includes("土") && w === 6) || rest.has(fd(d))) continue;
    out.push(new Date(d));
  }
  return out;
}

function kouteiTools() {
  return `<section class="grp"><h3>工程表</h3>
  <p class="note" style="margin:-4px 0 8px">工事着手日と工事完了日を入れて「工程を自動で入れる」を押すと、ふつうの解体の流れで工程の表を埋めます。そのあと日付を直せます。工程表のPDFは「書類を作る」で作ります。</p>
  <div class="tblbar"><button class="dark" id="autoKoutei">工程を自動で入れる</button></div>
  <div class="gantt" id="gantt" aria-label="工程の見通し"></div></section>`;
}

function autoKoutei() {
  const g = st.data.現場, a = pd(g.工事着手日), b = pd(g.工事完了日);
  if (!a || !b || b < a) return status("先に「工事着手日」と「工事完了日」を入れてください", 4000);
  const days = workDays(a, b);
  if (days.length < PLAN.length) return status("工期が短すぎて自動では入れられません。表に直接入れてください", 5000);
  const run = () => {
    const rows = [];
    let i = 0;
    PLAN.forEach(([name, kubun, how, ratio, tokutei], k) => {
      const n = k === PLAN.length - 1 ? days.length - i : Math.max(1, Math.round(days.length * ratio));
      const s = days[Math.min(i, days.length - 1)], e = days[Math.min(i + n - 1, days.length - 1)];
      rows.push({ 工程名: name, 区分: kubun, 作業方法: how, 開始日: fd(s), 終了日: fd(e), 作業開始時刻: "08:00", 作業終了時刻: "17:00", ...(tokutei ? { 特定建設作業: "○" } : {}) });
      i = Math.min(i + n, days.length - 1);
    });
    st.data.工程 = rows;
    saveSite(); renderSite();
    status("工程を入れました。特定建設作業の日（機械を使う日）に○が付いています。確認して直してください", 6000);
  };
  if ((st.data.工程 || []).length) dialog(`<h3>工程を入れ直しますか？</h3><p style="margin:0">いまの工程の表（${st.data.工程.length}行）を消して、自動の工程に置き換えます。</p>`, run, "置き換える");
  else run();
}

function drawGantt() {
  const el = $("#gantt"); if (!el) return;
  const rows = (st.data.工程 || []).filter((r) => pd(r.開始日) && pd(r.終了日));
  if (!rows.length) { el.innerHTML = ""; return; }
  const a = Math.min(...rows.map((r) => pd(r.開始日))), b = Math.max(...rows.map((r) => pd(r.終了日)));
  const span = (b - a) / 864e5 + 1;
  el.innerHTML = rows.map((r) => {
    const s = (pd(r.開始日) - a) / 864e5, e = (pd(r.終了日) - a) / 864e5 + 1;
    return `<div><span>${esc(r.工程名 || r.区分 || "")}</span><span><i class="${r.特定建設作業 ? "t" : ""}" style="margin-left:${(s / span) * 100}%;width:${Math.max(1, ((e - s) / span) * 100)}%" title="${esc(r.開始日)}〜${esc(r.終了日)}"></i></span></div>`;
  }).join("") + `<p class="note" style="margin:4px 0 0">${esc(fd(new Date(a)))} 〜 ${esc(fd(new Date(b)))}　<span style="color:var(--coral)">■</span> 特定建設作業</p>`;
}

// ---------- 写真・図面 ----------
async function renderSozai(pane) {
  const base = J(ROOT, "現場", st.cur, "素材");
  const help = { 写真: "建物の外観。カラー写真", 位置図: "現場の場所が分かる地図", 配置図: "敷地と建物の配置", 交通安全対策図: "道路使用で使う図", 石綿: "石綿の調査結果など", その他: "そのほかの書類" };
  pane.insertAdjacentHTML("beforeend", `<p class="note">ファイルを選ぶと、現場のフォルダ（素材）にコピーします。フォルダに直接入れても大丈夫です。写真・図は JPEG・PNG・PDF。</p><div id="sozai"></div>`);
  const box = $("#sozai");
  for (const k of SPEC.素材) {
    const dir = J(base, k);
    await disk.mkdir(dir).catch(() => {});
    let files = [];
    try { files = (await disk.list(dir)).filter((e) => e.isFile && !e.name.startsWith(".")); } catch {}
    const sizes = await Promise.all(files.map((f) => disk.stat(J(dir, f.name)).then((s) => s.size, () => 0)));
    const sec = document.createElement("section");
    sec.className = "grp";
    sec.innerHTML = `<h3>${esc(k)}</h3><p class="note" style="margin:-4px 0 8px">${esc(help[k] || "")}</p>
      <div class="files">${files.map((f, i) => `<div class="file"><span>${esc(f.name)}　<small class="note">${(sizes[i] / 1048576).toFixed(1)} MB</small></span><button class="small" data-open="${esc(f.name)}">${T.open}</button><button class="small" data-trash="${esc(f.name)}">ゴミ箱へ</button></div>`).join("") || `<p class="note" style="margin:0">まだありません</p>`}</div>
      <div class="tblbar"><label class="small" style="display:inline-flex"><input type="file" multiple accept="image/*,.pdf" data-add="${esc(k)}" aria-label="${esc(k)}のファイルを選ぶ" style="min-height:36px;width:auto"></label><button class="small" data-dir="${esc(k)}">${T.dir}</button></div>`;
    box.appendChild(sec);
    for (const b of sec.querySelectorAll("[data-open]")) b.onclick = () => disk.open(J(dir, b.dataset.open)).catch((e) => status(errText(e)));
    for (const b of sec.querySelectorAll("[data-trash]")) b.onclick = async () => { await disk.trash(J(dir, b.dataset.trash)).catch((e) => status("ゴミ箱に移せませんでした：" + errText(e))); renderSite(); };
    sec.querySelector("[data-dir]").onclick = () => disk.open(dir).catch((e) => status(errText(e)));
    sec.querySelector("[data-add]").onchange = async (ev) => {
      for (const f of ev.target.files) {
        const name = f.name.replace(/[\\/:*?"<>|]/g, "_");
        await disk.writeBytes(J(dir, name), new Uint8Array(await f.arrayBuffer()));
      }
      status(`${ev.target.files.length}件を入れました`);
      renderSite();
    };
  }
}

// ---------- 書類を作る ----------
const pill = (s) => `<span class="pill ${s.startsWith("保留") ? "p-hold" : s === "不要" ? "p-no" : "p-ok"}">${esc(s)}</span>`;

async function versions() {
  const d = J(ROOT, "現場", st.cur, "出力");
  try { return (await disk.list(d)).filter((e) => e.isDirectory && /^v\d{3}_/.test(e.name)).map((e) => e.name).sort(); } catch { return []; }
}

async function renderBuild(pane) {
  const g = st.data.現場;
  const where = [g.工事場所_都道府県, g.工事場所_市区町村, g.工事場所_町名番地].filter(Boolean).join("");
  pane.insertAdjacentHTML("beforeend", `
  <section class="hero" style="grid-template-columns:1fr">
    <div><h2 style="font-size:30px">書類を作る</h2>
    <p>${esc(where || "工事場所がまだ入っていません")}　${g.工事着手日 ? "着手 " + esc(g.工事着手日) : ""}${g.工事完了日 ? "〜 完了 " + esc(g.工事完了日) : ""}</p>
    <p>押すたびに新しい版（v001、v002…）のフォルダができ、前の版はそのまま残ります。</p>
    <button class="main" id="doBuild">書類を作る</button> <span id="engine" class="note" style="color:#e6f5c8">${py ? "" : "書類を作る仕組みを読み込み中…"}</span></div>
  </section>
  <div id="result"></div>
  <section class="grp"><h3>これまでに作った版</h3><div class="files" id="vers"></div></section>`);
  $("#doBuild").onclick = doBuild;
  if (st.last) showResult(st.last);
  const vs = await versions();
  const vb = $("#vers"); if (!vb) return;
  vb.innerHTML = vs.length ? vs.slice().reverse().map((v) => `<div class="file"><span>${esc(v)}</span><button class="small" data-v="${esc(v)}" data-f="00_提出前チェック.xlsx">提出前チェック</button><button class="small" data-v="${esc(v)}">${T.dir}</button></div>`).join("") : `<p class="note" style="margin:0">まだありません</p>`;
  for (const b of vb.querySelectorAll("[data-v]")) b.onclick = () => disk.open(J(ROOT, "現場", st.cur, "出力", b.dataset.v, ...(b.dataset.f ? [b.dataset.f] : []))).catch((e) => status(errText(e)));
}

async function doBuild() {
  const btn = $("#doBuild");
  btn.disabled = true;
  const say = (t) => { btn.textContent = t; };
  try {
    if (!py) { say("準備中…"); await pyReady; }
    clearTimeout(saveT);
    const name = st.cur, pc = J(ROOT, "現場", name), v = "/app/現場/" + name;
    await disk.writeText(J(pc, "現場入力.json"), JSON.stringify(st.data, null, 1));
    if (py.local || WEB) {
      await disk.writeText(J(ROOT, "マスタ", "会社マスタ.json"), JSON.stringify(st.master, null, 1));
      say("書類を作成中…");
      await new Promise((ok) => setTimeout(ok, 30));
      const n0 = new Date(), q = (x) => String(x).padStart(2, "0");
      const now = `${fd(n0)}T${q(n0.getHours())}:${q(n0.getMinutes())}:${q(n0.getSeconds())}`;
      const r = WEB ? JSON.parse(pyApp().run("/app", pc, now, J(ROOT, "マスタ", "会社マスタ.xlsx"))) : await rpc("build", name, now);
      if (WEB) syncSoon();
      r.pcDir = J(pc, ...r.出力.split("/"));
      if (st.cur === name) { st.last = r; renderSite(); }
      status("書類を作りました：" + r.出力.split("/").at(-1), 5000);
      return;
    }
    say("ファイルを読み込み中…");
    pyRm("/app/現場"); pyRm("/app/マスタ");
    pyWrite("/app/マスタ/会社マスタ.json", new TextEncoder().encode(JSON.stringify(st.master)));
    pyWrite(v + "/現場入力.json", new TextEncoder().encode(JSON.stringify(st.data)));
    py.FS.mkdirTree(v + "/素材");
    await copyIn(J(pc, "素材"), v + "/素材");
    const vs = await versions();
    for (const x of vs) py.FS.mkdirTree(v + "/出力/" + x);
    if (vs.length) {
      const c = J(pc, "出力", vs.at(-1), "入力控え.json");
      if (await disk.exists(c)) pyWrite(v + "/出力/" + vs.at(-1) + "/入力控え.json", await disk.readBytes(c));
    }
    say("書類を作成中…");
    await new Promise((r) => setTimeout(r, 30));
    const n = new Date(), p2 = (x) => String(x).padStart(2, "0");
    const now = `${fd(n)}T${p2(n.getHours())}:${p2(n.getMinutes())}:${p2(n.getSeconds())}`;
    const r = JSON.parse(pyApp().run("/app", v, now));
    say("フォルダに保存中…");
    const outParts = r.出力.split("/");
    for (const f of r.ファイル) {
      const parts = f.split("/");
      await disk.mkdir(J(pc, ...outParts, ...parts.slice(0, -1)));
      await disk.writeBytes(J(pc, ...outParts, ...parts), py.FS.readFile(v + "/" + r.出力 + "/" + f));
    }
    r.pcDir = J(pc, ...outParts);
    if (st.cur === name) { st.last = r; renderSite(); }
    status("書類を作りました：" + outParts.at(-1), 5000);
  } catch (e) {
    const box = $("#result");
    if (box) box.innerHTML = `<div class="card"><h3>作れませんでした</h3><p class="err" style="margin:0">${esc(errText(e))}</p></div>`;
    btn.disabled = false; btn.textContent = "書類を作る";
  }
}

function showResult(r) {
  const box = $("#result"); if (!box) return;
  const hold = r.結果.filter((x) => x.状態.startsWith("保留")).length;
  box.innerHTML = `
  <div class="card" style="border-color:var(--g2)">
    <h3>${esc(r.出力.split("/").at(-1))} を作りました</h3>
    <div class="kv"><b>受付先</b><span>${esc(r.受付先 || "要確認（工事場所から決められません）")}</span>
    <b>保留</b><span>${hold ? `${hold}件の手続きに確認が要ります（下の赤い所）` : "なし"}</span>
    ${r.変更.length ? `<b>前回から</b><span>${r.変更.map(esc).join("<br>")}</span>` : ""}</div>
    <div class="tblbar"><button class="dark" id="openOut">${T.out}</button><button id="openCheck">${T.check}</button></div>
  </div>
  ${r.結果.map((x) => `
  <div class="card"><h3>${esc(x.手続き)} ${pill(x.状態)}</h3>
    <div class="kv"><b>要否</b><span>${esc(x.要否)}（${esc(x.要否の根拠)}）</span>
    ${x.状態 !== "不要" ? `<b>提出先</b><span>${esc(x.受付先)}　${esc(x.方式)}</span>
    <b>期限</b><span>${esc(x.期限)}</span>
    ${/^https:\/\//.test(x.提出先URL || "") ? `<b>窓口</b><span><a href="${esc(x.提出先URL)}" target="_blank" rel="noopener">${esc(x.提出先URL)}</a></span>` : ""}` : ""}</div>
    ${[["未入力", "入っていない項目"], ["添付不足", "足りない添付"], ["容量形式", "容量・形式"], ["要確認", "要確認"], ["メモ", "メモ"]].map(([k, t]) => (x[k] || []).length ? `<p style="margin:10px 0 0;font-weight:500">${t}</p><ul>${x[k].map((s) => `<li>${esc(s)}</li>`).join("")}</ul>` : "").join("")}
    ${x.フォルダ && x.状態 !== "不要" ? `<div class="tblbar"><button class="small" data-sub="${esc(x.フォルダ)}">${T.sub}</button></div>` : ""}
  </div>`).join("")}`;
  $("#openOut").onclick = () => disk.open(r.pcDir).catch((e) => status(errText(e)));
  $("#openCheck").onclick = () => disk.open(J(r.pcDir, "00_提出前チェック.xlsx")).catch((e) => status(errText(e)));
  for (const b of box.querySelectorAll("[data-sub]")) b.onclick = () => disk.open(J(r.pcDir, b.dataset.sub)).catch((e) => status(errText(e)));
}

// ---------- 会社の情報 ----------
async function openMaster() {
  if (!SPEC) {
    $("#main").innerHTML = `<p class="note" id="engine">書類を作る仕組みを読み込み中…</p>`;
    await pyReady.catch(() => {});
    if (!SPEC) return;
  }
  st.view = "master"; st.cur = null; markNav();
  const groups = [...new Set(SPEC.会社.map((f) => f.区分))];
  $("#main").innerHTML = `<div class="top"><h2>会社の情報</h2><span class="saved" id="saved"></span></div>
  <p class="note">一度入れると、どの現場でも使います。現場の画面で空欄にした元請・代理人・技術者は、ここの内容が入ります。</p><div id="pane"></div>`;
  const pane = $("#pane");
  st.data = null;
  pane.insertAdjacentHTML("beforeend", groups.map((g) => kvGroup(g === "会社" ? "自社（元請）" : g, SPEC.会社.filter((f) => f.区分 === g), "会社情報")).join(""));
  for (const tb of Object.keys(SPEC.会社表)) pane.insertAdjacentHTML("beforeend", tableBlock(tb, SPEC.会社表[tb], "master"));
  bindFields(pane, {}, saveMaster);
}

// ---------- アイコン ----------
function drawIcon() {
  const c = document.createElement("canvas"); c.width = c.height = 256;
  const x = c.getContext("2d");
  x.fillStyle = "#00463c"; x.beginPath(); x.roundRect(0, 0, 256, 256, 56); x.fill();
  x.fillStyle = "#ffffff"; x.beginPath(); x.roundRect(58, 36, 140, 184, 12); x.fill();
  x.fillStyle = "#e6f5c8"; x.fillRect(58, 36, 140, 34);
  x.fillStyle = "#00463c"; x.font = "bold 26px sans-serif"; x.textAlign = "center"; x.fillText("届", 128, 63);
  const bars = [[78, 92, 50], [98, 112, 60], [120, 132, 50], [140, 152, 40]];
  bars.forEach(([bx, y, w], i) => { x.fillStyle = i === 2 ? "#ff6f59" : "#0b5f52"; x.beginPath(); x.roundRect(bx, y, w, 14, 4); x.fill(); });
  x.fillStyle = "#ff6f59"; x.beginPath(); x.arc(186, 196, 34, 0, Math.PI * 2); x.fill();
  x.strokeStyle = "#ffffff"; x.lineWidth = 9; x.lineCap = "round"; x.lineJoin = "round";
  x.beginPath(); x.moveTo(170, 196); x.lineTo(182, 208); x.lineTo(203, 184); x.stroke();
  desktop.app?.dock?.setIcon?.(c.toDataURL("image/png"))?.catch(() => {});
}

// 起動
boot().catch((e) => { $("#bootMsg").textContent = "起動できませんでした：" + errText(e); });
}

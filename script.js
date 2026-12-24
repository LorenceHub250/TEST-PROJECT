const KEY = "stockroom-data";
const $ = s => document.querySelector(s);

let db = { products: [], moves: [] };
let stored = {}, queue = Promise.resolve(), col = null, stopListening = null;
const ready = window.firebase && firebaseConfig.apiKey !== "PASTE_HERE";
if (ready) {
  firebase.initializeApp(firebaseConfig);
  col = firebase.firestore().collection("stockroom");
}

// online layout: "data" holds the products, and each month of transactions has its own record
function pack(d) {
  const months = {};
  d.moves.forEach(m => (months["m-" + m.date.slice(0, 7)] ||= []).push(m));
  const docs = { data: { v: d.v, json: JSON.stringify({ products: d.products, gloves: d.gloves }) } };
  Object.entries(months).forEach(([id, list]) => docs[id] = { json: JSON.stringify(list) });
  return docs;
}
function unpack(docs) {
  if (!docs.data) return { products: [], moves: [] };
  const main = JSON.parse(docs.data.json);
  const months = Object.keys(docs).filter(id => id.startsWith("m-")).sort().flatMap(id => JSON.parse(docs[id].json));
  const moves = [...(main.moves || []), ...months].sort((a, b) => (a.at || 0) - (b.at || 0));
  return { products: main.products, gloves: main.gloves, moves, v: docs.data.v };
}
// adds the two glove sizes once; an unused plain "Gloves" product is removed
function addGloves() {
  if (db.gloves) return false;
  const name = p => p.name.toLowerCase().replace(/[^a-z]/g, "");
  db.products = db.products.filter(p => name(p) !== "gloves" || db.moves.some(m => m.pid === p.id));
  [["Gloves (Medium)", "GLV-M"], ["Gloves (Small)", "GLV-S"]].forEach(([full, sku]) => {
    if (!db.products.some(p => name(p) === name({ name: full }))) db.products.push({ id: sku.toLowerCase(), sku, name: full, min: 5 });
  });
  return db.gloves = true;
}
const read = snap => { const docs = {}; snap.forEach(d => docs[d.id] = d.data()); return docs; };

// writes only if nobody else changed the data since this device last received it
function save() {
  const base = db.v || 0;
  db.v = base + 1;
  const next = pack(db);
  queue = queue.then(() => firebase.firestore().runTransaction(async t => {
    const snap = await t.get(col.doc("data"));
    if ((snap.data()?.v || 0) !== base) throw new Error("changed on another device");
    Object.entries(next).forEach(([id, doc]) => {
      if (id === "data" || doc.json !== stored[id]?.json) t.set(col.doc(id), doc);
    });
  })).then(() => { stored = next; }).catch(async e => {
    try { stored = read(await col.get({ source: "server" })); } catch (x) {}
    db = unpack(stored);
    $("#popup")?.close();
    render();
    alert("NOT saved: " + e.message + ". Check the latest stock and try again.");
  });
}

const typing = () => [...document.querySelectorAll("#view input, #view select")]
  .some(x => x === document.activeElement || (x.type !== "date" && x.value && x.value !== x.defaultValue && !["pick", "kind"].includes(x.id)));

if (ready) firebase.auth().onAuthStateChanged(user => {
  stopListening?.();
  $("#login").hidden = !!user; $("#app").hidden = !user;
  if (!user) { db = { products: [], moves: [] }; stored = {}; $("#view").innerHTML = ""; return; }
  stopListening = col.onSnapshot({ includeMetadataChanges: true }, snap => {
    if (snap.metadata.hasPendingWrites || snap.metadata.fromCache) return;
    const docs = read(snap);
    if (!docs.data) {
      // first ever sign-in: upload what this browser already has
      let old = null;
      try { old = JSON.parse(localStorage.getItem(KEY)); } catch (e) {}
      if (old?.products?.length && !db.v) { db = { ...old, v: 0 }; save(); }
    } else if (docs.data.v > (db.v || 0)) {
      stored = docs;
      db = unpack(docs);
      if (addGloves() || JSON.parse(docs.data.json).moves) save(); // move data from the earlier single-record layout
      if (typing()) return;
    } else return;
    render();
  }, e => alert("Cannot load data: " + e.message));
  render();
});

let page = "dashboard", editing = null, from = "", to = "", pick = "", kind = "", erasing = null, code = "";
const shown = () => db.moves.filter(m => !m.hidden);

const esc = t => String(t).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const today = () => new Date().toLocaleDateString("en-CA");
const sum = (id, type, start = "", end = "") => db.moves
  .filter(m => m.pid === id && m.type === type && (!start || m.date >= start) && (!end || m.date <= end))
  .reduce((n, m) => n + m.qty, 0);
const stock = (id, end) => sum(id, "in", "", end) - sum(id, "out", "", end);
const isLow = p => stock(p.id) <= p.min;

function toast(msg) {
  $("#toast").textContent = msg;
  $("#toast").classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $("#toast").classList.remove("show"), 2500);
}

const table = (heads, rows, empty) => `<div class="scroll"><table><tr>${heads.map(h => `<th>${h}</th>`).join("")}</tr>
  ${rows.join("") || `<tr><td colspan="${heads.length}">${empty}</td></tr>`}</table></div>`;

function productRows(list, actions) {
  return list.map(p => {
    const n = stock(p.id), pct = Math.min(100, n / (p.min * 3 || n || 1) * 100);
    return `<tr class="${n <= 0 ? "low zero" : isLow(p) ? "low" : ""}"><td>${esc(p.sku)}</td><td>${esc(p.name)}</td><td>${n} ${n <= 0 ? '<span class="tag">Out of stock</span>' : isLow(p) ? '<span class="tag">Low</span>' : ""}</td>
    <td><div class="bar"><i style="width:${pct}%"></i></div></td><td>${p.min}</td>
    ${actions ? `<td><button class="alt" data-edit="${p.id}">Edit</button> <button class="alt" data-del="${p.id}">Delete</button></td>` : ""}</tr>`;
  });
}
// entries saved in the same click (same type, date, note and second) form one group
function historyTable(list, erase) {
  const groups = new Map();
  list.forEach(m => {
    const key = m.at ? [m.type, m.date, m.note, Math.floor(m.at / 1000)].join("|") : m;
    groups.set(key, [...(groups.get(key) || []), m]);
  });
  const heads = ["Date", "Product", "Type", "Quantity", "Note", ...(erase ? ["Action"] : [])];
  return table(heads, [...groups.values()].map(items => {
    const m = items[0], total = items.reduce((n, x) => n + x.qty, 0);
    const time = m.at ? ", " + new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    return `<tbody class="group" data-ids="${items.map(x => db.moves.indexOf(x))}" data-type="${m.type}"><tr class="ghead"><td colspan="${heads.length}"><button class="gbtn" data-group>Stock ${m.type} on ${m.date}${time}: ${items.length} product${items.length > 1 ? "s" : ""}, ${total} in total</button></td></tr>
      ${items.map(x => `<tr class="gitem"><td>${x.date}</td><td>${esc(x.name)}</td><td>Stock ${x.type}</td><td>${x.qty}</td><td>${esc(x.note)}</td>
      ${erase ? `<td><button class="alt" data-erase="${db.moves.indexOf(x)}">Erase</button></td>` : ""}</tr>`).join("")}</tbody>`;
  }), "No transactions to show.");
}

const stockTable = () => table(["Code", "Product", "Remaining", "Level", "Minimum"], productRows(db.products), "No products yet.");

// phones show each table row as a card, so every cell needs its column name
function labelCells(root) {
  root.querySelectorAll("table").forEach(t => {
    const heads = [...t.rows[0].cells].map(c => c.textContent);
    [...t.rows].slice(1).forEach(r => [...r.cells].forEach(c => { if (c.colSpan === 1) c.dataset.label = heads[c.cellIndex]; }));
  });
}
function popup(html) {
  let d = $("#popup");
  if (!d) { d = document.createElement("dialog"); d.id = "popup"; document.body.append(d); }
  d.innerHTML = html;
  labelCells(d);
  if (!d.open) d.showModal();
}
function askErase(target) {
  erasing = target;
  code = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, "X");
  const product = target.startsWith("p:") && db.products.find(p => p.id === target.slice(2));
  popup(`<h2>Are you sure you want to delete ${product ? esc(product.name) : target === "all" ? "all history" : "this history"}?</h2>
    <p>This cannot be undone. ${product ? "Its history is kept." : "Stock counts stay the same."}</p>
    ${target === "all" ? '<button class="alt" data-pdf>Download PDF copy first</button>' : ""}<p>Type this code to confirm:</p><p class="code">${code}</p>
    <form id="eraseForm"><input name="typed" autocomplete="off" required aria-label="Confirmation code" onpaste="return false">
    <div class="tools"><button class="danger">Delete</button><button type="button" class="alt" data-close>Cancel</button></div></form>`);
}

// every movement with the balance right after it, oldest first
function ledger() {
  const balance = {};
  return [...db.moves].sort((a, b) => a.date.localeCompare(b.date)).map(m => {
    balance[m.pid] = (balance[m.pid] || 0) + (m.type === "in" ? m.qty : -m.qty);
    return { ...m, after: balance[m.pid] };
  });
}
const lastDate = (id, type) => shown().filter(m => m.pid === id && m.type === type && (!to || m.date <= to)).map(m => m.date).sort().pop() || "None";

let month = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
function calendar() {
  const y = month.getFullYear(), m = month.getMonth();
  const days = [...Array(new Date(y, m + 1, 0).getDate())].map((_, k) => {
    const date = new Date(y, m, k + 1).toLocaleDateString("en-CA");
    const list = shown().filter(x => x.date === date);
    const total = t => list.filter(x => x.type === t).reduce((n, x) => n + x.qty, 0);
    const i = total("in"), o = total("out");
    return `<button class="day ${date === today() ? "now" : ""}" data-day="${date}">${k + 1}${i ? `<span class="in">In ${i}</span>` : ""}${o ? `<span class="out">Out ${o}</span>` : ""}</button>`;
  });
  return `<section class="box wide"><div class="calhead"><button class="alt" data-cal="-1" aria-label="Previous month">‹</button>
    <h3>${month.toLocaleString("en", { month: "long", year: "numeric" })}</h3><button class="alt" data-cal="1" aria-label="Next month">›</button></div>
    <div class="cal">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(d => `<b>${d}</b>`).join("")}${"<i></i>".repeat(month.getDay())}${days.join("")}</div>
    <p>Click a date to see what went in and out.</p></section>`;
}

// lines of the delivery receipt: [product name, unit]
const SUPPLIES = [["Dialyzer 15R", "pcs."], ["Dialyzer 18R", "pcs."], ["Heparin", "pcs."], ["NSS", "Boxes."], ["Acid", "Boxes."], ["Bicarb", "Boxes."], ["Bloodlines", "Boxes."], ["Fistula Kit", "Boxes."],
  ["Needle (Red)", "Boxes."], ["Needle (Blue)", "Boxes."], ["Micropore", "Rolls."], ["Gloves (Medium)", "Boxes."], ["Gloves (Small)", "Boxes."], ["Citric Acid", "Kilo."], ["Salt", "Bags."], ["Renalin", "Gallon."], ["Alcohol", "Gallon."]];
const norm = t => t.toLowerCase().replace(/[^a-z0-9]/g, "");
let receiptDate = "";

function receiptPopup(ids) {
  const items = ids.map(i => db.moves[i]), totals = {};
  items.forEach(m => totals[m.name] = (totals[m.name] || 0) + m.qty);
  receiptDate = items[0].date;
  const field = (name, label, value = "") => `<label>${label}<input name="${name}" value="${esc(value)}"></label>`;
  const used = [];
  const lines = SUPPLIES.map(([name], k) => {
    const match = Object.keys(totals).filter(n => norm(n) === norm(name));
    used.push(...match);
    return field("s" + k, name, match.reduce((n, x) => n + totals[x], 0) || "");
  });
  const others = Object.keys(totals).filter(n => !used.includes(n));
  popup(`<h2>Delivery receipt</h2><p>Check the details. You can add units, such as "35 CTN".</p>
    <form id="receiptForm">${field("facility", "Name of facility", items[0].facility || "")}
    <div class="rgrid">${lines.join("")}${others.map((n, k) => `<label>${esc(n)} (other)<input name="o${k}" data-name="${esc(n)}" value="${totals[n]}"></label>`).join("")}</div>
    <div class="rgrid">${field("prepared", "Prepared by")}${field("received", "Received by")}</div>
    <div class="tools"><button type="button" data-preview>Preview PDF</button><button type="button" data-savepdf>Download PDF</button><button type="button" class="alt" data-close>Close</button></div></form>
    <iframe id="preview" title="Receipt preview" hidden></iframe>`);
}

function makeReceipt() {
  if (!window.jspdf) { toast("PDF needs internet"); alert("PDF needs internet. Connect, then reload the page."); return; }
  const f = $("#receiptForm"), v = n => f.elements[n].value.trim();
  const doc = new window.jspdf.jsPDF({ format: "letter" });
  let y = 22;
  const text = (t, x) => { doc.text(t, x, y); return x + doc.getTextWidth(t); };
  const blank = (x, width, value) => { doc.line(x + 1, y + 1, x + width, y + 1); doc.text(value, x + width / 2, y, { align: "center" }); return x + width + 1; };
  doc.setFontSize(13);
  const note = "NOTE: FOR WAREHOUSE DELIVERY USE ONLY";
  doc.line(25, y + 1, text(note, 25), y + 1); y += 8;
  text("Supply Delivery Receipt", 25); y += 8;
  let x = blank(text("Name of Facility", 25), 80, v("facility"));
  const [yy, mm, dd] = receiptDate.split("-");
  blank(text("Date", x + 3), 35, `${+mm}/${+dd}/${yy.slice(2)}`); y += 9;
  text("Supplies:", 25); y += 8;
  const row = (label, value, unit, at = 30) => { text(unit, blank(text(label, at), 75, value || "-") + 1); y += 7.5; };
  SUPPLIES.forEach(([name, unit], k) => {
    if (k === 0) text("Dialyzer:", 30);
    if (k < 2) row(name.split(" ")[1], v("s" + k), unit, 55);
    else if (name === "Gloves (Medium)") {
      // one line for both sizes, written as on the paper form: S-10 / M-45
      const small = v("s" + (k + 1)), medium = v("s" + k);
      row("Gloves:", [small && "S-" + small, medium && "M-" + medium].filter(Boolean).join(" / "), unit);
    }
    else if (name === "Gloves (Small)") return;
    else row(name + ":", v("s" + k), unit);
  });
  f.querySelectorAll("[data-name]").forEach(i => row(i.dataset.name + ":", i.value.trim(), ""));
  y += 12;
  blank(text("Prepared by:", 20), 55, v("prepared"));
  blank(text("Received by:", 112), 55, v("received"));
  return doc;
}

const views = {
  dashboard() {
    const total = t => db.products.reduce((n, p) => n + sum(p.id, t), 0);
    const i = total("in"), o = total("out"), left = i - o;
    const card = (icon, value, label, warn = "") => `<div class="stat ${warn}"><span>${icon}</span><p><b>${value}</b>${label}</p></div>`;
    const pct = i ? Math.round(o / i * 100) : 0;
    // current week, Sunday to Saturday
    const first = new Date(); first.setDate(first.getDate() - first.getDay());
    const last = new Date(first); last.setDate(first.getDate() + 6);
    const week = t => db.products.reduce((n, p) => n + sum(p.id, t, first.toLocaleDateString("en-CA"), last.toLocaleDateString("en-CA")), 0);
    const short = d => d.toLocaleDateString("en", { month: "short", day: "numeric" });
    const top = db.products.map(p => [p.name, stock(p.id)]).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const max = Math.max(1, ...top.map(t => t[1]));
    return `<section class="box"><h3>Overview</h3><div class="stats">
      ${card("▣", db.products.length, "Total products")}${card("↓", week("in"), "Stock in this week")}${card("↑", week("out"), "Stock out this week")}${card("≡", left, "Remaining")}
      ${card("!", db.products.filter(p => stock(p.id) === 0).length, "Out of stock", "warn")}</div><p>This week: ${short(first)} to ${short(last)}</p></section>
    <div class="grid">
      <section class="box"><h3>Stock used (all time)</h3><div class="pie" style="--p:${pct}%"></div><p>${pct}% taken out, ${i ? 100 - pct : 0}% remaining</p></section>
      <section class="box"><h3>Top 10 products by stock</h3>${top.map(([n, v]) => `<div class="rank"><span>${esc(n)}</span><div><i style="width:${v / max * 85}%"></i> ${v}</div></div>`).join("") || "<p>Add a product to see this.</p>"}</section>
      ${calendar()}
    </div>
    <div class="tools"><button data-pop>View all stock</button></div>
    <h2>All stock</h2>${stockTable()}
    <h2>Low-stock alerts</h2>${table(["Code", "Product", "Remaining", "Level", "Minimum"], productRows(db.products.filter(isLow)), "No low-stock items.")}
    <h2>Recent transactions</h2>${historyTable(shown().slice(-30).reverse())}`;
  },
  products() {
    const p = db.products.find(x => x.id === editing) || {};
    return `<h1>Products</h1><form id="productForm" class="panel row">
      <label>Code<input name="sku" required value="${esc(p.sku || "")}"></label>
      <label>Name<input name="name" required value="${esc(p.name || "")}"></label>
      <label>Minimum stock<input name="min" type="number" min="0" required value="${p.min ?? 5}"></label>
      ${editing ? "" : '<label>Opening quantity<input name="qty" type="number" min="0" value="0" required></label>'}
      <button>${editing ? "Save changes" : "Add product"}</button>
      ${editing ? '<button type="button" class="alt" data-cancel>Cancel</button>' : ""}</form>
      <div class="tools"><input id="search" type="search" placeholder="Search by code or name"><button class="alt" data-supplies>Add receipt supplies</button></div>
      ${table(["Code", "Product", "Remaining", "Level", "Minimum", "Actions"], productRows(db.products, true), "Add your first product above.")}`;
  },
  in: () => moveForm("in"),
  out: () => moveForm("out"),
  history: () => `<h1>Transaction history</h1><div class="tools"><input id="search" type="search" placeholder="Search history"><button class="danger" data-erase="all">Erase all history</button></div>${historyTable(shown().reverse(), true)}`,
  reports() {
    const products = db.products.filter(p => !pick || p.id === pick);
    const moves = ledger().filter(m => !m.hidden && (!pick || m.pid === pick) && (!kind || m.type === kind) && (!from || m.date >= from) && (!to || m.date <= to)).reverse();
    const option = (v, label, now) => `<option value="${v}" ${v === now ? "selected" : ""}>${label}</option>`;
    return `<h1>Inventory report</h1><div class="tools">
      <label>Product<select id="pick">${option("", "All products", pick)}${db.products.map(p => option(p.id, esc(p.name), pick)).join("")}</select></label>
      <label>Type<select id="kind">${option("", "In and out", kind)}${option("in", "Stock in", kind)}${option("out", "Stock out", kind)}</select></label>
      <label>From<input type="date" id="from" value="${from}"></label><label>To<input type="date" id="to" value="${to}"></label>
      <button data-report>Download PDF</button><button class="alt" data-backup>Download backup</button><button class="alt" data-print>Print</button></div>
      <h2>Summary by product</h2>${table(["Code", "Product", "Stock in", "Stock out", "Remaining", "Status", "Last stock in", "Last stock out"], products.map(p => {
        const n = stock(p.id, to);
        return `<tr><td>${esc(p.sku)}</td><td>${esc(p.name)}</td><td>${sum(p.id, "in", from, to)}</td><td>${sum(p.id, "out", from, to)}</td><td>${n}</td>
          <td>${n === 0 ? "Out of stock" : n <= p.min ? "Low" : "OK"}</td><td>${lastDate(p.id, "in")}</td><td>${lastDate(p.id, "out")}</td></tr>`;
      }), "No products to report.")}
      <h2>Detailed movements</h2>${table(["Date", "Time recorded", "Code", "Product", "Type", "Quantity", "Balance after", "Note"], moves.map(m =>
        `<tr><td>${m.date}</td><td>${m.at ? new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Not saved"}</td>
        <td>${esc(db.products.find(p => p.id === m.pid)?.sku || "Deleted")}</td><td>${esc(m.name)}</td><td>Stock ${m.type}</td><td>${m.qty}</td><td>${m.after}</td><td>${esc(m.note)}</td></tr>`), "No movements match these filters.")}`;
  }
};

function moveForm(type) {
  return `<h1>Stock ${type}</h1><form id="moveForm" class="panel">
    <div id="lines"><div class="line">
    <label>Product<select name="pid" required><option value="">Choose a product</option>
    ${db.products.map(p => `<option value="${p.id}" class="${stock(p.id) <= 0 ? "opt-zero" : isLow(p) ? "opt-low" : ""}">${stock(p.id) <= 0 ? "🔴" : isLow(p) ? "🟡" : "🟢"} ${esc(p.name)} (${stock(p.id)} left${stock(p.id) <= 0 ? ", out of stock" : isLow(p) ? ", low" : ""})</option>`).join("")}</select></label>
    <label>Quantity<input name="qty" type="number" min="1" step="1" required></label>
    <button type="button" class="alt" data-removeline>Remove</button></div></div>
    <div><button type="button" class="alt" data-addline>+ Add another product</button></div>
    ${type === "out" ? '<label>Name of facility<input name="facility" required></label>' : ""}
    <div class="line"><label>Date<input name="date" type="date" value="${today()}" max="${today()}" required></label>
    <label>Note (applies to all)<input name="note"></label><button>Record stock ${type}</button></div></form>
    <h2>Recent stock ${type}</h2>${historyTable(shown().filter(m => m.type === type).slice(-30).reverse())}`;
}

function render() {
  $("#view").innerHTML = views[page]();
  labelCells($("#view"));
  $("#count").textContent = db.products.filter(isLow).length;
  document.querySelectorAll("[data-page]").forEach(b => b.classList.toggle("active", b.dataset.page === page));
}
function setTheme(dark) {
  document.body.classList.toggle("dark", dark);
  try { localStorage.setItem("stockroom-dark", dark ? "1" : ""); } catch (e) {}
}
try { setTheme(!!localStorage.getItem("stockroom-dark")); } catch (e) {}

function downloadPdf(button) {
  if (!window.jspdf) return button.textContent = "PDF needs internet. Connect, then reload";
  const doc = new window.jspdf.jsPDF();
  doc.text(`Transaction history, ${today()}`, 14, 15);
  doc.autoTable({ startY: 22, head: [["Date", "Product", "Type", "Quantity", "Balance after", "Note"]],
    body: ledger().filter(m => !m.hidden).map(m => [m.date, m.name, "Stock " + m.type, m.qty, m.after, m.note]) });
  doc.save(`history-${today()}.pdf`);
  button.textContent = "PDF downloaded";
}

const addMove = (p, type, qty, date, note) => db.moves.push({ pid: p.id, name: p.name, type, qty, date, note, at: Date.now() });

document.addEventListener("submit", e => {
  e.preventDefault();
  if (e.target.id === "receiptForm") return;
  const f = Object.fromEntries(new FormData(e.target));
  if (e.target.id === "loginForm") {
    if (!ready) return $("#loginError").textContent = "Firebase is not set up yet, or there is no internet.";
    $("#loginError").textContent = "";
    firebase.auth().signInWithEmailAndPassword(f.user.includes("@") ? f.user.trim() : f.user.trim().toLowerCase() + "@stockroom.example", f.pass)
      .then(() => e.target.reset())
      .catch(() => $("#loginError").textContent = "Could not sign in. Check your email, password and internet.");
    return;
  }
  if (e.target.id === "eraseForm") {
    if (f.typed.trim().toUpperCase() !== code) { e.target.reset(); e.target.typed.placeholder = "Wrong code, try again"; return; }
    if (erasing.startsWith("p:")) {
      db.products = db.products.filter(p => p.id !== erasing.slice(2));
      if (editing === erasing.slice(2)) editing = null;
    } else db.moves.forEach((m, i) => { if (erasing === "all" || i === +erasing) m.hidden = true; });
    $("#popup").close();
    toast("Deleted");
  } else if (e.target.id === "productForm") {
    const sku = f.sku.trim(), name = f.name.trim();
    if (!sku || !name) return toast("Enter a code and a name");
    if (db.products.some(p => p.id !== editing && p.sku.toLowerCase() === sku.toLowerCase())) return toast("That code is already used");
    const data = { sku, name, min: +f.min };
    if (editing) Object.assign(db.products.find(p => p.id === editing), data);
    else {
      const p = { id: Date.now().toString(36), ...data };
      db.products.push(p);
      if (+f.qty > 0) addMove(p, "in", +f.qty, today(), "Opening stock");
    }
    toast(editing ? "Changes saved" : "Product added");
    editing = null;
  } else {
    const data = new FormData(e.target), quantities = data.getAll("qty"), totals = {};
    data.getAll("pid").forEach((id, k) => totals[id] = (totals[id] || 0) + +quantities[k]);
    const items = Object.entries(totals).map(([id, qty]) => ({ p: db.products.find(x => x.id === id), qty }));
    if (items.some(x => !x.p)) { render(); return toast("A product was removed on another device. Choose again"); }
    if (page === "out") {
      // check every product first, so either the whole list is recorded or nothing is
      const short = items.map(({ p, qty }) => {
        const dates = [f.date, ...db.moves.filter(m => m.pid === p.id && m.date > f.date).map(m => m.date)];
        const available = Math.min(...dates.map(d => stock(p.id, d)));
        return qty > available ? `${p.name} (only ${available} available)` : "";
      }).filter(Boolean);
      if (short.length) return toast(`Nothing recorded. Insufficient stock: ${short.join(", ")}`);
    }
    const now = Date.now();
    items.forEach(({ p, qty }) => { addMove(p, page, qty, f.date, f.note.trim()); db.moves.at(-1).at = now; if (page === "out") db.moves.at(-1).facility = f.facility.trim(); });
    if (page === "out") {
      const ids = items.map((_, k) => db.moves.length - items.length + k);
      save(); render(); receiptPopup(ids); return;
    }
    toast(`Stock ${page} recorded for ${items.length} product${items.length > 1 ? "s" : ""}`);
  }
  save(); render();
});

document.addEventListener("click", e => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if ("group" in d) {
    const body = b.closest("tbody"), head = body.closest("table").rows[0].outerHTML;
    const rows = [...body.rows].slice(1).map(r => r.outerHTML.replace(' hidden=""', "")).join("");
    popup(`<h2>${b.textContent}</h2><div class="scroll"><table>${head}${rows}</table></div><div class="tools">${body.dataset.type === "out" ? `<button data-receipt="${body.dataset.ids}">Receipt</button>` : ""}<button data-close>Close</button></div>`);
  }
  else if (d.receipt) receiptPopup(d.receipt.split(",").map(Number));
  else if ("preview" in d && navigator.pdfViewerEnabled === false) alert("This phone cannot preview here. Tap Download PDF, then open the file.");
  else if ("preview" in d) { const doc = makeReceipt(); if (doc) { $("#preview").src = doc.output("bloburl"); $("#preview").hidden = false; } }
  else if ("savepdf" in d) makeReceipt()?.save(`delivery-receipt-${receiptDate}.pdf`);
  else if ("supplies" in d) {
    SUPPLIES.forEach(([name], k) => {
      if (!db.products.some(p => norm(p.name) === norm(name))) {
        let n = k + 1, sku;
        do sku = "SUP-" + String(n++).padStart(2, "0"); while (db.products.some(p => p.sku === sku));
        db.products.push({ id: "s" + Date.now().toString(36) + k, sku, name, min: 5 });
      }
    });
    save(); render(); toast("Receipt supplies added");
  }
  else if ("addline" in d) {
    const line = $("#lines .line").cloneNode(true);
    line.querySelectorAll("select, input").forEach(x => x.value = "");
    $("#lines").append(line);
  }
  else if ("removeline" in d) { if (document.querySelectorAll("#lines .line").length > 1) b.closest(".line").remove(); }
  else if (d.cal) { month = new Date(month.getFullYear(), month.getMonth() + +d.cal, 1); render(); }
  else if (d.day) popup(`<h2>Stock movements on ${d.day}</h2>${historyTable(shown().filter(m => m.date === d.day))}<div class="tools"><button data-close>Close</button></div>`);
  else if (d.erase) askErase(d.erase);
  else if ("close" in d) $("#popup").close();
  else if ("pop" in d) popup(`<h2>All stock</h2><input id="popSearch" type="search" placeholder="Search by code or name">${stockTable()}<div class="tools"><button data-close>Close</button></div>`);
  else if (d.page) { page = d.page; editing = null; render(); }
  else if (d.edit) { editing = d.edit; render(); scrollTo(0, 0); }
  else if ("cancel" in d) { editing = null; render(); }
  else if (d.del) askErase("p:" + d.del);
  else if ("pdf" in d) downloadPdf(b);
  else if (b.id === "theme") setTheme(document.body.classList.toggle("dark"));
  else if (b.id === "logout") { firebase.auth().signOut(); $("#app").hidden = true; $("#login").hidden = false; page = "dashboard"; $("#view").innerHTML = ""; }
  else if ("print" in d) print();
  else if ("report" in d) reportPdf();
  else if ("backup" in d) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(db, null, 2)], { type: "application/json" }));
    a.download = `stockroom-backup-${today()}.json`;
    a.click();
  }
});

function reportPdf() {
  if (!window.jspdf) return toast("PDF needs internet. Connect, then reload");
  const doc = new window.jspdf.jsPDF({ orientation: "landscape" });
  const period = from || to ? `${from || "start"} to ${to || today()}` : "All dates";
  doc.text(`Inventory report (${period}), made ${today()}`, 14, 15);
  let y = 22;
  document.querySelectorAll("#view table").forEach((t, k) => {
    doc.text(k ? "Detailed movements" : "Summary by product", 14, y + 4);
    doc.autoTable({ html: t, startY: y + 8, headStyles: { fillColor: [36, 86, 106] } });
    y = doc.lastAutoTable.finalY + 6;
  });
  doc.save(`inventory-report-${today()}.pdf`);
}

document.addEventListener("input", e => {
  if (e.target.id === "globalSearch") {
    page = "products"; render();
    $("#search").value = e.target.value;
    $("#search").dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (!["search", "popSearch"].includes(e.target.id)) return;
  const q = e.target.value.toLowerCase();
  [...$(e.target.id === "search" ? "#view table" : "#popup table").rows].slice(1).forEach(r => r.hidden = !r.textContent.toLowerCase().includes(q));
  document.querySelectorAll("#view tbody.group").forEach(g => g.rows[0].hidden = [...g.rows].slice(1).every(r => r.hidden));
});
document.addEventListener("change", e => {
  if (e.target.id === "pick") { pick = e.target.value; render(); }
  if (e.target.id === "kind") { kind = e.target.value; render(); }
  if (e.target.id === "from") { from = e.target.value; render(); }
  if (e.target.id === "to") { to = e.target.value; render(); }
});

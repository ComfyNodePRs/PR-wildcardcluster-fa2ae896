/**
 * WildcardCluster — Dynamic wildcard table UI (DOM widget).
 *
 * The wildcards_config STRING widget from INPUT_TYPES stays at its natural
 * index in node.widgets (never stashed) so that ComfyUI's serialize_node()
 * always finds and includes its value in the prompt JSON.  It is hidden in
 * place (display:none, computeSize→[0,0]) so it never renders or takes up
 * node height.
 *
 * A real DOM widget (addDOMWidget, serialize:false) is appended last
 * (after seed) and hosts a slim HTML table at the bottom of the node:
 *
 *     [ prompt_template .......................... ]
 *     [ base_dir .......... ] [ prompt_prefix ] [ seed ]
 *     ──────────────────────────────────────────────
 *     [ file .......... ▾ ] [Mode] [ _keyword ] [Delete Wildcard]
 *     [ file .......... ▾ ] [Mode] [ _keyword ] [Delete Wildcard]
 *     [                        Add Wildcard                       ]
 *
 * Using real DOM elements means clicks / selects / typing always work — no
 * litegraph event dispatch involved.
 *
 * Node sizing: the width is never touched once set; only the height grows
 * or shrinks by one row when slots are added/removed.
 */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const NODE_TYPE = "WildcardCluster";
const CONFIG_WIDGET = "wildcards_config";
const TABLE_WIDGET = "wildcards_table";
const EMPTY_SLOT = { file: "none", keyword: "", mode: "random" };

// Row / chrome heights in px — used to keep the node height in sync.
const HEADER_H = 18;
const ROW_H = 26;
const ADD_H = 28;
const PAD_H = 4;

// Max frames to wait for widgets during node creation before giving up.
const MAX_INIT_FRAMES = 120;

// ---------------------------------------------------------------------------
// Styling (injected once)
// ---------------------------------------------------------------------------

let cssInjected = false;

function injectCss() {
	if (cssInjected) return;
	cssInjected = true;
	const style = document.createElement("style");
	style.textContent = `
.wc-table-root{
	width:100%;
	font-size:12px;
	color:var(--input-text,#ddd);
	user-select:none;
	pointer-events:auto;
}
.wc-table-root *{
	box-sizing:border-box;
	pointer-events:auto;
}
.wc-table-root .wc-head,
.wc-table-root .wc-row{
	display:flex;
	gap:4px;
	align-items:center;
	padding:2px 0;
}
.wc-table-root .wc-head{
	font-size:9px;
	letter-spacing:.6px;
	text-transform:uppercase;
	color:rgba(200,200,210,.5);
	padding-bottom:0;
}
.wc-table-root .wc-h-file{flex:1 1 auto;min-width:0;}
.wc-table-root .wc-h-mode{width:74px;flex:0 0 auto;}
.wc-table-root .wc-h-kw{width:96px;flex:0 0 auto;}
.wc-table-root .wc-h-del{flex:0 0 auto;}
.wc-table-root select,
.wc-table-root input,
.wc-table-root button{
	height:22px;
	border:1px solid var(--border-color,#3c3c3c);
	background:var(--comfy-input-bg,#262626);
	color:var(--input-text,#ddd);
	border-radius:4px;
	font-size:11px;
	padding:0 5px;
	outline:none;
}
.wc-table-root select:focus,
.wc-table-root input:focus{
	border-color:var(--fg-color,#5f8dff);
}
.wc-table-root .wc-file{flex:1 1 auto;min-width:0;}
.wc-table-root .wc-mode{width:74px;flex:0 0 auto;}
.wc-table-root .wc-kw{width:96px;flex:0 0 auto;}
.wc-table-root .wc-del{
	flex:0 0 auto;
	color:#ff9b9b;
	cursor:pointer;
	background:transparent;
	border-color:transparent;
}
.wc-table-root .wc-del:hover{background:#3a2222;border-color:#6b3030;}
.wc-table-root .wc-add{
	width:100%;
	margin-top:3px;
	cursor:pointer;
	font-size:11px;
}
.wc-table-root .wc-add:hover{background:#2b3a2b;border-color:#3c5a3c;}
`;
	document.head.appendChild(style);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function widgetByName(node, name) {
	return (node.widgets || []).find((w) => w.name === name);
}

function esc(s) {
	return String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

app.registerExtension({
	name: "WildcardCluster.TableUI",

	async beforeRegisterNodeDef(nodeType, nodeData) {
		if (nodeData.name !== NODE_TYPE) return;

		injectCss();

		// ----  Lifecycle  ---------------------------------------------------
		// No serialize patch — the config widget stays in node.widgets at its
		// natural INPUT_TYPES index, so ComfyUI's serialize_node() finds it
		// automatically.  It's just hidden in place (display:none, 0 height).

		const origOnNodeCreated = nodeType.prototype.onNodeCreated;
		nodeType.prototype.onNodeCreated = function () {
			const r = origOnNodeCreated?.apply(this, arguments);
			const node = this;
			let frames = 0;
			const init = () => {
				if (!widgetByName(node, CONFIG_WIDGET)) {
					if (++frames > MAX_INIT_FRAMES) return;
					requestAnimationFrame(init);
					return;
				}
				node._wcInit();
			};
			requestAnimationFrame(init);
			return r;
		};

		const origOnConfigure = nodeType.prototype.onConfigure;
		nodeType.prototype.onConfigure = function (info) {
			const r = origOnConfigure?.apply(this, arguments);
			// A workflow (or paste) provides widgets_values — the node size in
			// the saved workflow already includes the table, so record that.
			this._wcConfiguredFromLoad = !!(
				info &&
				Array.isArray(info.widgets_values) &&
				info.widgets_values.length > 0
			);
			this._wcInit();
			return r;
		};

		// ----  Base-dir changes  --------------------------------------------

		const origOnWidgetChanged = nodeType.prototype.onWidgetChanged;
		nodeType.prototype.onWidgetChanged = function (name, value) {
			if (origOnWidgetChanged) origOnWidgetChanged.apply(this, arguments);
			if (name === "base_dir") {
				// Debounce — onWidgetChanged fires on every keystroke.
				clearTimeout(this._wcBaseDirTimer);
				this._wcBaseDirTimer = setTimeout(
					() => this._wcFetchFiles(),
					250
				);
			}
		};

		// ----  Core init  ---------------------------------------------------

		nodeType.prototype._wcInit = function () {
			this._wcHideConfig();
			this._wcEnsureTable();
			this._wcLoadConfig();
			this._wcRenderTable();
			this._wcFetchFiles();
		};

		// ----  Hide the config widget (invisible, zero height)  -------------
		// It stays in node.widgets so serialize_node includes its value.
		// Setting display:none hides the DOM input; computeSize→[0,0] removes
		// its height contribution.

		nodeType.prototype._wcHideConfig = function () {
			const cw = widgetByName(this, CONFIG_WIDGET);
			if (!cw || cw._wcHidden) return;
			if (cw.element) cw.element.style.display = "none";
			cw.computeSize = () => [0, 0];
			cw.draw = () => {};
			cw._wcHidden = true;
		};

		// ----  Create the DOM table widget (appended last, serialize:false) -

		nodeType.prototype._wcEnsureTable = function () {
			if (this._wcDomW) return;

			const el = document.createElement("div");
			el.className = "wc-table-root";

			const self = this;
			const domW = this.addDOMWidget(TABLE_WIDGET, "div", el, {
				// The table's own value isn't stored; state lives in the
				// config widget (which is always in node.widgets).  These
				// hooks keep ComfyUI happy and provide layout dimensions.
				getValue: () => self._wcConfigJson || "",
				setValue: () => {},
				getMinHeight: () => self._wcTableH || 0,
				getMaxHeight: () => self._wcTableH || 0,
				hideOnZoom: false,
				serialize: false,
			});

			this._wcDomW = domW;
			this._wcTableH = 0;

			// Give a freshly created node a usable width once.
			if (!this._wcSized) {
				this._wcSized = true;
				if (this.size && this.size[0] < 320) this.size[0] = 320;
			}
		};

		// ----  Config (de)serialisation  ------------------------------------

		nodeType.prototype._wcLoadConfig = function () {
			const cw = widgetByName(this, CONFIG_WIDGET);
			let raw = cw ? cw.value : "";
			if (typeof raw !== "string") raw = "";

			let slots = [];
			try {
				const parsed = JSON.parse(raw || "[]");
				if (Array.isArray(parsed)) slots = parsed;
			} catch { /* ignore */ }
			if (slots.length === 0) slots = [{ ...EMPTY_SLOT }];

			this._wcSlots = slots;
			this._wcConfigJson = raw || "";

			// If we loaded from a workflow, the node height already includes
			// the table — capture that baseline so we never double-grow.
			if (this._wcConfiguredFromLoad && this._wcLastTableH == null) {
				this._wcLastTableH = this._wcTableHeightFor(slots.length);
			}

			// Persist the normalised config so saves round-trip cleanly.
			const normalised = JSON.stringify(slots);
			if (cw && this._wcConfigJson !== normalised) {
				cw.value = normalised;
				this._wcConfigJson = normalised;
			}
		};

		nodeType.prototype._wcSyncConfig = function () {
			this._wcConfigJson = JSON.stringify(this._wcSlots || []);
			const cw = widgetByName(this, CONFIG_WIDGET);
			if (cw) cw.value = this._wcConfigJson;
		};

		// ----  Table height helpers  ----------------------------------------

		nodeType.prototype._wcTableHeightFor = function (rowCount) {
			return HEADER_H + Math.max(1, rowCount || 1) * ROW_H + ADD_H + PAD_H;
		};

		// ----  Render the table  --------------------------------------------

		nodeType.prototype._wcRenderTable = function () {
			const el = this._wcDomW?.element;
			if (!el) return;

			const slots = this._wcSlots || [];
			const files = this._wcFiles || [];
			const fileOpts = ["none", ...files];

			let html =
				`<div class="wc-head">` +
				`<span class="wc-h-file">File</span>` +
				`<span class="wc-h-mode">Mode</span>` +
				`<span class="wc-h-kw">Keyword</span>` +
				`<span class="wc-h-del"></span>` +
				`</div>`;

			for (let i = 0; i < slots.length; i++) {
				const s = slots[i] || {};
				const file = s.file ?? "none";
				const kw = s.keyword ?? "";
				const mode = s.mode === "sequential" ? "sequential" : "random";

				// Keep the currently-selected file in the dropdown even if the
				// server hasn't returned it yet.
				const opts = [...fileOpts];
				if (file && file !== "none" && !opts.includes(file)) opts.push(file);

				// Hide the delete button on the initial empty row.
				const showDel = !(slots.length === 1 && file === "none" && !kw);

				html += `<div class="wc-row" data-i="${i}">`;
				html +=
					`<select class="wc-file" data-i="${i}">` +
					opts
						.map(
							(f) =>
								`<option value="${esc(f)}"${f === file ? " selected" : ""}>${esc(f)}</option>`
						)
						.join("") +
					`</select>`;
				html +=
					`<select class="wc-mode" data-i="${i}">` +
					`<option value="random"${mode === "random" ? " selected" : ""}>Random</option>` +
					`<option value="sequential"${mode === "sequential" ? " selected" : ""}>Sequential</option>` +
					`</select>`;
				html +=
					`<input class="wc-kw" data-i="${i}" value="${esc(kw)}" placeholder="_keyword" spellcheck="false">`;
				html += showDel
					? `<button class="wc-del" data-i="${i}" title="Remove this wildcard row">Delete Wildcard</button>`
					: `<span class="wc-del"></span>`;
				html += `</div>`;
			}

			html += `<button class="wc-add">Add Wildcard</button>`;
			el.innerHTML = html;

			// ----  Wire up events  ------------------------------------------

			const self = this;

			el.querySelectorAll("select.wc-file").forEach((sel) => {
				sel.addEventListener("change", () => {
					const i = Number(sel.dataset.i);
					if (self._wcSlots[i]) self._wcSlots[i].file = sel.value;
					self._wcSyncConfig();
					// Re-render to refresh the delete button visibility.
					self._wcRenderTable();
				});
			});

			el.querySelectorAll("select.wc-mode").forEach((sel) => {
				sel.addEventListener("change", () => {
					const i = Number(sel.dataset.i);
					if (self._wcSlots[i]) self._wcSlots[i].mode = sel.value;
					self._wcSyncConfig();
				});
			});

			el.querySelectorAll("input.wc-kw").forEach((inp) => {
				inp.addEventListener("input", () => {
					const i = Number(inp.dataset.i);
					if (self._wcSlots[i]) self._wcSlots[i].keyword = inp.value;
					self._wcSyncConfig();
				});
				inp.addEventListener("change", () => self._wcSyncConfig());
			});

			el.querySelectorAll("button.wc-del").forEach((btn) => {
				btn.addEventListener("click", () => {
					const i = Number(btn.dataset.i);
					self._wcSlots.splice(i, 1);
					if (self._wcSlots.length === 0)
						self._wcSlots.push({ ...EMPTY_SLOT });
					self._wcSyncConfig();
					self._wcRenderTable();
				});
			});

			const addBtn = el.querySelector("button.wc-add");
			if (addBtn) {
				addBtn.addEventListener("click", () => {
					self._wcSlots.push({ ...EMPTY_SLOT });
					self._wcSyncConfig();
					self._wcRenderTable();
				});
			}

			// ----  Sizing: keep width, adjust height by the table delta  ----

			if (!this.size) this.size = [320, 0];
			const tableH = this._wcTableHeightFor(slots.length);
			if (this._wcLastTableH == null) {
				// First render — the table isn't part of the node height yet.
				this.size[1] = (this.size[1] || 0) + tableH;
			} else if (tableH !== this._wcLastTableH) {
				this.size[1] = Math.max(40, (this.size[1] || 0) + (tableH - this._wcLastTableH));
			}
			this._wcLastTableH = tableH;
			this._wcTableH = tableH;

			this.setDirtyCanvas(true, true);
		};

		// ----  Fetch the .txt file list from the server API  ----------------

		nodeType.prototype._wcFetchFiles = async function () {
			if (this._wcFetching) return;
			this._wcFetching = true;
			try {
				const bd = widgetByName(this, "base_dir");
				const base = bd?.value ?? "";
				try {
					const res = await api.fetchApi(
						"/wildcard_cluster/files?base_dir=" + encodeURIComponent(base)
					);
					const data = await res.json();
					this._wcFiles = Array.isArray(data?.files) ? data.files : [];
				} catch (err) {
					console.warn("[WildcardCluster] could not list wildcard files:", err);
					this._wcFiles = [];
				}
				this._wcUpdateFileOptions();
			} finally {
				this._wcFetching = false;
			}
		};

		// ----  Refresh file dropdown options in place (keep selections)  ----

		nodeType.prototype._wcUpdateFileOptions = function () {
			const el = this._wcDomW?.element;
			if (!el) return;
			const files = this._wcFiles || [];
			const selects = el.querySelectorAll("select.wc-file");
			selects.forEach((sel) => {
				const i = Number(sel.dataset.i);
				const cur = sel.value;
				const opts = ["none", ...files];
				if (cur && cur !== "none" && !opts.includes(cur)) opts.push(cur);
				sel.innerHTML = opts
					.map(
						(f) =>
							`<option value="${esc(f)}"${f === cur ? " selected" : ""}>${esc(f)}</option>`
					)
					.join("");
				sel.value = opts.includes(cur) ? cur : "none";
				if (this._wcSlots[i]) this._wcSlots[i].file = sel.value;
			});
		};
	},
});

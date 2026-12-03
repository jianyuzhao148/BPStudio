"use strict";
(() => {
  // renderer/src/icons.js
  var $ = (id) => document.getElementById(id);
  var glyphs = {
    grid: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m0-9h12"/>',
    variable: '<path d="M9 4H7a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h2m6-16h2a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-2M10 10l4 4m0-4-4 4"/>',
    search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    plus: '<path d="M5 12h14M12 5v14"/>',
    minus: '<path d="M5 12h14"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    play: '<path d="m8 5 12 7-12 7z"/>',
    pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
    step: '<path d="M5 12h11m-4-4 4 4-4 4M19 6v12"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z"/><path d="M13 3v7h7M8 14h8m-8 3h5"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    save: '<path d="M12 3v12m-4-4 4 4 4-4M4 15v5h16v-5"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m4 17 5-5 3 3 3-4 5 6"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    flow: '<path d="M5 17V7m0 5h9m0 0 4-5m-4 5 4 5"/><circle cx="19" cy="6" r="1.5"/><circle cx="19" cy="18" r="1.5"/>',
    loop: '<path d="M6 9h13l-3-3m2 9H5l3 3M5 15V9m14 0v6"/>',
    math: '<path d="M4 8h8M8 4v8m6 3h6m-6 4h6"/>',
    table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 10v10"/>',
    code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
    agent: '<path d="M12 2.5 14.4 9l6.6 3-6.6 3-2.4 6.5L9.5 15 3 12l6.5-3z"/><path d="M19.5 3v4m-2-2h4"/>',
    undo: '<path d="M8 5 3 10l5 5m-5-5h11a5 5 0 0 1 0 10h-3"/>',
    redo: '<path d="m16 5 5 5-5 5m5-5H10a5 5 0 0 0 0 10h3"/>',
    fit: '<path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
    console: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    clear: '<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/>',
    link: '<path d="M10 8 8.4 6.4a3.6 3.6 0 0 0-5.1 5.1l3 3a3.6 3.6 0 0 0 5.1 0m2.6 1.5 1.6 1.6a3.6 3.6 0 0 0 5.1-5.1l-3-3a3.6 3.6 0 0 0-5.1 0M9 15l6-6"/>',
    cursor: '<path d="m5 3 14 10-7 1-3 7z"/>',
    layout: '<rect x="3" y="4" width="6" height="5" rx="1"/><rect x="15" y="4" width="6" height="5" rx="1"/><rect x="15" y="15" width="6" height="5" rx="1"/><path d="M9 6.5h6M12 6.5v11h3"/>',
    comment: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M7 9h10M7 13h6"/>',
    snap: '<path d="M4 9h16M4 15h16M9 4v16M15 4v16"/>',
    alert: '<path d="M10.3 3.9 1.8 18.2A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/>',
    puzzle: '<path d="M19 11h-1a2 2 0 1 1 0-4h1V5a1 1 0 0 0-1-1h-4v1a2 2 0 1 1-4 0V4H6a1 1 0 0 0-1 1v4h1a2 2 0 1 1 0 4H5v5a1 1 0 0 0 1 1h5v-1a2 2 0 1 1 4 0v1h3a1 1 0 0 0 1-1v-7Z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'
  };
  var phaseLabels = {
    idle: "\u5F85\u8FD0\u884C",
    running: "\u8FDB\u884C\u4E2D",
    paused: "\u7B49\u5F85\u6838\u67E5",
    completed: "\u5DF2\u5B8C\u6210",
    failed: "\u5931\u8D25",
    stopped: "\u5DF2\u505C\u6B62"
  };
  function icon(name) {
    return '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + (glyphs[name] ?? glyphs.grid) + "</svg>";
  }
  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]);
  }
  function tile(def) {
    return '<span class="tile ' + escapeHtml(def.style ?? "data") + '">' + icon(def.glyph) + "</span>";
  }
  function formatDuration(time) {
    return time < 1e3 ? Math.round(time) + " ms" : (time / 1e3).toFixed(1) + " s";
  }

  // renderer/src/state.js
  var storageKey = "blueprint-desktop.project.v1";
  var sessionKey = "blueprint-desktop.tabs.v1";
  var initialPositions = {
    start: [0, 0],
    reference: [0, 112],
    actual: [0, 372],
    list: [243, 245],
    agent: [456, 91],
    write: [706, 279]
  };
  var compactPositions = {
    start: [0, 0],
    reference: [0, 112],
    actual: [0, 356],
    list: [204, 75],
    agent: [204, 248],
    write: [204, 555]
  };
  var legacyPositions = [
    { start: [0, 26], reference: [0, 191], actual: [0, 365], list: [243, 252], agent: [456, 91], write: [706, 279] },
    { start: [0, 26], reference: [0, 191], actual: [0, 338], list: [243, 252], agent: [456, 91], write: [706, 279] },
    { start: [0, 0], reference: [0, 110], actual: [0, 245], list: [181, 75], agent: [181, 220], write: [0, 380] },
    { start: [0, 0], reference: [0, 103], actual: [0, 228], list: [181, 64], agent: [181, 192], write: [0, 338] }
  ];
  function createStore(bridge, catalogData, portsSdk) {
    const { wireTypes, registry, categories, variableTypes } = catalogData;
    const wireClass = (type) => {
      if (wireTypes[type]?.[0]) return "wire-type-" + wireTypes[type][0];
      const inner = portsSdk.elementType(type);
      if (inner && wireTypes[inner]?.[0]) return "wire-type-" + wireTypes[inner][0];
      return "wire-type-any";
    };
    const tag = (type) => '<span class="tag ' + wireClass(type) + '">' + escapeHtml(type) + "</span>";
    const pin = (id, label, type, multiple) => ({ id, label, type, ...multiple === void 0 ? {} : { multiple } });
    function graphNode(id, typeId, x, y, config, name) {
      const def = registry[typeId];
      return { id, typeId, version: def.version ?? 1, x, y, config: { ...structuredClone(def.defaults ?? {}), ...config }, name, custom: [] };
    }
    function connection(from, out, to, input) {
      return { from: { nodeId: from, pinId: out }, to: { nodeId: to, pinId: input } };
    }
    function example() {
      const layout = window.innerWidth < 580 ? compactPositions : initialPositions;
      return {
        formatVersion: 1,
        demo: true,
        name: "\u622A\u56FE\u5BF9\u6BD4",
        variables: [],
        nodes: [
          graphNode("start", "flow.start", ...layout.start),
          graphNode("reference", "file.image", ...layout.reference, { filename: "design.png" }, "\u8BBE\u8BA1\u56FE"),
          graphNode("actual", "file.image", ...layout.actual, { filename: "runtime.png" }, "\u8FD0\u884C\u622A\u56FE"),
          graphNode("list", "data.list", ...layout.list),
          graphNode("agent", "ai.agent", ...layout.agent, {
            agentId: "agent-codex",
            agentName: "Codex \u4EE3\u7801\u52A9\u624B",
            provider: "codex",
            prompt: "\u6BD4\u8F83\u8BBE\u8BA1\u56FE\u4E0E\u8FD0\u884C\u622A\u56FE\uFF0C\u5217\u51FA\u660E\u663E\u7684\u5E03\u5C40\u3001\u5B57\u53F7\u548C\u989C\u8272\u5DEE\u5F02\uFF0C\u5E76\u7ED9\u51FA\u4FEE\u6539\u5EFA\u8BAE\u3002"
          }),
          graphNode("write", "file.write", ...layout.write)
        ],
        edges: [
          connection("start", "done", "agent", "in"),
          connection("reference", "image", "list", "images"),
          connection("actual", "image", "list", "images"),
          connection("list", "items", "agent", "images"),
          connection("agent", "done", "write", "in"),
          connection("agent", "response", "write", "text")
        ]
      };
    }
    function adaptExampleLayout(graph) {
      const isCompact = window.innerWidth < 580;
      const expected = isCompact ? initialPositions : compactPositions;
      const next = isCompact ? compactPositions : initialPositions;
      if (graph.nodes.length !== 6 || ![expected, ...legacyPositions].some((layout) => graph.nodes.every((node) => layout[node.id]?.[0] === node.x && layout[node.id]?.[1] === node.y))) return;
      for (const node of graph.nodes) [node.x, node.y] = next[node.id];
    }
    function defaultSelectedNode(graph) {
      const nonEntry = graph.nodes.find((node) => registry[node.typeId]?.mode === "action" && !registry[node.typeId]?.entry);
      return nonEntry?.id ?? graph.nodes[0]?.id ?? null;
    }
    function makeTab(graph, options = {}) {
      graph.subgraphs ??= [];
      graph.variables ??= [];
      graph.comments ??= [];
      return {
        id: options.id ?? crypto.randomUUID(),
        graph,
        file: options.file,
        workspace: options.workspace,
        savedText: options.dirty ? null : JSON.stringify(graph),
        selected: defaultSelectedNode(graph),
        selectedVariable: null,
        selectedSubgraph: null,
        selectedEdge: -1,
        subgraphStack: [],
        viewsByScope: /* @__PURE__ */ new Map(),
        inspectorTab: "properties",
        view: null,
        history: [],
        redoHistory: [],
        nodeRuns: /* @__PURE__ */ new Map(),
        edgeFlows: /* @__PURE__ */ new Map(),
        activePause: null,
        logHtml: "",
        logOpen: true,
        status: ["\u7B49\u5F85\u8FD0\u884C", ""]
      };
    }
    const store = {
      bridge,
      portsSdk,
      wireTypes,
      registry,
      categories,
      variableTypes,
      sdkVersion: catalogData.sdkVersion ?? "0.2.0",
      pluginStatus: null,
      settingsSnapshot: { agents: [], skills: [], mcpServers: [], providers: {}, comfy: {}, plugins: { allowExternal: false, trustedIds: [], disabledIds: [] } },
      dynamicModels: /* @__PURE__ */ new Map(),
      tabs: [],
      activeTab: null,
      doc: null,
      graph: null,
      subgraphStack: [],
      activeSubgraph: null,
      selected: null,
      selectedNodes: /* @__PURE__ */ new Set(),
      selectedVariable: null,
      selectedSubgraph: null,
      selectedEdge: -1,
      snapGrid: true,
      clipboard: null,
      inspectorTab: "properties",
      libraryTab: "nodes",
      pendingPort: null,
      pointerWorld: null,
      drag: null,
      wireMenu: null,
      dropTarget: null,
      runsByTab: /* @__PURE__ */ new Map(),
      runsById: /* @__PURE__ */ new Map(),
      runHistory: [],
      activePause: null,
      nodeRuns: /* @__PURE__ */ new Map(),
      edgeFlows: /* @__PURE__ */ new Map(),
      view: { x: 0, y: 0, scale: 1 },
      history: [],
      redoHistory: [],
      draftStored: true,
      wireClass,
      tag,
      pin,
      graphNode,
      connection,
      example,
      adaptExampleLayout,
      defaultSelectedNode,
      makeTab,
      onSaveStateChange: () => {
      }
    };
    let toastTimer;
    let draftTimer;
    let draftWriting = Promise.resolve();
    store.toast = (message) => {
      $("toast").textContent = message;
      $("toast").hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        $("toast").hidden = true;
      }, 2600);
    };
    store.consoleTab = "log";
    store.consoleOpen = true;
    store.showConsole = (open, tabName) => {
      if (tabName) store.consoleTab = tabName;
      store.consoleOpen = open;
      const section = $("log").closest(".console");
      section?.classList.toggle("collapsed", !open);
      $("log").hidden = !open || store.consoleTab !== "log";
      $("diagnostics").hidden = !open || store.consoleTab !== "diag";
      $("run-history").hidden = !open || store.consoleTab !== "history";
      $("toggle-console").setAttribute("aria-expanded", String(open));
      for (const btn of document.querySelectorAll("[data-console-tab]")) {
        btn.setAttribute("aria-selected", String(btn.dataset.consoleTab === store.consoleTab));
      }
    };
    store.log = (message, level = "info", tab = store.activeTab) => {
      const labels = { info: "\u4FE1\u606F", good: "\u5B8C\u6210", warn: "\u8B66\u544A", error: "\u9519\u8BEF" };
      const timestamp = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(/* @__PURE__ */ new Date());
      const row = '<div class="log-row ' + (Object.hasOwn(labels, level) ? level : "info") + '"><span class="log-time">' + timestamp + '</span><span class="log-level">' + (labels[level] ?? labels.info) + "</span><span>" + escapeHtml(message) + "</span></div>";
      if (tab !== store.activeTab) {
        tab.logHtml += row;
        return;
      }
      $("log").insertAdjacentHTML("beforeend", row);
      $("log").scrollTop = $("log").scrollHeight;
    };
    store.paintStatus = (label, mode) => {
      $("run-status").className = mode;
      $("run-status").innerHTML = "<i></i> " + escapeHtml(label);
    };
    store.status = (label, mode = "", tab = store.activeTab) => {
      tab.status = [label, mode];
      if (tab === store.activeTab) store.paintStatus(label, mode);
    };
    store.safe = (action) => async (...args) => {
      try {
        await action(...args);
      } catch (error) {
        store.toast(error.message);
        store.log(error.message, "error");
      }
    };
    store.dirty = (tab) => JSON.stringify(tab.graph) !== tab.savedText;
    store.tabName = (tab) => tab.file ? tab.file.split(/[\\/]/).pop().replace(/(?:\.blueprint)?\.json$/i, "") : tab.graph.name ?? "\u672A\u547D\u540D\u84DD\u56FE";
    store.snapshotDoc = () => JSON.stringify(store.doc);
    store.scopeKey = () => store.activeSubgraph?.id ?? "";
    store.nodeRunKey = (nodeId, scopeId = store.scopeKey()) => scopeId ? scopeId + "\0" + nodeId : nodeId;
    store.edgeFlowKey = (from, to, scopeId = store.scopeKey()) => (scopeId ? scopeId + "\0" : "") + from.nodeId + ":" + from.pinId + "->" + to.nodeId + ":" + to.pinId;
    store.nodeRun = (nodeId, scopeId = store.scopeKey(), tab = store.activeTab) => tab?.nodeRuns?.get(store.nodeRunKey(nodeId, scopeId)) ?? null;
    store.edgeFlow = (from, to, scopeId = store.scopeKey(), tab = store.activeTab) => tab?.edgeFlows?.get(store.edgeFlowKey(from, to, scopeId)) ?? null;
    store.getSubgraph = (id) => (store.doc?.subgraphs ?? []).find((sg) => sg.id === id) ?? null;
    store.syncScope = () => {
      if (!store.doc) return;
      store.doc.subgraphs ??= [];
      store.doc.variables ??= [];
      store.doc.comments ??= [];
      const validStack = [];
      let active = null;
      for (const id of store.subgraphStack ?? []) {
        const sg = store.getSubgraph(id);
        if (!sg) break;
        validStack.push(id);
        active = sg;
      }
      store.subgraphStack = validStack;
      store.activeSubgraph = active;
      store.graph = active ?? store.doc;
      store.graph.variables ??= [];
      store.graph.comments ??= [];
      if (store.activeTab) {
        store.activeTab.graph = store.doc;
        store.activeTab.subgraphStack = [...validStack];
      }
      if (store.selectedSubgraph && !store.getSubgraph(store.selectedSubgraph)) {
        store.selectedSubgraph = null;
      }
    };
    store.enterSubgraph = (sgId) => {
      const sg = store.getSubgraph(sgId);
      if (!sg) return false;
      if (store.activeTab) {
        store.activeTab.viewsByScope ??= /* @__PURE__ */ new Map();
        store.activeTab.viewsByScope.set(store.scopeKey(), { ...store.view });
      }
      const existingIdx = store.subgraphStack.indexOf(sgId);
      if (existingIdx >= 0) store.subgraphStack = store.subgraphStack.slice(0, existingIdx + 1);
      else store.subgraphStack = [...store.subgraphStack, sgId];
      store.syncScope();
      store.setSelection([defaultSelectedNode(store.graph)]);
      store.selectedVariable = null;
      store.selectedSubgraph = null;
      store.selectedEdge = -1;
      const savedView = store.activeTab?.viewsByScope?.get(store.scopeKey());
      if (savedView) {
        store.view = { ...savedView };
        return { restored: true };
      }
      store.view = { x: 0, y: 0, scale: 1 };
      return { restored: false };
    };
    store.exitToDepth = (depth) => {
      const targetDepth = Math.max(0, Math.min(depth, store.subgraphStack.length));
      if (targetDepth === store.subgraphStack.length) return { restored: true, unchanged: true };
      if (store.activeTab) {
        store.activeTab.viewsByScope ??= /* @__PURE__ */ new Map();
        store.activeTab.viewsByScope.set(store.scopeKey(), { ...store.view });
      }
      store.subgraphStack = store.subgraphStack.slice(0, targetDepth);
      store.syncScope();
      store.setSelection([defaultSelectedNode(store.graph)]);
      store.selectedVariable = null;
      store.selectedSubgraph = null;
      store.selectedEdge = -1;
      const savedView = store.activeTab?.viewsByScope?.get(store.scopeKey());
      if (savedView) {
        store.view = { ...savedView };
        return { restored: true };
      }
      store.view = { x: 0, y: 0, scale: 1 };
      return { restored: false };
    };
    store.getNode = (id) => store.graph.nodes.find((node) => node.id === id);
    store.setSelection = (ids) => {
      const list = [...new Set((ids ?? []).filter((id) => store.getNode(id)))];
      store.selectedNodes = new Set(list);
      store.selected = list[0] ?? null;
    };
    store.getVariable = (id) => (store.graph.variables ?? []).find((variable) => variable.id === id);
    store.samePin = (a, b) => a?.nodeId === b?.nodeId && a?.pinId === b?.pinId;
    store.sameEdge = (a, b) => store.samePin(a.from, b.from) && store.samePin(a.to, b.to);
    store.acceptsMultiple = (port, side) => portsSdk.acceptsMultiple(port, side);
    const EXEC_PIN_HINTS = /* @__PURE__ */ new Set(["in", "done", "failed", "loop", "each", "approved", "rejected", "then", "else"]);
    function findDeclaredPlugin(typeId) {
      const list = store.doc?.plugins ?? store.graph?.plugins;
      if (!Array.isArray(list) || typeof typeId !== "string") return null;
      return list.find(
        (entry) => Array.isArray(entry?.nodeTypes) && entry.nodeTypes.includes(typeId) || typeof entry?.namespace === "string" && entry.namespace && typeId.startsWith(entry.namespace + ".")
      ) ?? null;
    }
    store.specOf = (node) => {
      const existing = registry[node?.typeId];
      if (existing) return existing;
      const inMap = /* @__PURE__ */ new Map();
      const outMap = /* @__PURE__ */ new Map();
      for (const edge of store.graph?.edges ?? []) {
        if (edge?.to?.nodeId === node.id && !inMap.has(edge.to.pinId)) {
          const peer = store.getNode(edge.from?.nodeId);
          const peerOut = peer && registry[peer.typeId]?.outputs?.find((p) => p.id === edge.from.pinId);
          const isExec = peerOut?.type === "Exec" || !peerOut && EXEC_PIN_HINTS.has(edge.to.pinId);
          inMap.set(edge.to.pinId, { id: edge.to.pinId, label: edge.to.pinId, type: isExec ? "Exec" : "Any", multiple: true });
        }
        if (edge?.from?.nodeId === node.id && !outMap.has(edge.from.pinId)) {
          const peer = store.getNode(edge.to?.nodeId);
          const peerIn = peer && registry[peer.typeId]?.inputs?.find((p) => p.id === edge.to.pinId);
          const isExec = peerIn?.type === "Exec" || !peerIn && EXEC_PIN_HINTS.has(edge.from.pinId);
          outMap.set(edge.from.pinId, { id: edge.from.pinId, label: edge.from.pinId, type: isExec ? "Exec" : "Any", multiple: true });
        }
      }
      return {
        id: node?.typeId ?? "unknown",
        label: node?.name || "\u7F3A\u5931\u8282\u70B9 \xB7 " + (node?.typeId ?? "unknown"),
        mode: "action",
        style: "missing",
        glyph: "alert",
        width: 248,
        version: node?.version ?? 1,
        inputs: [...inMap.values()],
        outputs: [...outMap.values()],
        fields: [],
        defaults: {},
        steps: [],
        dynamicInputs: false,
        missing: true,
        missingPlugin: findDeclaredPlugin(node?.typeId)
      };
    };
    store.applyCatalog = (next) => {
      if (!next) return;
      const replaceObject = (target, source) => {
        for (const key of Object.keys(target)) delete target[key];
        Object.assign(target, source ?? {});
      };
      replaceObject(wireTypes, next.wireTypes);
      replaceObject(registry, next.registry);
      replaceObject(variableTypes, next.variableTypes);
      categories.length = 0;
      categories.push(...next.categories ?? []);
      if (next.sdkVersion) store.sdkVersion = next.sdkVersion;
    };
    store.getBindings = (edgesOverride) => portsSdk.inferTypeBindings(
      { ...store.graph, subgraphs: store.doc?.subgraphs ?? [] },
      registry,
      edgesOverride,
      store.activeSubgraph
    );
    store.pins = (node, side, bindings = store.getBindings()) => {
      const spec = store.specOf(node);
      const variable = store.getVariable(node.config.variableId);
      const subgraph = spec.subgraphRole === "call" ? store.getSubgraph(node.config.subgraphId) : spec.subgraphRole ? store.activeSubgraph : null;
      return portsSdk.resolvePorts(node, spec, variable, bindings.get(node.id) ?? null, subgraph)[side];
    };
    store.getPort = (ref, side = ref.side, bindings = store.getBindings()) => {
      const node = store.getNode(ref.nodeId);
      return node && store.pins(node, side, bindings).find((port) => port.id === ref.pinId);
    };
    store.defaultPinLabel = (node, side, pinId, bindings = store.getBindings()) => {
      const spec = store.specOf(node);
      const variable = store.getVariable(node.config.variableId);
      const subgraph = spec.subgraphRole === "call" ? store.getSubgraph(node.config.subgraphId) : spec.subgraphRole ? store.activeSubgraph : null;
      const baseNode = node.pinLabels ? { ...node, pinLabels: void 0 } : node;
      return portsSdk.resolvePorts(baseNode, spec, variable, bindings.get(node.id) ?? null, subgraph)[side].find((port) => port.id === pinId)?.label ?? "";
    };
    store.isPinRenamed = (node, side, pinId) => Boolean(node?.pinLabels?.[side]?.[pinId]);
    store.renameSubgraphPin = (sg, side, pinId, rawLabel) => {
      if (!sg) return false;
      const listKey = side === "in" ? "inputs" : "outputs";
      const pin2 = (sg[listKey] ?? []).find((p) => p.id === pinId);
      const next = String(rawLabel ?? "").trim();
      if (!pin2 || !next || next === pin2.label) return false;
      pin2.label = next;
      return true;
    };
    store.renamePin = (node, side, pinId, rawLabel) => {
      if (!node || side !== "in" && side !== "out") return false;
      const next = String(rawLabel ?? "").trim();
      if (side === "in") {
        const customPort = (node.custom ?? []).find((port) => port.id === pinId);
        if (customPort) {
          if (!next || next === customPort.label) return false;
          customPort.label = next;
          return true;
        }
      }
      const spec = store.specOf(node);
      if (spec.subgraphRole) {
        const sg = spec.subgraphRole === "call" ? store.getSubgraph(node.config?.subgraphId) : store.activeSubgraph;
        if (sg) {
          const sgSide = spec.subgraphRole === "call" ? side : spec.subgraphRole === "input" && side === "out" ? "in" : spec.subgraphRole === "output" && side === "in" ? "out" : null;
          if (sgSide) {
            const listKey = sgSide === "in" ? "inputs" : "outputs";
            if ((sg[listKey] ?? []).some((p) => p.id === pinId)) {
              return store.renameSubgraphPin(sg, sgSide, pinId, next);
            }
          }
        }
      }
      const defaultLabel = store.defaultPinLabel(node, side, pinId);
      const prev = node.pinLabels?.[side]?.[pinId] ?? "";
      if (!next || next === defaultLabel) {
        if (!prev) return false;
        delete node.pinLabels[side][pinId];
        if (!Object.keys(node.pinLabels[side]).length) delete node.pinLabels[side];
        if (!Object.keys(node.pinLabels).length) delete node.pinLabels;
        return true;
      }
      if (prev === next) return false;
      node.pinLabels ??= {};
      node.pinLabels[side] ??= {};
      node.pinLabels[side][pinId] = next;
      return true;
    };
    store.edgesAt = (ref) => {
      const end = ref.side === "in" ? "to" : "from";
      return store.graph.edges.filter((edge) => store.samePin(edge[end], ref));
    };
    store.nodeName = (node) => {
      const spec = store.specOf(node);
      const variable = spec.variableAccess && store.getVariable(node.config.variableId);
      if (variable) return spec.label + " \xB7 " + variable.name;
      if (spec.subgraphRole === "call") {
        const sg = store.getSubgraph(node.config.subgraphId);
        return sg?.name || node.name || spec.label;
      }
      return node.name ?? spec.label;
    };
    store.buildDraftPayload = () => ({
      activeId: store.activeTab.id,
      tabs: store.tabs.map(({ id, graph, savedText }) => ({ id, graph, dirty: JSON.stringify(graph) !== savedText }))
    });
    store.flushDraftSave = () => {
      clearTimeout(draftTimer);
      const payload = store.buildDraftPayload();
      draftWriting = draftWriting.then(async () => {
        try {
          const ok = await bridge.saveDrafts(payload);
          store.draftStored = ok !== false;
        } catch {
          try {
            localStorage.setItem(sessionKey, JSON.stringify(payload));
            store.draftStored = true;
          } catch {
            store.draftStored = false;
          }
        }
        store.onSaveStateChange();
      });
      return draftWriting;
    };
    store.saveGraph = (immediate = false) => {
      store.activeTab.graph = store.doc;
      store.activeTab.subgraphStack = [...store.subgraphStack];
      bridge.setDirtyState?.(store.tabs.some(store.dirty));
      store.onSaveStateChange();
      if (immediate) {
        store.flushDraftSave();
        return;
      }
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        store.flushDraftSave();
      }, 200);
    };
    store.syncHistory = () => {
      $("undo").disabled = !store.history.length;
      $("redo").disabled = !store.redoHistory.length;
    };
    store.checkpoint = (before = store.snapshotDoc(), tab = store.activeTab) => {
      tab.history.push(before);
      if (tab.history.length > 50) tab.history.shift();
      tab.redoHistory.length = 0;
      if (tab === store.activeTab) store.syncHistory();
    };
    store.readSession = async () => {
      const known = new Map(await bridge.locations());
      const hydrate = async (session) => {
        const tabs = [];
        for (const entry of session?.tabs ?? []) {
          if (!/^[a-f0-9-]{36}$/.test(entry.id) || tabs.some((tab) => tab.id === entry.id)) continue;
          try {
            const graph = await bridge.validate(entry.graph);
            tabs.push(makeTab(graph, { id: entry.id, dirty: entry.dirty, ...known.get(entry.id) }));
          } catch {
          }
        }
        return tabs.length ? { tabs, activeId: session.activeId } : null;
      };
      try {
        const stored = await bridge.loadDrafts?.();
        const restored = await hydrate(stored);
        if (restored) return restored;
      } catch {
      }
      try {
        const legacySession = JSON.parse(localStorage.getItem(sessionKey));
        const restored = await hydrate(legacySession);
        if (restored) {
          try {
            localStorage.removeItem(sessionKey);
          } catch {
          }
          return restored;
        }
      } catch {
      }
      try {
        const json = JSON.parse(localStorage.getItem(storageKey));
        if (json) {
          const doc = await bridge.validate(json);
          adaptExampleLayout(doc);
          try {
            localStorage.removeItem(storageKey);
          } catch {
          }
          return { tabs: [makeTab(doc, { dirty: true })] };
        }
      } catch {
      }
      return { tabs: [makeTab(example())] };
    };
    store.getNodeActivation = (nodeId, tab = store.activeTab, scopeId = store.scopeKey()) => {
      const record = store.nodeRun(nodeId, scopeId, tab);
      if (!record) return null;
      if (record.selectedActivation) {
        const found = record.history.find((item) => item.activationId === record.selectedActivation);
        if (found) return found;
      }
      return record.latest;
    };
    store.getProviderModels = (providerId, authModeOverride) => {
      const p = store.settingsSnapshot?.providers?.[providerId];
      const isDualAuth = providerId === "codex" || providerId === "gemini";
      const mode = isDualAuth ? authModeOverride ?? p?.authMode ?? "api-key" : "api-key";
      const key = providerId + ":" + mode;
      const cached = store.dynamicModels.get(key);
      if (Array.isArray(cached) && cached.length) return cached;
      const isCliMode = providerId === "codex" && mode === "codex-cli" || providerId === "gemini" && mode === "antigravity-cli";
      const base = isCliMode ? p?.cliModels : p?.models;
      return Array.isArray(base) ? base : [];
    };
    store.refreshProviderModels = async (providerId, authModeOverride) => {
      const p = store.settingsSnapshot?.providers?.[providerId];
      const isDualAuth = providerId === "codex" || providerId === "gemini";
      const mode = isDualAuth ? authModeOverride ?? p?.authMode ?? "api-key" : "api-key";
      const res = await bridge.listModels?.(providerId, mode);
      if (res?.models?.length) store.dynamicModels.set(providerId + ":" + mode, res.models);
      return res ?? { ok: false, models: store.getProviderModels(providerId, mode), message: "\u65E0\u6CD5\u5237\u65B0\u6A21\u578B\u5217\u8868" };
    };
    return store;
  }

  // renderer/src/node-fields.js
  function nodeFields(store, node, bindings = store.getBindings()) {
    const { fields = [], defaults = {} } = store.specOf(node);
    const config = { ...defaults, ...node.config };
    const implicit = store.pins(node, "in", bindings).filter((port) => port.type !== "Exec" && !fields.some((field) => field.id === port.id)).map((port) => {
      if (!port.multiple && ["Text", "Number"].includes(port.type)) return { ...port, editor: "text" };
      if (!port.multiple && port.type === "Boolean") {
        return { ...port, editor: "select", options: [[true, "\u771F"], [false, "\u5047"]] };
      }
      return { ...port, editor: "linked" };
    });
    return [...fields, ...implicit].filter(({ when, agentProvider }) => {
      if (when && config[when[0]] !== when[1]) return false;
      if (!agentProvider) return true;
      const provider = config.agentId === "inline" ? config.provider || "codex" : store.settingsSnapshot?.agents?.find((agent) => agent.id === config.agentId)?.provider;
      return Array.isArray(agentProvider) ? agentProvider.includes(provider) : provider === agentProvider;
    });
  }
  function readControl(input) {
    if (input.dataset.fieldType === "Boolean") return input.value === "true";
    if (input.dataset.fieldType === "Number") {
      const number = Number(input.value);
      return Number.isFinite(number) && input.value.trim() ? number : input.value;
    }
    return input.value;
  }

  // renderer/src/spine-viewer.js
  var runtimePromise;
  var decoder = new TextDecoder();
  function loadRuntime() {
    if (!runtimePromise) {
      runtimePromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "spine-4.1.js";
        script.onload = () => resolve(window.spine);
        script.onerror = () => {
          script.remove();
          reject(new Error("\u65E0\u6CD5\u52A0\u8F7D Spine 4.1 WebGL \u8FD0\u884C\u5E93"));
        };
        document.head.append(script);
      }).catch((error) => {
        runtimePromise = void 0;
        throw error;
      });
    }
    return runtimePromise;
  }
  function fileName(path) {
    return path.split(/[\\/]/).pop();
  }
  function atlasPagePath(atlas, page) {
    const name = page.trim().replace(/\\/g, "/");
    if (!name || /[:\x00]/.test(name) || name.startsWith("/") || name.split("/").includes("..")) {
      throw new Error("\u56FE\u96C6\u5305\u542B\u65E0\u6548\u7684\u8D34\u56FE\u8DEF\u5F84\uFF1A" + page);
    }
    return atlas.replace(/\\/g, "/").replace(/[^/]+$/, "") + name;
  }
  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }
  function readSkeleton(bytes, path, version) {
    const isJSON = /\.json$/i.test(path);
    const input = isJSON ? JSON.parse(decoder.decode(bytes)) : bytes;
    const declared = isJSON ? input?.skeleton?.spine : decoder.decode(bytes.subarray(9, 8 + (bytes[8] ?? 0)));
    if (typeof declared !== "string" || !declared.startsWith(version + ".")) {
      const found = /^\d+\.\d+(?:\.\d+)?$/.test(declared ?? "") ? "\uFF0C\u6587\u4EF6\u7248\u672C\u4E3A " + declared : "";
      throw new Error("\u8BF7\u9009\u62E9 Spine " + version + " \u5BFC\u51FA\u7684\u9AA8\u9ABC\u6587\u4EF6" + found);
    }
    return { input, isJSON };
  }
  async function setupPlayer(canvas, config, version, readFile, signal) {
    const [spine, bytes, atlasBytes] = await Promise.all([
      loadRuntime(),
      readFile(config.skeleton),
      readFile(config.atlas)
    ]);
    signal.throwIfAborted();
    const { input, isJSON } = readSkeleton(bytes, config.skeleton, version);
    const atlas = new spine.TextureAtlas(decoder.decode(atlasBytes));
    if (!atlas.pages.length) throw new Error("\u56FE\u96C6\u6CA1\u6709\u53EF\u8BFB\u53D6\u7684\u8D34\u56FE\u9875");
    const textures = config.textures ?? {};
    const images = await Promise.all(atlas.pages.map(async (page) => {
      const sibling = atlasPagePath(config.atlas, page.name);
      const path = Object.hasOwn(textures, fileName(page.name)) ? textures[fileName(page.name)] : sibling;
      const bytes2 = await readFile(path);
      signal.throwIfAborted();
      const url = URL.createObjectURL(new Blob([bytes2]));
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image;
      } finally {
        URL.revokeObjectURL(url);
      }
    }));
    signal.throwIfAborted();
    const gl = canvas.getContext("webgl", { alpha: false, antialias: true });
    if (!gl) throw new Error("\u5F53\u524D\u73AF\u5883\u65E0\u6CD5\u521B\u5EFA WebGL \u9884\u89C8");
    let scene;
    const dispose = () => {
      scene?.dispose();
      atlas.dispose();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
    try {
      let pose = function(animation, time) {
        skeleton.setToSetupPose();
        animation?.apply(skeleton, 0, time, false, null, 1, spine.MixBlend.setup, spine.MixDirection.mixIn);
        skeleton.updateWorldTransform();
      }, fit = function(animation) {
        let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
        const duration = animation?.duration ?? 0;
        for (let sample = 0; sample <= 16; sample++) {
          pose(animation, duration * sample / 16);
          skeleton.getBounds(offset, size);
          if (!(size.x > 0 && size.y > 0)) continue;
          left = Math.min(left, offset.x);
          bottom = Math.min(bottom, offset.y);
          right = Math.max(right, offset.x + size.x);
          top = Math.max(top, offset.y + size.y);
        }
        if (!Number.isFinite(left + bottom + right + top)) throw new Error("\u5F53\u524D\u52A8\u4F5C\u548C\u76AE\u80A4\u6CA1\u6709\u53EF\u89C1\u7684\u8D34\u56FE");
        scene.camera.position.set((left + right) / 2, (bottom + top) / 2, 0);
        scene.camera.viewportWidth = canvas.width;
        scene.camera.viewportHeight = canvas.height;
        scene.camera.zoom = Math.max((right - left) / canvas.width, (top - bottom) / canvas.height) * 1.17;
      }, draw = function(animation, time) {
        pose(animation, time);
        gl.clearColor(0.067, 0.071, 0.094, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        scene.begin();
        scene.drawSkeleton(skeleton, premultiplied);
        scene.end();
      };
      atlas.pages.forEach((page, index) => page.setTexture(new spine.GLTexture(gl, images[index])));
      const loader = new spine.AtlasAttachmentLoader(atlas);
      const reader = isJSON ? new spine.SkeletonJson(loader) : new spine.SkeletonBinary(loader);
      const data = reader.readSkeletonData(input);
      const skeleton = new spine.Skeleton(data);
      scene = new spine.SceneRenderer(canvas, gl);
      const offset = new spine.Vector2();
      const size = new spine.Vector2();
      const premultiplied = atlas.pages[0].pma === true;
      return { data, skeleton, fit, draw, dispose };
    } catch (error) {
      dispose();
      throw error;
    }
  }
  function createSpineViewer(config, spec, readFile, onPick) {
    const root = makeElement("div", "spine-viewer");
    const stage = makeElement("div", "spine-stage");
    const message = !config.skeleton ? "\u8BF7\u9009\u62E9 .skel \u6216 Spine JSON \u9AA8\u9ABC\u6587\u4EF6" : !config.atlas ? "\u8BF7\u6DFB\u52A0 .atlas \u56FE\u96C6\u53CA\u5BF9\u5E94\u8D34\u56FE" : "\u6B63\u5728\u8BFB\u53D6 Spine \u8D44\u6E90\u2026";
    const status = makeElement("div", "spine-status", message);
    const canvas = makeElement("canvas");
    canvas.width = 340;
    canvas.height = 250;
    canvas.hidden = true;
    canvas.setAttribute("aria-label", "Spine \u52A8\u753B\u9884\u89C8");
    stage.append(canvas, status);
    const controls = makeElement("div", "spine-controls");
    controls.hidden = true;
    const animationSelect = makeElement("select");
    const skinSelect = makeElement("select");
    animationSelect.setAttribute("aria-label", "\u52A8\u4F5C");
    skinSelect.setAttribute("aria-label", "\u76AE\u80A4");
    const play = makeElement("button", "button secondary small", "\u6682\u505C");
    play.type = "button";
    const seek = makeElement("input");
    seek.type = "range";
    seek.min = "0";
    seek.step = "0.001";
    seek.setAttribute("aria-label", "\u52A8\u4F5C\u65F6\u95F4");
    controls.append(animationSelect, skinSelect, play, seek);
    const footer = makeElement("div", "spine-toolbar");
    const button = makeElement("button", "button secondary small", config.skeleton || config.atlas ? "\u6DFB\u52A0\u6216\u66F4\u6362\u8D44\u6E90" : "\u9009\u62E9 Spine \u8D44\u6E90");
    button.type = "button";
    button.onclick = onPick;
    const versionLabel = makeElement("span", "", config.skeleton ? fileName(config.skeleton) : "");
    footer.append(button, versionLabel);
    root.append(stage, controls, footer);
    const abort = new AbortController();
    let player;
    let animation;
    let playing = true;
    let frame;
    let previousTime;
    let time = 0;
    function draw() {
      seek.value = String(time);
      player.draw(animation, time);
    }
    function tick(timestamp) {
      if (abort.signal.aborted || !playing) return;
      const duration = animation?.duration ?? 0;
      if (previousTime !== void 0 && duration > 0) time = (time + Math.min(0.1, (timestamp - previousTime) / 1e3)) % duration;
      previousTime = timestamp;
      draw();
      frame = requestAnimationFrame(tick);
    }
    function setPlaying(value) {
      playing = value;
      previousTime = void 0;
      cancelAnimationFrame(frame);
      play.textContent = playing ? "\u6682\u505C" : "\u64AD\u653E";
      if (playing && animation?.duration > 0) frame = requestAnimationFrame(tick);
    }
    function updatePose() {
      animation = player.data.findAnimation(animationSelect.value);
      if (skinSelect.value) player.skeleton.setSkinByName(skinSelect.value);
      time = 0;
      const hasTimeline = (animation?.duration ?? 0) > 0;
      seek.max = String(animation?.duration ?? 0);
      seek.disabled = play.disabled = !hasTimeline;
      player.fit(animation);
      draw();
      setPlaying(playing && hasTimeline);
    }
    function showError(error) {
      setPlaying(false);
      status.textContent = error.message || "\u65E0\u6CD5\u9884\u89C8 Spine \u8D44\u6E90";
      status.hidden = false;
      canvas.hidden = true;
    }
    function changePose() {
      try {
        updatePose();
        status.hidden = true;
        canvas.hidden = false;
      } catch (error) {
        showError(error);
      }
    }
    animationSelect.onchange = skinSelect.onchange = changePose;
    play.onclick = () => setPlaying(!playing);
    seek.oninput = () => {
      setPlaying(false);
      time = Number(seek.value);
      draw();
    };
    if (config.skeleton && config.atlas) {
      setupPlayer(canvas, config, spec.version, readFile, abort.signal).then((result) => {
        if (abort.signal.aborted) {
          result.dispose();
          return;
        }
        player = result;
        const { animations, skins, version } = result.data;
        for (const item of animations) animationSelect.add(new Option(item.name, item.name));
        animationSelect.value = (animations.find(({ name }) => /idle|stand|wait/i.test(name)) ?? animations[0])?.name ?? "";
        for (const item of skins) skinSelect.add(new Option(item.name, item.name));
        skinSelect.value = (skins.find(({ name }) => name === "normal") ?? skins.find(({ name }) => name === "default") ?? skins[0])?.name ?? "";
        skinSelect.hidden = skins.length < 2;
        animationSelect.disabled = !animations.length;
        versionLabel.textContent = version + " \xB7 " + fileName(config.skeleton);
        controls.hidden = false;
        changePose();
      }).catch((error) => {
        if (!abort.signal.aborted) showError(error);
      });
    }
    return { root, dispose() {
      abort.abort();
      cancelAnimationFrame(frame);
      player?.dispose();
    } };
  }

  // renderer/src/preview-host.js
  var renderers = /* @__PURE__ */ new Map();
  function buildSandboxDocument(innerHtml) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; script-src 'unsafe-inline';"><style>:root{color-scheme:dark}*{box-sizing:border-box}html,body{margin:0;padding:6px;background:#101218;color:#e7eaf2;font:12px/1.4 system-ui,-apple-system,sans-serif;overflow:auto}svg{max-width:100%;height:auto;display:block}</style></head><body>` + String(innerHtml ?? "") + "</body></html>";
  }
  function createSandboxIframe(html, height = 150, title = "\u63D2\u4EF6\u9884\u89C8") {
    const wrap = document.createElement("div");
    wrap.className = "node-preview-frame";
    if (title) {
      const cap = document.createElement("div");
      cap.className = "node-preview-title";
      cap.textContent = title;
      wrap.append(cap);
    }
    const iframe = document.createElement("iframe");
    iframe.className = "node-sandbox-iframe";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("title", title || "\u63D2\u4EF6\u9884\u89C8");
    iframe.style.height = Math.min(520, Math.max(60, Number(height) || 150)) + "px";
    iframe.srcdoc = buildSandboxDocument(html);
    wrap.append(iframe);
    return {
      root: wrap,
      dispose() {
        iframe.srcdoc = "";
        wrap.remove();
      }
    };
  }
  function renderTemplate(template, config) {
    return String(template ?? "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, key) => escapeHtml(config?.[key] ?? ""));
  }
  function registerPreviewRenderer(kind, handler) {
    if (typeof kind === "string" && handler) renderers.set(kind, handler);
  }
  registerPreviewRenderer("spine-4.1", {
    key(config) {
      return JSON.stringify([config.skeleton, config.atlas, config.textures]);
    },
    mount({ node, config, spec, store, tab, callbacks, invalidate }) {
      return createSpineViewer(config, spec, async (path) => {
        const bytes = await store.bridge.readPreviewFile(tab.id, path);
        if (!bytes) throw new Error("\u65E0\u6CD5\u8BFB\u53D6 " + String(path).split(/[\\/]/).pop() + "\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8D44\u6E90\u6216\u8BBE\u7F6E\u5DE5\u4F5C\u76EE\u5F55");
        return new Uint8Array(bytes);
      }, store.safe(async () => {
        const files = await store.bridge.pickFileGroup(tab.id, spec.extensions);
        const current = store.getNode(node.id);
        if (!files.length || tab !== store.activeTab || current !== node) return;
        const skeletons = files.filter(({ name }) => /\.skel$/i.test(name));
        const skeleton = skeletons.length ? skeletons : files.filter(({ name }) => /\.json$/i.test(name));
        const atlases = files.filter(({ name }) => /\.atlas$/i.test(name));
        if (skeleton.length > 1 || atlases.length > 1) throw new Error("\u540C\u4E00\u4E2A\u67E5\u770B\u5668\u53EA\u80FD\u4F7F\u7528\u4E00\u4EFD\u9AA8\u9ABC\u548C\u4E00\u4EFD .atlas");
        const textures = Object.fromEntries(files.filter(({ name }) => /\.(png|webp|jpe?g)$/i.test(name)).map(({ name, path }) => [name, path]));
        if (!skeleton.length && !atlases.length && !Object.keys(textures).length) return;
        const previousStem = String(config.skeleton).split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
        const nextStem = skeleton[0]?.name.replace(/\.[^.]+$/, "");
        const replacingSkeleton = Boolean(previousStem && nextStem && previousStem !== nextStem);
        store.checkpoint();
        Object.assign(node.config, {
          skeleton: skeleton[0]?.path ?? config.skeleton,
          atlas: atlases[0]?.path ?? (replacingSkeleton ? "" : config.atlas),
          textures: { ...replacingSkeleton ? {} : config.textures, ...textures }
        });
        store.saveGraph();
        invalidate();
        callbacks.render();
      }));
    }
  });
  registerPreviewRenderer("sandbox-html", {
    key(config, spec) {
      const html = spec.field ? String(config[spec.field] ?? "") : renderTemplate(spec.template, config);
      return JSON.stringify([html, spec.height ?? 150, spec.title ?? ""]);
    },
    mount({ config, spec }) {
      const html = spec.field ? String(config[spec.field] ?? "") : renderTemplate(spec.template, config);
      if (!html.trim()) {
        const empty = document.createElement("div");
        empty.className = "node-preview-empty";
        empty.textContent = spec.emptyText || "\u7B49\u5F85\u9884\u89C8\u5185\u5BB9";
        return { root: empty, dispose() {
          empty.remove();
        } };
      }
      return createSandboxIframe(html, spec.height ?? 150, spec.title || "");
    }
  });
  registerPreviewRenderer("kv", {
    key(config, spec) {
      return JSON.stringify((spec.fields ?? []).map((f) => [f.id ?? f, config[f.id ?? f]]));
    },
    mount({ config, spec }) {
      const wrap = document.createElement("div");
      wrap.className = "node-preview-kv";
      const items = (spec.fields ?? []).map((entry) => {
        const id = typeof entry === "string" ? entry : entry.id;
        const label = typeof entry === "string" ? entry : entry.label ?? id;
        return '<div class="node-preview-kv-row"><span>' + escapeHtml(label) + "</span><code>" + escapeHtml(config[id] ?? "") + "</code></div>";
      }).join("");
      wrap.innerHTML = items || '<div class="node-preview-empty">\u6682\u65E0\u6458\u8981</div>';
      return { root: wrap, dispose() {
        wrap.remove();
      } };
    }
  });
  function supportsPreview(previewSpec) {
    return Boolean(previewSpec?.kind && renderers.has(previewSpec.kind));
  }
  function getPreviewHandler(kind) {
    return renderers.get(kind) ?? null;
  }
  function createOutputPreviewElement(preview) {
    if (!preview || typeof preview !== "object") return null;
    if (preview.kind === "sandbox-html" && preview.html) {
      return createSandboxIframe(preview.html, preview.height ?? 150, preview.title || "").root;
    }
    if (preview.kind === "kv" && Array.isArray(preview.items)) {
      const wrap = document.createElement("div");
      wrap.className = "node-preview-kv";
      wrap.innerHTML = (preview.title ? '<div class="node-preview-title">' + escapeHtml(preview.title) + "</div>" : "") + preview.items.map(
        (item) => '<div class="node-preview-kv-row"><span>' + escapeHtml(item.label) + "</span><code>" + escapeHtml(item.value) + "</code></div>"
      ).join("");
      return wrap;
    }
    if (preview.kind === "table" && Array.isArray(preview.columns)) {
      const wrap = document.createElement("div");
      wrap.className = "node-preview-table-wrap";
      wrap.innerHTML = (preview.title ? '<div class="node-preview-title">' + escapeHtml(preview.title) + "</div>" : "") + '<table class="node-preview-table"><thead><tr>' + preview.columns.map((c) => "<th>" + escapeHtml(c) + "</th>").join("") + "</tr></thead><tbody>" + (preview.rows ?? []).map((row) => "<tr>" + row.map((cell) => "<td>" + escapeHtml(cell) + "</td>").join("") + "</tr>").join("") + "</tbody></table>";
      return wrap;
    }
    return null;
  }

  // renderer/src/node-content.js
  var inlineEditors = /* @__PURE__ */ new Set(["text", "textarea", "select", "file"]);
  function imageMarkup(path, label, isInput = false) {
    return '<div class="node-image-preview" data-image-path="' + escapeHtml(path) + '"' + (isInput ? " data-image-input" : "") + '><img hidden decoding="async" draggable="false" alt="' + escapeHtml(label) + '"><span>' + (path ? "\u6B63\u5728\u8BFB\u53D6\u56FE\u7247\u2026" : "\u9009\u62E9\u56FE\u7247\u540E\u663E\u793A\u9884\u89C8") + "</span></div>";
  }
  function createNodeContent(store, container, callbacks) {
    const expanded = /* @__PURE__ */ new WeakMap();
    const editing = /* @__PURE__ */ new WeakSet();
    const media = /* @__PURE__ */ new Map();
    const viewers = /* @__PURE__ */ new Map();
    let mediaTab;
    function clearMediaCache() {
      media.clear();
      for (const { viewer } of viewers.values()) viewer.dispose();
      viewers.clear();
    }
    function previewMarkup(node) {
      const spec = store.specOf(node).preview;
      return supportsPreview(spec) ? "<div data-resource-preview></div>" : "";
    }
    function mountPreviews(root) {
      const tab = store.activeTab;
      const mounted = /* @__PURE__ */ new Set();
      for (const slot of root.querySelectorAll("[data-resource-preview]")) {
        const node = store.getNode(slot.closest("[data-card]").dataset.card);
        if (!node) continue;
        const def = store.specOf(node);
        const spec = def.preview;
        const handler = getPreviewHandler(spec?.kind);
        if (!handler) continue;
        const config = { ...def.defaults ?? {}, ...node.config };
        const key = spec.kind + ":" + handler.key(config, spec);
        const previous = viewers.get(node.id);
        if (previous?.key === key && previous.tab === tab) {
          slot.append(previous.viewer.root);
        } else {
          previous?.viewer.dispose();
          const viewer = handler.mount({
            node,
            config,
            spec,
            store,
            tab,
            callbacks,
            invalidate() {
              viewers.get(node.id)?.viewer.dispose();
              viewers.delete(node.id);
            }
          });
          viewers.set(node.id, { key, tab, viewer });
          slot.append(viewer.root);
        }
        mounted.add(node.id);
      }
      for (const [id, entry] of viewers) {
        if (mounted.has(id)) continue;
        entry.viewer.dispose();
        viewers.delete(id);
      }
    }
    function hydrateImages(root) {
      const tab = store.activeTab;
      if (mediaTab !== tab) {
        clearMediaCache();
        mediaTab = tab;
      }
      for (const preview of root.querySelectorAll("[data-image-path]")) {
        const path = preview.dataset.imagePath;
        if (!path || preview.dataset.requested) continue;
        preview.dataset.requested = "true";
        let request = media.get(path);
        if (!request) {
          request = Promise.resolve().then(() => store.bridge.readMediaPreview(tab.id, path)).catch(() => null);
          media.set(path, request);
          if (media.size > 12) media.delete(media.keys().next().value);
          request.then((url) => {
            if (!url && media.get(path) === request) media.delete(path);
          });
        }
        const image = preview.querySelector("img");
        const status = preview.querySelector("span");
        const unavailable = () => {
          status.textContent = preview.hasAttribute("data-image-input") ? "\u56FE\u7247\u4E0D\u53EF\u9884\u89C8\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9" : "\u56FE\u7247\u4E0D\u53EF\u9884\u89C8";
        };
        image.onload = () => {
          image.hidden = false;
          status.hidden = true;
        };
        image.onerror = unavailable;
        request.then((url) => {
          if (!preview.isConnected || store.activeTab !== tab) return;
          if (url) image.src = url;
          else unavailable();
        });
      }
    }
    function fieldMarkup(node, field, value) {
      const { id, label, type, editor, options } = field;
      const control = ' data-node-config="' + escapeHtml(id) + '" data-field-type="' + escapeHtml(type) + '"';
      const controlId = "inline-" + node.id + "-" + id;
      const identity = ' id="' + escapeHtml(controlId) + '"';
      const title = '<label for="' + escapeHtml(controlId) + '">' + escapeHtml(label) + "</label>";
      if (field.canvas === "image") {
        const name = String(value ?? "").split(/[\\/]/).pop();
        return '<div class="node-field">' + imageMarkup(value ?? "", name || label, true) + '<button type="button" class="button secondary small node-image-pick"' + identity + ' data-node-file="' + escapeHtml(id) + '" aria-label="' + (value ? "\u66F4\u6362\u56FE\u7247" : "\u9009\u62E9\u56FE\u7247") + '" title="' + escapeHtml(value || label) + '">' + escapeHtml(name || "\u9009\u62E9\u56FE\u7247") + "</button></div>";
      }
      if (editor === "textarea") {
        return '<div class="node-field">' + title + '<textarea rows="2"' + control + identity + ">\n" + escapeHtml(value) + "</textarea></div>";
      }
      if (editor === "select") {
        return '<div class="node-field">' + title + "<select" + control + identity + ">" + (value == null ? '<option value="" disabled selected>\u8BF7\u9009\u62E9</option>' : "") + options.map(([option, text]) => '<option value="' + escapeHtml(option) + '"' + (String(option) === String(value) ? " selected" : "") + ">" + escapeHtml(text) + "</option>").join("") + "</select></div>";
      }
      const input = "<input" + control + identity + ' value="' + escapeHtml(value) + '">';
      if (editor !== "file") return '<div class="node-field">' + title + input + "</div>";
      return '<div class="node-field">' + title + '<div class="node-file-control">' + input + '<button type="button" class="button secondary small" id="pick-' + escapeHtml(controlId) + '" data-node-file="' + escapeHtml(id) + '" aria-label="\u9009\u62E9' + escapeHtml(label) + '">\u9009\u62E9</button></div></div>';
    }
    function markup(node, bindings) {
      const def = store.specOf(node);
      if (def.missing) {
        const plugin = def.missingPlugin;
        const metaLine = plugin ? escapeHtml(plugin.name || plugin.id) + (plugin.version ? " v" + escapeHtml(plugin.version) : "") : escapeHtml(node.typeId);
        return {
          controls: '<div class="node-missing-banner"><strong>\u7F3A\u5C11\u8282\u70B9\u6269\u5C55</strong><span>' + metaLine + "</span></div>",
          showsSummary: true
        };
      }
      const fields = nodeFields(store, node, bindings).filter((field) => field.canvas !== false && inlineEditors.has(field.editor) && (field.editor !== "select" || Array.isArray(field.options)) && !store.edgesAt({ nodeId: node.id, pinId: field.id, side: "in" }).length);
      if (!fields.length) return { controls: "", showsSummary: false };
      const config = { ...def.defaults ?? {}, ...node.config };
      const pinned = fields.filter((field) => field.canvas || def.summary?.field === field.id);
      const visible = pinned.length ? pinned : fields.slice(0, 1);
      const extra = fields.filter((field) => !visible.includes(field));
      const render = (field) => fieldMarkup(node, field, config[field.id]);
      const controls = '<div class="node-inline">' + visible.map(render).join("") + (extra.length ? '<details class="node-more"' + (expanded.get(store.activeTab)?.has(node.id) ? " open" : "") + "><summary>\u66F4\u591A\u53C2\u6570</summary>" + extra.map(render).join("") + "</details>" : "") + "</div>";
      return { controls, showsSummary: visible.some(({ id }) => def.summary?.field === id) };
    }
    function refreshOutput(node) {
      const output = document.getElementById("node-" + node.id)?.querySelector(".node-run-output");
      if (!output) return;
      const def = store.specOf(node);
      const latest = store.nodeRun(node.id)?.latest;
      if (latest?.phase === "failed" && latest.error) {
        output.innerHTML = '<div class="node-result-error" title="' + escapeHtml(latest.error) + '">' + escapeHtml(latest.error) + "</div>";
        output.hidden = false;
        return;
      }
      if (!latest?.outputs && !latest?.outputPreview || (def.fields ?? []).some((field) => field.canvas === "image")) {
        output.hidden = true;
        output.replaceChildren();
        return;
      }
      if (output.dataset.activation === latest.activationId && !output.hidden) return;
      output.dataset.activation = latest.activationId;
      const images = latest.outputImages ?? [];
      const lines = Object.entries(latest.outputs ?? {}).slice(0, 4).flatMap(([id, value]) => {
        const port = (def.outputs ?? []).find((item) => item.id === id);
        if (images.length && ["Image", "Image[]"].includes(port?.type)) return [];
        return ['<div class="node-result" title="' + escapeHtml(value) + '"><span>' + escapeHtml(port?.label ?? id) + "</span><span>" + escapeHtml(value) + "</span></div>"];
      }).join("");
      output.innerHTML = (images.length ? '<div class="node-result-images">' + images.map((path) => imageMarkup(path, path.split(/[\\/]/).pop())).join("") + "</div>" : "") + lines;
      if (latest.outputPreview) {
        const previewEl = createOutputPreviewElement(latest.outputPreview);
        if (previewEl) output.append(previewEl);
      }
      output.hidden = false;
      hydrateImages(output);
    }
    container.addEventListener("toggle", (event) => {
      if (!event.target.matches(".node-more")) return;
      const nodeId = event.target.closest("[data-card]").dataset.card;
      if (!expanded.has(store.activeTab)) expanded.set(store.activeTab, /* @__PURE__ */ new Set());
      const ids = expanded.get(store.activeTab);
      if (event.target.open) ids.add(nodeId);
      else ids.delete(nodeId);
    }, true);
    function updateField(event) {
      const input = event.target;
      const id = input.dataset.nodeConfig;
      if (!id || event.type === "change" !== (input.tagName === "SELECT")) return;
      const node = store.getNode(input.closest("[data-card]").dataset.card);
      if (!node) return;
      const value = readControl(input);
      if (value === node.config[id]) return;
      if (!editing.has(input)) {
        store.checkpoint();
        editing.add(input);
      }
      node.config[id] = value;
      store.saveGraph();
      callbacks.onConfigChange?.(node, id);
      if (input.tagName === "SELECT") {
        callbacks.render();
        document.getElementById(input.id)?.focus();
      }
    }
    container.addEventListener("input", updateField);
    container.addEventListener("change", updateField);
    container.addEventListener("focusout", (event) => editing.delete(event.target));
    container.addEventListener("click", (event) => {
      const button = event.target.closest("[data-node-file]");
      if (!button) return;
      const node = store.getNode(button.closest("[data-card]").dataset.card);
      const tab = store.activeTab;
      store.safe(async () => {
        const path = await store.bridge.file(tab.id);
        if (!path || tab !== store.activeTab || !node || store.getNode(node.id) !== node) return;
        if (node.config[button.dataset.nodeFile] !== path) {
          store.checkpoint();
          node.config[button.dataset.nodeFile] = path;
          store.saveGraph();
        }
        media.delete(path);
        callbacks.render();
        document.getElementById(button.id)?.focus();
      })();
    });
    return { markup, previewMarkup, mountPreviews, hydrateImages, refreshOutput, clearMediaCache };
  }

  // renderer/src/subgraphs.js
  function genId(prefix, makeId) {
    if (typeof makeId === "function") return makeId(prefix);
    const raw = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
    return prefix + "-" + raw;
  }
  function nextSubgraphName(doc, preferred = "") {
    const existing = new Set((doc.subgraphs ?? []).map((sg) => String(sg?.name ?? "").trim().toLowerCase()));
    const clean = String(preferred ?? "").trim();
    if (clean && !existing.has(clean.toLowerCase())) return clean;
    const base = clean || "\u5B50\u84DD\u56FE";
    let index = 1;
    while (existing.has((base + " " + index).toLowerCase())) index += 1;
    return base + " " + index;
  }
  function createEmptySubgraph(doc, preferredName = "", makeId) {
    doc.subgraphs ??= [];
    const id = genId("sg", makeId);
    const name = nextSubgraphName(doc, preferredName);
    const inId = genId("sg-in", makeId);
    const outId = genId("sg-out", makeId);
    const sg = {
      id,
      name,
      inputs: [],
      outputs: [],
      variables: [],
      comments: [],
      nodes: [
        { id: inId, typeId: "subgraph.input", version: 1, x: 40, y: 120, config: {}, custom: [] },
        { id: outId, typeId: "subgraph.output", version: 1, x: 460, y: 120, config: {}, custom: [] }
      ],
      edges: [
        { from: { nodeId: inId, pinId: "done" }, to: { nodeId: outId, pinId: "in" } }
      ]
    };
    doc.subgraphs.push(sg);
    return sg;
  }
  function wouldCreateCycle(doc, currentSubgraphId, targetSubgraphId) {
    if (!currentSubgraphId || !targetSubgraphId) return false;
    if (currentSubgraphId === targetSubgraphId) return true;
    const byId = new Map((doc.subgraphs ?? []).map((sg) => [sg.id, sg]));
    const visited = /* @__PURE__ */ new Set();
    const stack = [targetSubgraphId];
    while (stack.length) {
      const id = stack.pop();
      if (id === currentSubgraphId) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      const sg = byId.get(id);
      for (const node of sg?.nodes ?? []) {
        if (node?.typeId === "flow.subgraph" && node.config?.subgraphId) {
          stack.push(node.config.subgraphId);
        }
      }
    }
    return false;
  }
  function countSubgraphCallers(doc, sgId) {
    let count = 0;
    for (const node of doc.nodes ?? []) {
      if (node?.typeId === "flow.subgraph" && node.config?.subgraphId === sgId) count += 1;
    }
    for (const sg of doc.subgraphs ?? []) {
      for (const node of sg?.nodes ?? []) {
        if (node?.typeId === "flow.subgraph" && node.config?.subgraphId === sgId) count += 1;
      }
    }
    return count;
  }
  function removeSubgraphPin(doc, sg, side, pinId) {
    const listKey = side === "in" ? "inputs" : "outputs";
    sg[listKey] = (sg[listKey] ?? []).filter((p) => p.id !== pinId);
    const internalRole = side === "in" ? "subgraph.input" : "subgraph.output";
    const internalNodeIds = new Set((sg.nodes ?? []).filter((n) => n.typeId === internalRole).map((n) => n.id));
    sg.edges = (sg.edges ?? []).filter((edge) => {
      if (side === "in") return !(internalNodeIds.has(edge.from.nodeId) && edge.from.pinId === pinId);
      return !(internalNodeIds.has(edge.to.nodeId) && edge.to.pinId === pinId);
    });
    const pruneScope = (scope) => {
      const callIds = new Set((scope.nodes ?? []).filter((n) => n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id).map((n) => n.id));
      if (!callIds.size) return;
      scope.edges = (scope.edges ?? []).filter((edge) => {
        if (side === "in") return !(callIds.has(edge.to.nodeId) && edge.to.pinId === pinId);
        return !(callIds.has(edge.from.nodeId) && edge.from.pinId === pinId);
      });
      if (side === "in") {
        for (const node of scope.nodes ?? []) {
          if (callIds.has(node.id) && node.config && Object.hasOwn(node.config, pinId)) {
            delete node.config[pinId];
          }
        }
      }
    };
    pruneScope(doc);
    for (const other of doc.subgraphs ?? []) pruneScope(other);
  }
  function deleteSubgraph(doc, sgId) {
    const callers = countSubgraphCallers(doc, sgId);
    if (callers > 0) {
      throw new Error("\u4ECD\u6709 " + callers + " \u4E2A\u8C03\u7528\u8282\u70B9\u5F15\u7528\u6B64\u5B50\u84DD\u56FE\uFF0C\u8BF7\u5148\u5220\u9664\u5BF9\u5E94\u8C03\u7528\u8282\u70B9");
    }
    doc.subgraphs = (doc.subgraphs ?? []).filter((sg) => sg.id !== sgId);
  }
  function lookupSpec(specs, typeId) {
    return typeof specs?.get === "function" ? specs.get(typeId) : specs?.[typeId];
  }
  function snap10(v) {
    return Math.round(v / 10) * 10;
  }
  function pickUniquePinId(usedIds, prefix) {
    let n = 1;
    while (usedIds.has(prefix + "_" + n)) n += 1;
    const id = prefix + "_" + n;
    usedIds.add(id);
    return id;
  }
  function pickUniqueLabel(usedLabels, candidate, fallback) {
    const base = String(candidate ?? "").trim() || fallback;
    if (!usedLabels.has(base)) {
      usedLabels.add(base);
      return base;
    }
    let n = 2;
    while (usedLabels.has(base + " " + n)) n += 1;
    const next = base + " " + n;
    usedLabels.add(next);
    return next;
  }
  function chooseConcreteType(primary, secondary, portsSdk) {
    if (portsSdk.isConcreteType(primary)) return primary;
    if (portsSdk.isConcreteType(secondary)) return secondary;
    if (primary && primary !== "Exec" && primary !== "T" && primary !== "T[]") return primary;
    if (secondary && secondary !== "Exec" && secondary !== "T" && secondary !== "T[]") return secondary;
    return "Any";
  }
  function collapseNodesToSubgraph(doc, activeGraph, activeSubgraph, selectedIds, specs, portsSdk, options = {}) {
    const selSet = new Set(selectedIds ?? []);
    const selectedNodes = (activeGraph.nodes ?? []).filter((n) => selSet.has(n.id));
    if (!selectedNodes.length) throw new Error("\u8BF7\u5148\u6846\u9009\u6216\u9009\u4E2D\u81F3\u5C11 1 \u4E2A\u8282\u70B9");
    const subgraphsById = new Map((doc.subgraphs ?? []).map((sg2) => [sg2.id, sg2]));
    const variablesById = new Map((activeGraph.variables ?? []).map((v) => [v.id, v]));
    for (const node of selectedNodes) {
      const spec = lookupSpec(specs, node.typeId);
      if (!spec) throw new Error("\u65E0\u6CD5\u6298\u53E0\u7F3A\u5931\u6269\u5C55\u8282\u70B9\uFF1A" + node.typeId);
      if (spec.entry || spec.subgraphRole === "input" || spec.subgraphRole === "output") {
        throw new Error("\u4E0D\u80FD\u5C06\u300C" + spec.label + "\u300D\u5165\u53E3/\u51FA\u53E3\u8282\u70B9\u6298\u53E0\u8FDB\u5B50\u84DD\u56FE");
      }
      if (spec.variableAccess) {
        throw new Error("\u9009\u533A\u5305\u542B\u53D8\u91CF\u8282\u70B9\u300C" + spec.label + "\u300D\uFF0C\u8BF7\u6539\u7528\u6570\u636E\u8FDE\u7EBF\u4F20\u5165\u540E\u518D\u6298\u53E0");
      }
    }
    const scopeForInfer = { ...activeGraph, subgraphs: doc.subgraphs ?? [] };
    const bindings = portsSdk.inferTypeBindings(scopeForInfer, specs, void 0, activeSubgraph);
    const nodesById = new Map((activeGraph.nodes ?? []).map((n) => [n.id, n]));
    const resolvePort = (nodeId, pinId, side) => {
      const node = nodesById.get(nodeId);
      const spec = node && lookupSpec(specs, node.typeId);
      if (!node || !spec) return null;
      const targetSg = spec.subgraphRole === "call" ? subgraphsById.get(node.config?.subgraphId) ?? null : spec.subgraphRole ? activeSubgraph : null;
      const ports = portsSdk.resolvePorts(node, spec, variablesById.get(node.config?.variableId), bindings.get(node.id) ?? null, targetSg);
      return ports[side]?.find((p) => p.id === pinId) ?? null;
    };
    const internalEdges = [];
    const externalEdges = [];
    const incomingExec = [];
    const outgoingExec = [];
    const incomingData = [];
    const outgoingData = [];
    for (const edge of activeGraph.edges ?? []) {
      const fromIn = selSet.has(edge.from.nodeId);
      const toIn = selSet.has(edge.to.nodeId);
      if (fromIn && toIn) {
        internalEdges.push(structuredClone(edge));
        continue;
      }
      if (!fromIn && !toIn) {
        externalEdges.push(edge);
        continue;
      }
      const outPort = resolvePort(edge.from.nodeId, edge.from.pinId, "out");
      const inPort = resolvePort(edge.to.nodeId, edge.to.pinId, "in");
      const isExec = outPort?.type === "Exec" || inPort?.type === "Exec";
      if (!fromIn && toIn) {
        if (isExec) incomingExec.push({ edge, outPort, inPort });
        else incomingData.push({ edge, outPort, inPort });
      } else {
        if (isExec) outgoingExec.push({ edge, outPort, inPort });
        else outgoingData.push({ edge, outPort, inPort });
      }
    }
    const execTargets = /* @__PURE__ */ new Map();
    for (const item of incomingExec) {
      const key = item.edge.to.nodeId + "\0" + item.edge.to.pinId;
      if (!execTargets.has(key)) execTargets.set(key, item.edge.to);
    }
    if (execTargets.size > 1) {
      throw new Error("\u9009\u533A\u5B58\u5728\u591A\u4E2A\u5916\u90E8\u6267\u884C\u5165\u53E3\uFF0C\u8BF7\u53EA\u5305\u542B\u5355\u5165\u53E3\u7684\u6267\u884C\u7247\u6BB5");
    }
    const outgoingFailedExec = outgoingExec.filter((i) => i.edge.from.pinId === "failed");
    const outgoingNormalExec = outgoingExec.filter((i) => i.edge.from.pinId !== "failed");
    const failedSourceNodes = new Set(outgoingFailedExec.map((i) => i.edge.from.nodeId));
    const outgoingExecSources = new Set(outgoingNormalExec.map((i) => i.edge.from.nodeId + "\0" + i.edge.from.pinId));
    const outgoingExecTargets = new Set(outgoingNormalExec.map((i) => i.edge.to.nodeId + "\0" + i.edge.to.pinId));
    if (outgoingExecSources.size > 1 && outgoingExecTargets.size > 1) {
      throw new Error("\u9009\u533A\u5B58\u5728\u6D41\u5411\u4E0D\u540C\u5916\u90E8\u8282\u70B9\u7684\u591A\u4E2A\u6267\u884C\u51FA\u53E3\uFF08\u5982\u4E0D\u540C\u5206\u652F\uFF09\uFF0C\u8BF7\u8FDE\u540C\u5206\u652F\u5904\u7406\u4E00\u8D77\u9009\u4E2D");
    }
    let preferredName = options.name || "";
    if (!preferredName && Array.isArray(activeGraph.comments)) {
      const minX = Math.min(...selectedNodes.map((n) => n.x));
      const minY = Math.min(...selectedNodes.map((n) => n.y));
      const maxX = Math.max(...selectedNodes.map((n) => n.x));
      const maxY = Math.max(...selectedNodes.map((n) => n.y));
      const enclosing = activeGraph.comments.find((c) => minX >= c.x - 16 && minY >= c.y - 16 && maxX <= c.x + c.width + 16 && maxY <= c.y + c.height + 16);
      if (enclosing?.title) preferredName = enclosing.title;
    }
    const makeId = options.makeId;
    doc.subgraphs ??= [];
    const sgId = genId("sg", makeId);
    const sgName = nextSubgraphName(doc, preferredName);
    const sgInId = genId("sg-in", makeId);
    const sgOutId = genId("sg-out", makeId);
    const callId = genId("call", makeId);
    const usedInIds = /* @__PURE__ */ new Set(["in", "done", "failed", "error"]);
    const usedInLabels = /* @__PURE__ */ new Set();
    const incomingBySource = /* @__PURE__ */ new Map();
    const sgInputs = [];
    const outerNewEdges = [];
    const innerNewEdges = [];
    for (const { edge, outPort, inPort } of incomingData) {
      const srcKey = edge.from.nodeId + "\0" + edge.from.pinId;
      let pin = incomingBySource.get(srcKey);
      if (!pin) {
        const id = pickUniquePinId(usedInIds, "in");
        const label = pickUniqueLabel(usedInLabels, inPort?.label || outPort?.label, "\u8F93\u5165");
        const type = chooseConcreteType(outPort?.type, inPort?.type, portsSdk);
        pin = { id, label, type };
        incomingBySource.set(srcKey, pin);
        sgInputs.push(pin);
        outerNewEdges.push({ from: { ...edge.from }, to: { nodeId: callId, pinId: pin.id } });
      }
      innerNewEdges.push({ from: { nodeId: sgInId, pinId: pin.id }, to: { ...edge.to } });
    }
    const usedOutIds = /* @__PURE__ */ new Set(["in", "done", "failed", "error"]);
    const usedOutLabels = /* @__PURE__ */ new Set();
    const outgoingBySource = /* @__PURE__ */ new Map();
    const sgOutputs = [];
    for (const { edge, outPort, inPort } of outgoingData) {
      if (edge.from.pinId === "error" && failedSourceNodes.has(edge.from.nodeId)) {
        outerNewEdges.push({ from: { nodeId: callId, pinId: "error" }, to: { ...edge.to } });
        continue;
      }
      const srcKey = edge.from.nodeId + "\0" + edge.from.pinId;
      let pin = outgoingBySource.get(srcKey);
      if (!pin) {
        const id = pickUniquePinId(usedOutIds, "out");
        const label = pickUniqueLabel(usedOutLabels, outPort?.label || inPort?.label, "\u8F93\u51FA");
        const type = chooseConcreteType(outPort?.type, inPort?.type, portsSdk);
        pin = { id, label, type };
        outgoingBySource.set(srcKey, pin);
        sgOutputs.push(pin);
        innerNewEdges.push({ from: { ...edge.from }, to: { nodeId: sgOutId, pinId: pin.id } });
      }
      outerNewEdges.push({ from: { nodeId: callId, pinId: pin.id }, to: { ...edge.to } });
    }
    const seenOuterExec = /* @__PURE__ */ new Set();
    for (const { edge } of incomingExec) {
      const key = edge.from.nodeId + "\0" + edge.from.pinId;
      if (seenOuterExec.has(key)) continue;
      seenOuterExec.add(key);
      outerNewEdges.push({ from: { ...edge.from }, to: { nodeId: callId, pinId: "in" } });
    }
    const seenOuterDone = /* @__PURE__ */ new Set();
    for (const { edge } of outgoingNormalExec) {
      const key = edge.to.nodeId + "\0" + edge.to.pinId;
      if (seenOuterDone.has(key)) continue;
      seenOuterDone.add(key);
      outerNewEdges.push({ from: { nodeId: callId, pinId: "done" }, to: { ...edge.to } });
    }
    const seenOuterFailed = /* @__PURE__ */ new Set();
    for (const { edge } of outgoingFailedExec) {
      const key = edge.to.nodeId + "\0" + edge.to.pinId;
      if (seenOuterFailed.has(key)) continue;
      seenOuterFailed.add(key);
      outerNewEdges.push({ from: { nodeId: callId, pinId: "failed" }, to: { ...edge.to } });
    }
    const execTargetList = [...execTargets.values()];
    if (execTargetList.length === 1) {
      innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { ...execTargetList[0] } });
    }
    const seenInnerOutExec = /* @__PURE__ */ new Set();
    for (const { edge } of outgoingNormalExec) {
      const key = edge.from.nodeId + "\0" + edge.from.pinId;
      if (seenInnerOutExec.has(key)) continue;
      seenInnerOutExec.add(key);
      innerNewEdges.push({ from: { ...edge.from }, to: { nodeId: sgOutId, pinId: "in" } });
    }
    const actionNodes = selectedNodes.filter((n) => {
      const spec = lookupSpec(specs, n.typeId);
      return spec && spec.mode !== "pure";
    });
    if (execTargetList.length === 0) {
      const hasInternalInExec = new Set(internalEdges.filter((e) => resolvePort(e.to.nodeId, e.to.pinId, "in")?.type === "Exec").map((e) => e.to.nodeId));
      const headActions = actionNodes.filter((n) => !hasInternalInExec.has(n.id) && resolvePort(n.id, "in", "in")?.type === "Exec");
      if (headActions.length === 1) {
        innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { nodeId: headActions[0].id, pinId: "in" } });
      } else if (actionNodes.length === 0) {
        innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { nodeId: sgOutId, pinId: "in" } });
      }
    }
    if (seenInnerOutExec.size === 0 && actionNodes.length > 0) {
      const hasInternalOutExec = new Set(internalEdges.filter((e) => resolvePort(e.from.nodeId, e.from.pinId, "out")?.type === "Exec").map((e) => e.from.nodeId));
      const tailActions = actionNodes.filter((n) => !hasInternalOutExec.has(n.id) && resolvePort(n.id, "done", "out")?.type === "Exec");
      for (const tail of tailActions) {
        innerNewEdges.push({ from: { nodeId: tail.id, pinId: "done" }, to: { nodeId: sgOutId, pinId: "in" } });
      }
      if (!tailActions.length && !innerNewEdges.some((e) => e.to.nodeId === sgOutId && e.to.pinId === "in")) {
        innerNewEdges.push({ from: { nodeId: sgInId, pinId: "done" }, to: { nodeId: sgOutId, pinId: "in" } });
      }
    }
    const origMinX = Math.min(...selectedNodes.map((n) => n.x));
    const origMinY = Math.min(...selectedNodes.map((n) => n.y));
    const origMaxX = Math.max(...selectedNodes.map((n) => n.x));
    const origMaxY = Math.max(...selectedNodes.map((n) => n.y));
    const shiftedNodes = selectedNodes.map((n) => ({
      ...structuredClone(n),
      x: snap10(n.x - origMinX + 280),
      y: snap10(n.y - origMinY + 60)
    }));
    const innerMaxX = Math.max(...shiftedNodes.map((n) => n.x));
    const innerMinY = Math.min(...shiftedNodes.map((n) => n.y));
    const innerMaxY = Math.max(...shiftedNodes.map((n) => n.y));
    const midY = snap10((innerMinY + innerMaxY) / 2);
    const sg = {
      id: sgId,
      name: sgName,
      inputs: sgInputs,
      outputs: sgOutputs,
      variables: [],
      comments: [],
      nodes: [
        { id: sgInId, typeId: "subgraph.input", version: 1, x: 40, y: midY, config: {}, custom: [] },
        ...shiftedNodes,
        { id: sgOutId, typeId: "subgraph.output", version: 1, x: snap10(innerMaxX + 280), y: midY, config: {}, custom: [] }
      ],
      edges: [...internalEdges, ...innerNewEdges]
    };
    doc.subgraphs.push(sg);
    const callNode = {
      id: callId,
      typeId: "flow.subgraph",
      version: 1,
      x: snap10((origMinX + origMaxX) / 2),
      y: snap10((origMinY + origMaxY) / 2),
      name: sgName,
      config: { subgraphId: sgId },
      custom: []
    };
    activeGraph.nodes = [...activeGraph.nodes.filter((n) => !selSet.has(n.id)), callNode];
    activeGraph.edges = [...externalEdges, ...outerNewEdges];
    return { subgraph: sg, callNode };
  }

  // renderer/src/canvas.js
  function createCanvas(store, callbacks) {
    const viewport = $("viewport");
    const nodeContent = createNodeContent(store, $("nodes"), callbacks);
    const { registry, wireTypes, portsSdk } = store;
    const snapCoord = (v) => store.snapGrid ? Math.round(v / 10) * 10 : Math.round(v);
    function setView() {
      $("world").style.transform = "translate(" + store.view.x + "px," + store.view.y + "px) scale(" + store.view.scale + ")";
      const spacing = 22 * store.view.scale;
      viewport.style.backgroundSize = spacing + "px " + spacing + "px";
      viewport.style.backgroundPosition = store.view.x % spacing + "px " + store.view.y % spacing + "px";
      $("zoom-label").textContent = Math.round(store.view.scale * 100) + "%";
    }
    function screenToWorld(x, y) {
      return { x: (x - store.view.x) / store.view.scale, y: (y - store.view.y) / store.view.scale };
    }
    function worldToScreen(x, y) {
      return { x: x * store.view.scale + store.view.x, y: y * store.view.scale + store.view.y };
    }
    function viewportPoint(event) {
      const rect = viewport.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    }
    function zoomAt(scale, x, y) {
      const point = screenToWorld(x, y);
      store.view.scale = Math.min(2, Math.max(0.25, scale));
      store.view.x = x - point.x * store.view.scale;
      store.view.y = y - point.y * store.view.scale;
      setView();
    }
    function centerPoint() {
      const point = screenToWorld(viewport.clientWidth * 0.48, viewport.clientHeight * 0.46);
      while (store.graph.nodes.some((node) => Math.abs(node.x - point.x) < 36 && Math.abs(node.y - point.y) < 58)) point.y += 128;
      return { x: snapCoord(point.x), y: snapCoord(point.y) };
    }
    function measureNodeSizes() {
      const sizes = /* @__PURE__ */ new Map();
      for (const node of store.graph.nodes) {
        const el = $("node-" + node.id);
        if (el) sizes.set(node.id, { width: el.offsetWidth, height: el.offsetHeight });
      }
      return sizes;
    }
    function pinElement(ref) {
      const selector = '[data-side="' + ref.side + '"][data-pin="' + ref.pinId + '"]';
      return $("node-" + ref.nodeId)?.querySelector(selector);
    }
    function locatePort(nodeId, pinId, side) {
      const element = pinElement({ nodeId, pinId, side });
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      const frame = viewport.getBoundingClientRect();
      return screenToWorld(rect.left + rect.width / 2 - frame.left, rect.top + rect.height / 2 - frame.top);
    }
    function curve2(start, end) {
      const handle = Math.max(31, Math.abs(end.x - start.x) * 0.44);
      return "M" + start.x + "," + start.y + " C" + (start.x + handle) + "," + start.y + " " + (end.x - handle) + "," + end.y + " " + end.x + "," + end.y;
    }
    function midpoint(start, end) {
      const handle = Math.max(31, Math.abs(end.x - start.x) * 0.44);
      const c1x = start.x + handle;
      const c2x = end.x - handle;
      return {
        x: 0.125 * start.x + 0.375 * c1x + 0.375 * c2x + 0.125 * end.x,
        y: 0.5 * (start.y + end.y)
      };
    }
    function renderPin(port, side, node) {
      if (!port) return "<span></span>";
      const kind = port.type === "Exec" ? "exec" : "data";
      const ref = { nodeId: node.id, pinId: port.id, side };
      const isPending = store.pendingPort?.side === side && store.samePin(store.pendingPort, ref);
      const count = store.edgesAt(ref).length;
      const multiple = store.acceptsMultiple(port, side);
      const style = store.wireClass(port.type);
      const label = (side === "in" ? "\u8F93\u5165 " : "\u8F93\u51FA ") + port.label + " \xB7 " + port.type;
      return '<div class="pin ' + side + " " + kind + " " + style + '"><button class="port ' + kind + (isPending ? " pending" : "") + (count ? " connected" : "") + (portsSdk.isArrayType(port.type) ? " array" : "") + (portsSdk.isGenericType(port.type) ? " generic" : "") + '" type="button" data-node="' + escapeHtml(node.id) + '" data-pin="' + escapeHtml(port.id) + '" data-side="' + side + '" title="' + escapeHtml(label + " \xB7 " + (multiple ? "\u53EF\u63A5\u591A\u7EBF" : "\u5355\u7EBF") + (count ? " \xB7 \u5DF2\u8FDE\u63A5 " + count + " \u6761" : "") + " \xB7 \u53EF\u62D6\u52A8") + '" aria-label="' + escapeHtml(label) + '"></button><span class="pin-label" data-pin-label-node="' + escapeHtml(node.id) + '" data-pin-label-side="' + side + '" data-pin-label-pin="' + escapeHtml(port.id) + '" title="\u53CC\u51FB\u91CD\u547D\u540D\u5F15\u811A">' + escapeHtml(port.label) + "</span>" + (multiple && count > 1 ? '<small class="pin-count">\xD7' + count + "</small>" : "") + "</div>";
    }
    function progressRail(node, current) {
      const total = store.specOf(node).steps.length;
      const complete = current?.complete ?? 0;
      if (!total) return "";
      const summary = complete + " / " + total + " \u6B65\u5B8C\u6210";
      return '<div class="progress-rail" role="progressbar" aria-label="' + escapeHtml(store.nodeName(node)) + '\u6267\u884C\u8FDB\u5EA6" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete + '" aria-valuetext="' + escapeHtml(summary) + '"><span style="--progress:' + 100 * complete / total + '%"></span></div>';
    }
    function nodeProgressMarkup(node) {
      const def = store.specOf(node);
      if (def.missing) return '<div class="node-progress-line"><span class="node-progress-label">\u9700\u5B89\u88C5\u7F3A\u5931\u6269\u5C55\u540E\u8FD0\u884C</span></div>';
      const current = store.nodeRun(node.id)?.latest;
      const running = current?.phase === "running";
      const title = running && current.steps[current.active]?.label || phaseLabels[current?.phase ?? "idle"];
      const total = def.steps.length;
      return '<div class="node-progress-line"><span class="node-progress-label" title="' + escapeHtml(title) + '">' + escapeHtml(title) + "</span>" + (total ? '<span class="progress-count">' + (current?.complete ?? 0) + "/" + total + "</span>" : "") + "</div>" + progressRail(node, current);
    }
    function nodeRunClass(node) {
      return "phase-" + (store.nodeRun(node.id)?.latest?.phase ?? "idle");
    }
    function renderBreadcrumb() {
      const nav = $("canvas-breadcrumb");
      const panel = $("canvas-panel");
      if (!nav) return;
      const stack = store.subgraphStack ?? [];
      panel?.classList.toggle("in-subgraph", stack.length > 0);
      if (!stack.length) {
        nav.innerHTML = "<strong>\u84DD\u56FE\u753B\u5E03</strong>";
        return;
      }
      const crumbs = [
        '<button type="button" class="crumb-back" data-crumb-depth="' + (stack.length - 1) + '" title="\u8FD4\u56DE\u4E0A\u4E00\u7EA7 (Alt+\u2190)">\u2190 \u8FD4\u56DE</button>',
        '<button type="button" class="crumb-link" data-crumb-depth="0">' + escapeHtml(store.doc?.name || "\u4E3B\u84DD\u56FE") + "</button>"
      ];
      stack.forEach((sgId, index) => {
        const sg = store.getSubgraph(sgId);
        const label = escapeHtml(sg?.name || sgId);
        const isLast = index === stack.length - 1;
        crumbs.push('<span class="crumb-sep">/</span>');
        crumbs.push(isLast ? '<strong class="crumb-current">' + label + "</strong>" : '<button type="button" class="crumb-link" data-crumb-depth="' + (index + 1) + '">' + label + "</button>");
      });
      nav.innerHTML = crumbs.join("");
    }
    $("canvas-breadcrumb")?.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-crumb-depth]");
      if (!btn) return;
      callbacks.onExitSubgraph?.(Number(btn.dataset.crumbDepth));
    });
    function renderComments() {
      const container = $("comments");
      if (!container) return;
      const comments = store.graph.comments ?? [];
      container.innerHTML = comments.map(
        (c) => '<section id="comment-' + escapeHtml(c.id) + '" class="comment-box" data-comment="' + escapeHtml(c.id) + '" style="left:' + c.x + "px;top:" + c.y + "px;width:" + c.width + "px;height:" + c.height + 'px"><div class="comment-head" data-comment-drag="' + escapeHtml(c.id) + '"><span data-comment-title="' + escapeHtml(c.id) + '">' + escapeHtml(c.title || "\u5206\u7EC4\u6CE8\u91CA") + '</span><button type="button" class="icon-btn" data-del-comment="' + escapeHtml(c.id) + '" title="\u79FB\u9664\u6CE8\u91CA\u6846" aria-label="\u79FB\u9664\u6CE8\u91CA\u6846">' + icon("close") + '</button></div><div class="comment-resize" data-comment-resize="' + escapeHtml(c.id) + '"></div></section>'
      ).join("");
    }
    function drawWires() {
      const bindings = store.getBindings();
      const wireDrag = store.drag?.kind === "wire" && store.drag.moved ? store.drag : null;
      const now = Date.now();
      const lines = [];
      const badges = [];
      store.graph.edges.forEach((line, index) => {
        const start = locatePort(line.from.nodeId, line.from.pinId, "out");
        const end = locatePort(line.to.nodeId, line.to.pinId, "in");
        if (!start || !end) return;
        const type = store.getPort(line.from, "out", bindings)?.type;
        const flow = store.edgeFlow(line.from, line.to);
        const traversed = Boolean(flow);
        const active = Boolean(flow && flow.activeUntil > now);
        const classes = store.wireClass(type) + (index === store.selectedEdge ? " active" : "") + (wireDrag?.moving.includes(line) ? " reconnecting" : "") + (traversed ? " flow-traversed" : "");
        const path = curve2(start, end);
        lines.push(
          '<path d="' + path + '" class="wire-texture"/><path d="' + path + '" class="wire-hit" data-edge="' + index + '"/><path d="' + path + '" class="wire-line ' + classes + '"/>' + (active ? '<path d="' + path + '" class="wire-pulse ' + store.wireClass(type) + '"/>' : "")
        );
        if (flow?.kind === "data" && flow.preview && Math.hypot(end.x - start.x, end.y - start.y) >= 75) {
          const mid = midpoint(start, end);
          let text = "";
          let units = 0;
          for (const ch of Array.from(flow.preview)) {
            const w = ch.charCodeAt(0) > 127 ? 1.7 : 1;
            if (units + w > 18) {
              text += "\u2026";
              units += 1.2;
              break;
            }
            text += ch;
            units += w;
          }
          const width = Math.min(180, Math.max(44, units * 7 + 18));
          badges.push(
            '<g class="wire-badge ' + store.wireClass(type) + '" transform="translate(' + mid.x.toFixed(1) + " " + mid.y.toFixed(1) + ')"><rect x="' + (-width / 2).toFixed(1) + '" y="-10" width="' + width.toFixed(1) + '" height="20" rx="10"/><text y="0.5">' + escapeHtml(text) + "</text></g>"
          );
        }
      });
      const anchors = wireDrag?.moving.length ? wireDrag.moving.map((edge) => wireDrag.origin.side === "in" ? { ...edge.from, side: "out" } : { ...edge.to, side: "in" }) : [wireDrag?.origin ?? store.pendingPort].filter(Boolean);
      if (store.pointerWorld) {
        for (const anchor of anchors) {
          const point = locatePort(anchor.nodeId, anchor.pinId, anchor.side);
          if (!point) continue;
          const path = anchor.side === "out" ? curve2(point, store.pointerWorld) : curve2(store.pointerWorld, point);
          lines.push('<path d="' + path + '" class="wire-line preview ' + store.wireClass(store.getPort(anchor, anchor.side, bindings)?.type) + '"/>');
        }
      }
      $("wires").innerHTML = lines.join("") + badges.join("");
    }
    function renderNodes() {
      renderBreadcrumb();
      renderComments();
      const bindings = store.getBindings();
      $("nodes").innerHTML = store.graph.nodes.map((node) => {
        const def = store.specOf(node);
        const inputs = store.pins(node, "in", bindings);
        const outputs = store.pins(node, "out", bindings);
        const rows = Array.from({ length: Math.max(inputs.length, outputs.length) }, (_, index) => '<div class="pinline">' + renderPin(inputs[index], "in", node) + renderPin(outputs[index], "out", node) + "</div>").join("");
        const { controls, showsSummary } = nodeContent.markup(node, bindings);
        const targetSg = def.subgraphRole === "call" ? store.getSubgraph(node.config.subgraphId) : null;
        const foot = showsSummary ? "" : targetSg ? "\u5B50\u84DD\u56FE \xB7 " + (targetSg.nodes?.length ?? 0) + " \u8282\u70B9 \xB7 \u53CC\u51FB\u8FDB\u5165\u7F16\u8F91" : portsSdk.formatSummary(node, def);
        const visitCount = store.nodeRun(node.id)?.latest?.visit ?? 0;
        const isSelected = node.id === store.selected || store.selectedNodes.has(node.id);
        const canViewSubgraph = def.subgraphRole === "call";
        return '<article id="node-' + escapeHtml(node.id) + '" class="node ' + escapeHtml(def.style) + (def.missing ? " missing" : "") + (isSelected ? " selected" : "") + (node.breakpoint ? " has-breakpoint" : "") + " " + nodeRunClass(node) + '" style="left:' + node.x + "px;top:" + node.y + "px;--node-width:" + def.width + 'px" data-card="' + escapeHtml(node.id) + '">' + (node.breakpoint ? '<span class="node-breakpoint-dot" title="\u5DF2\u8BBE\u65AD\u70B9\uFF1A\u6267\u884C\u5230\u8FBE\u6B64\u8282\u70B9\u524D\u4E2D\u65AD\uFF08F9 \u5207\u6362\uFF09"></span>' : "") + '<div class="node-head" tabindex="0" aria-label="' + escapeHtml(store.nodeName(node)) + '"' + (canViewSubgraph ? ' title="\u53CC\u51FB\u8FDB\u5165\u7F16\u8F91\u5B50\u84DD\u56FE\uFF0CAlt+\u53CC\u51FB\u91CD\u547D\u540D"' : "") + ">" + tile(def) + '<div class="node-title"><span>' + escapeHtml(store.nodeName(node)) + "</span>" + (visitCount > 1 ? '<small class="node-visit-badge" title="\u5FAA\u73AF\u6267\u884C\u6B21\u6570">\xD7' + visitCount + "</small>" : "") + "</div>" + (canViewSubgraph ? '<button type="button" class="icon-btn node-subgraph-button" data-view-subgraph aria-label="\u8FDB\u5165\u7F16\u8F91\u5B50\u84DD\u56FE" title="\u8FDB\u5165\u7F16\u8F91\u5B50\u84DD\u56FE">' + icon("layout") + "</button>" : "") + '</div><div class="node-pins">' + rows + "</div>" + controls + nodeContent.previewMarkup(node) + (foot ? '<div class="node-foot" title="' + escapeHtml(foot) + '">' + escapeHtml(foot) + "</div>" : "") + '<div class="node-run-output" hidden></div><div class="node-progress">' + nodeProgressMarkup(node) + "</div></article>";
      }).join("");
      nodeContent.hydrateImages($("nodes"));
      nodeContent.mountPreviews($("nodes"));
      store.graph.nodes.forEach(nodeContent.refreshOutput);
      const selCount = store.selectedNodes.size > 1 ? " \xB7 \u5DF2\u9009 " + store.selectedNodes.size : "";
      $("node-count").textContent = store.graph.nodes.length + " \u4E2A\u8282\u70B9" + selCount;
      const types = new Set(store.graph.nodes.flatMap((node) => [...store.pins(node, "in", bindings), ...store.pins(node, "out", bindings)].map((port) => port.type)));
      const legend = $("type-legend");
      legend.hidden = !types.size;
      legend.innerHTML = Object.entries(wireTypes).filter(([type]) => types.has(type)).map(([type, [, label]]) => '<span class="' + store.wireClass(type) + '"><i></i>' + escapeHtml(label) + "</span>").join("");
      drawWires();
    }
    function syncSelectionVisuals() {
      for (const node of store.graph.nodes) {
        const card = $("node-" + node.id);
        if (!card) continue;
        const isSelected = node.id === store.selected || store.selectedNodes.has(node.id);
        card.classList.toggle("selected", isSelected);
      }
      const selCount = store.selectedNodes.size > 1 ? " \xB7 \u5DF2\u9009 " + store.selectedNodes.size : "";
      $("node-count").textContent = store.graph.nodes.length + " \u4E2A\u8282\u70B9" + selCount;
      drawWires();
    }
    function refreshNodeProgress(node) {
      const card = $("node-" + node.id);
      if (card) {
        for (const phase of Object.keys(phaseLabels)) card.classList.remove("phase-" + phase);
        card.classList.add(nodeRunClass(node));
        card.querySelector(".node-progress").innerHTML = nodeProgressMarkup(node);
        const visitCount = store.nodeRun(node.id)?.latest?.visit ?? 0;
        const title = card.querySelector(".node-title");
        const existing = title?.querySelector(".node-visit-badge");
        if (visitCount > 1 && title) {
          if (existing) existing.textContent = "\xD7" + visitCount;
          else title.insertAdjacentHTML("beforeend", '<small class="node-visit-badge" title="\u5FAA\u73AF\u6267\u884C\u6B21\u6570">\xD7' + visitCount + "</small>");
        } else if (existing) existing.remove();
        nodeContent.refreshOutput(node);
      }
      callbacks.onProgressRefresh?.(node);
    }
    function focusNode(nodeId) {
      const node = store.getNode(nodeId);
      if (!node) return;
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      const cardW = store.specOf(node).width ?? 180;
      store.setSelection([node.id]);
      store.selectedVariable = null;
      store.selectedEdge = -1;
      if (width && height) {
        store.view.x = width / 2 - (node.x + cardW / 2) * store.view.scale;
        store.view.y = height / 2 - (node.y + 60) * store.view.scale;
        setView();
      }
      callbacks.render();
    }
    function fit() {
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      if (!store.graph.nodes.length || !width || !height) return;
      const box = store.graph.nodes.reduce((b, node) => {
        const el = $("node-" + node.id);
        return {
          left: Math.min(b.left, node.x),
          top: Math.min(b.top, node.y),
          right: Math.max(b.right, node.x + store.specOf(node).width),
          bottom: Math.max(b.bottom, node.y + (el?.offsetHeight ?? 130))
        };
      }, { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
      const padding = width > 650 ? 44 : 18;
      const graphWidth = box.right - box.left;
      const graphHeight = box.bottom - box.top;
      const scale = Math.max(0.25, Math.min(1.15, (width - padding * 2) / graphWidth, (height - 124) / graphHeight));
      store.view = {
        scale,
        x: (width - graphWidth * scale) / 2 - box.left * scale,
        y: (height - graphHeight * scale) / 2 - box.top * scale
      };
      setView();
      drawWires();
    }
    function markDropTarget(port, valid) {
      if (store.dropTarget) store.dropTarget.classList.remove("can-drop", "invalid-drop");
      store.dropTarget = port;
      if (port) port.classList.add(valid ? "can-drop" : "invalid-drop");
    }
    function closeWireMenu() {
      store.wireMenu = null;
      $("wire-menu").hidden = true;
    }
    function closeContextMenu() {
      const menu = $("context-menu");
      if (menu) menu.hidden = true;
    }
    function resetConnection() {
      store.pendingPort = null;
      store.pointerWorld = null;
      $("wire-tip").hidden = true;
      closeWireMenu();
      closeContextMenu();
      markDropTarget(null);
    }
    function portRef(element) {
      return { nodeId: element.dataset.node, pinId: element.dataset.pin, side: element.dataset.side };
    }
    function edgeBetween(a, b) {
      const [from, to] = a.side === "out" ? [a, b] : [b, a];
      return store.connection(from.nodeId, from.pinId, to.nodeId, to.pinId);
    }
    function planConnections(changes) {
      const moved = new Set(changes.map(({ before }) => before));
      const priority = new Map(store.graph.edges.map((edge, index) => [edge, index]));
      let edges = store.graph.edges.filter((edge) => !moved.has(edge));
      const added = /* @__PURE__ */ new Set();
      let replaced = 0;
      for (const { edge, before } of changes) {
        if (edge.from.nodeId === edge.to.nodeId) return { error: "\u8BF7\u9009\u62E9\u53E6\u4E00\u4E2A\u8282\u70B9\u7684\u5F15\u811A" };
        const rawOutput = store.getPort(edge.from, "out", /* @__PURE__ */ new Map());
        const rawInput = store.getPort(edge.to, "in", /* @__PURE__ */ new Map());
        if (!rawOutput || !rawInput) return { error: "\u7C7B\u578B\u4E0D\u517C\u5BB9\uFF0C\u8BF7\u8FDE\u63A5\u76F8\u540C\u7C7B\u578B\u7684\u5F15\u811A" };
        const conflicts = edges.filter((existing) => !store.acceptsMultiple(rawInput, "in") && store.samePin(existing.to, edge.to) || !store.acceptsMultiple(rawOutput, "out") && store.samePin(existing.from, edge.from));
        if (conflicts.some((existing) => added.has(existing))) return { error: "\u76EE\u6807\u662F\u5355\u7EBF\u5F15\u811A\uFF0C\u65E0\u6CD5\u540C\u65F6\u79FB\u52A8\u8FD9\u4E9B\u8FDE\u7EBF" };
        const candidateBase = edges.filter((existing) => !conflicts.includes(existing));
        const bindings = store.getBindings(candidateBase);
        const output = store.getPort(edge.from, "out", bindings);
        const input = store.getPort(edge.to, "in", bindings);
        if (!output || !input || !portsSdk.typesCompatible(output.type, input.type)) {
          return { error: "\u7C7B\u578B\u4E0D\u517C\u5BB9\uFF0C\u8BF7\u8FDE\u63A5\u76F8\u540C\u7C7B\u578B\u7684\u5F15\u811A" };
        }
        if (edges.some((existing) => store.sameEdge(existing, edge))) continue;
        replaced += conflicts.length;
        edges = candidateBase;
        edges.push(edge);
        added.add(edge);
        priority.set(edge, before ? priority.get(before) : store.graph.edges.length + added.size);
      }
      const finalBindings = store.getBindings(edges);
      for (const edge of edges) {
        const output = store.getPort(edge.from, "out", finalBindings);
        const input = store.getPort(edge.to, "in", finalBindings);
        if (!output || !input || !portsSdk.typesCompatible(output.type, input.type)) {
          return { error: "\u8FDE\u7EBF\u540E\u6CDB\u578B\u5F15\u811A\u7C7B\u578B\u51B2\u7A81" };
        }
      }
      edges.sort((a, b) => priority.get(a) - priority.get(b));
      return {
        edges,
        replaced,
        changed: edges.length !== store.graph.edges.length || edges.some((edge, index) => !store.sameEdge(edge, store.graph.edges[index]))
      };
    }
    function evaluateDrop(origin, target, moving) {
      if (moving.length) {
        if (origin.side !== target.side) return { error: "\u6539\u63A5\u65F6\u8BF7\u9009\u62E9\u540C\u65B9\u5411\u7684\u5F15\u811A" };
        if (store.samePin(origin, target)) return { edges: store.graph.edges, changed: false, replaced: 0 };
        return planConnections(moving.map((before) => ({
          before,
          edge: origin.side === "in" ? store.connection(before.from.nodeId, before.from.pinId, target.nodeId, target.pinId) : store.connection(target.nodeId, target.pinId, before.to.nodeId, before.to.pinId)
        })));
      }
      if (origin.side === target.side) return { error: "\u8BF7\u8FDE\u63A5\u4E00\u4E2A\u8F93\u5165\u5F15\u811A\u548C\u4E00\u4E2A\u8F93\u51FA\u5F15\u811A" };
      return planConnections([{ edge: edgeBetween(origin, target) }]);
    }
    function applyConnections(plan) {
      if (plan.changed) {
        store.checkpoint();
        store.graph.edges = plan.edges;
        store.saveGraph();
      }
      store.selectedEdge = -1;
      resetConnection();
      callbacks.render();
    }
    function showWireTip(message, state = "") {
      const tip = $("wire-tip");
      tip.textContent = message;
      tip.className = "wire-tip" + (state ? " " + state : "");
      tip.hidden = false;
    }
    function clickPort(ref) {
      if (!store.pendingPort) {
        store.pendingPort = ref;
        const direction = ref.side === "out" ? "\u8F93\u5165" : "\u8F93\u51FA";
        showWireTip("\u9009\u62E9 " + store.getPort(ref).type + " " + direction + "\u5F15\u811A \xB7 Esc \u53D6\u6D88");
        pinElement(ref)?.classList.add("pending");
        return;
      }
      if (store.samePin(store.pendingPort, ref) && store.pendingPort.side === ref.side) {
        resetConnection();
        renderNodes();
        return;
      }
      const plan = evaluateDrop(store.pendingPort, ref, []);
      if (plan.error) showWireTip(plan.error, "invalid-drop");
      else applyConnections(plan);
    }
    function positionCanvasMenu(menu, x, y) {
      menu.hidden = false;
      menu.style.left = Math.max(8, Math.min(x, viewport.clientWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(y, viewport.clientHeight - menu.offsetHeight - 8)) + "px";
    }
    function openWireMenu(origin, x, y) {
      const opposite = origin.side === "in" ? "outputs" : "inputs";
      const { type } = store.getPort(origin);
      const choices = Object.entries(registry).filter(([, spec]) => !spec.variableAccess && !spec.hidden).flatMap(([key, def]) => def[opposite].filter((port) => origin.side === "out" ? portsSdk.typesCompatible(type, port.type) : portsSdk.typesCompatible(port.type, type)).map((port) => ({ key, pinId: port.id, label: port.label })));
      if (!choices.length) {
        store.toast("\u8282\u70B9\u5E93\u4E2D\u6CA1\u6709\u517C\u5BB9\u7684 " + type + " \u5F15\u811A");
        return;
      }
      store.wireMenu = { origin, point: screenToWorld(x, y), choices };
      const menu = $("wire-menu");
      menu.innerHTML = '<div class="wire-menu-heading">\u6DFB\u52A0\u517C\u5BB9\u8282\u70B9 \xB7 ' + escapeHtml(type) + "</div>" + choices.map((choice, index) => {
        const def = registry[choice.key];
        return '<button type="button" class="catalog-item" data-wire-choice="' + index + '">' + tile(def) + "<span>" + escapeHtml(def.label) + " \xB7 " + escapeHtml(choice.label) + "</span></button>";
      }).join("");
      positionCanvasMenu(menu, x, y);
      menu.querySelector("button")?.focus();
    }
    function openVariableMenu(variable, x, y) {
      resetConnection();
      store.wireMenu = { variableId: variable.id, point: screenToWorld(x, y) };
      const menu = $("wire-menu");
      menu.innerHTML = '<div class="wire-menu-heading">' + escapeHtml(variable.name) + "</div>" + [["get", "\u53D6\u503C"], ["set", "\u8D4B\u503C"]].map(([key, label]) => '<button type="button" class="catalog-item" data-variable-choice="' + key + '">' + tile(registry["data.variable." + key]) + "<span>" + label + "</span></button>").join("");
      positionCanvasMenu(menu, x, y);
      menu.querySelector("button")?.focus();
    }
    let contextWorld = { x: 0, y: 0 };
    function renderContextList(query = "") {
      const list = $("context-menu")?.querySelector(".context-menu-list");
      if (!list) return;
      const q = query.trim().toLowerCase();
      const items = store.categories.flatMap(([cat, keys]) => keys.filter((key) => !q || (registry[key].label + " " + key + " " + cat).toLowerCase().includes(q)).map((key) => ({ key, cat, def: registry[key] })));
      list.innerHTML = items.length ? items.map(
        ({ key, def }) => '<button type="button" class="catalog-item" data-ctx-add="' + escapeHtml(key) + '">' + tile(def) + "<span>" + escapeHtml(def.label) + "</span></button>"
      ).join("") : '<p class="empty" style="padding:6px">\u65E0\u5339\u914D\u8282\u70B9</p>';
    }
    function openContextMenu(x, y) {
      resetConnection();
      contextWorld = screenToWorld(x, y);
      const hasSelection = store.selectedNodes.size > 0 || Boolean(store.selected);
      const hasClipboard = Boolean(store.clipboard?.nodes?.length);
      const hasNodes = store.graph.nodes.length > 0;
      const menu = $("context-menu");
      menu.innerHTML = '<div class="context-menu-actions">' + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="collapse" title="Ctrl+G">\u6298\u53E0\u4E3A\u5B50\u56FE</button>' : "") + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="copy" title="Ctrl+C">\u590D\u5236</button>' : "") + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="cut" title="Ctrl+X">\u526A\u5207</button>' : "") + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="duplicate" title="Ctrl+D">\u526F\u672C</button>' : "") + (hasClipboard ? '<button type="button" class="button secondary small" data-ctx-op="paste" title="Ctrl+V">\u7C98\u8D34</button>' : "") + (hasSelection ? '<button type="button" class="button secondary small" data-ctx-op="delete" title="Delete">\u5220\u9664</button>' : "") + (hasNodes ? '<button type="button" class="button secondary small" data-ctx-op="select-all" title="Ctrl+A">\u5168\u9009</button>' : "") + '<button type="button" class="button secondary small" data-ctx-op="comment" title="C">\u6DFB\u52A0\u6CE8\u91CA</button><button type="button" class="button secondary small" data-ctx-op="layout" title="Ctrl+Shift+L">\u6574\u7406\u5E03\u5C40</button></div><input id="ctx-search" placeholder="\u641C\u7D22\u5E76\u6DFB\u52A0\u8282\u70B9\u2026" autocomplete="off"><div class="context-menu-list"></div>';
      renderContextList("");
      positionCanvasMenu(menu, x, y);
      $("ctx-search")?.focus();
    }
    $("context-menu").addEventListener("input", (event) => {
      if (event.target.id === "ctx-search") renderContextList(event.target.value);
    });
    $("context-menu").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target.id === "ctx-search") {
        event.preventDefault();
        $("context-menu").querySelector("[data-ctx-add]")?.click();
      } else if (event.key === "Escape") {
        closeContextMenu();
      }
    });
    $("context-menu").addEventListener("click", (event) => {
      const addBtn = event.target.closest("[data-ctx-add]");
      if (addBtn) {
        const key = addBtn.dataset.ctxAdd;
        closeContextMenu();
        addNode(key, contextWorld);
        return;
      }
      const op = event.target.closest("[data-ctx-op]")?.dataset.ctxOp;
      if (!op) return;
      closeContextMenu();
      if (op === "layout") runAutoLayout();
      else if (op === "comment") addCommentBox();
      else if (op === "collapse") collapseSelection();
      else if (op === "copy") copySelected();
      else if (op === "cut") cutSelected();
      else if (op === "duplicate") duplicateSelected();
      else if (op === "paste") pasteClipboard(contextWorld);
      else if (op === "delete") deleteSelection();
      else if (op === "select-all") selectAll();
    });
    function addNode(typeId, point, origin, pinId, config, name) {
      if (store.activeSubgraph && typeId === "flow.start") {
        store.toast("\u5B50\u84DD\u56FE\u5185\u8BF7\u4F7F\u7528\u300C\u5B50\u84DD\u56FE\u8F93\u5165\u300D\u4F5C\u4E3A\u5165\u53E3\uFF0C\u65E0\u9700\u300C\u5F00\u59CB\u300D\u8282\u70B9");
        return;
      }
      const before = store.snapshotDoc();
      const node = store.graphNode(crypto.randomUUID(), typeId, snapCoord(point.x), snapCoord(point.y), config, name);
      store.graph.nodes.push(node);
      if (origin) {
        const other = { nodeId: node.id, pinId, side: origin.side === "in" ? "out" : "in" };
        const plan = planConnections([{ edge: edgeBetween(origin, other) }]);
        if (plan.error) {
          store.graph.nodes.pop();
          store.toast(plan.error);
          return;
        }
        store.graph.edges = plan.edges;
      }
      store.checkpoint(before);
      store.setSelection([node.id]);
      store.selectedVariable = null;
      store.selectedSubgraph = null;
      store.selectedEdge = -1;
      store.inspectorTab = "properties";
      document.body.classList.remove("library-open");
      store.saveGraph();
      callbacks.render();
    }
    function addVariableNode(variable, mode, point) {
      if (!variable) return;
      const config = { variableId: variable.id };
      if (mode === "set") config.value = structuredClone(variable.defaultValue);
      addNode("data.variable." + mode, point, null, null, config);
    }
    function addSubgraphCall(sgId, point = centerPoint()) {
      const sg = store.getSubgraph(sgId);
      if (!sg) return false;
      if (wouldCreateCycle(store.doc, store.activeSubgraph?.id ?? null, sg.id)) {
        store.toast("\u4E0D\u80FD\u9012\u5F52\u8C03\u7528\u5F53\u524D\u5B50\u84DD\u56FE\u6216\u5176\u7956\u5148\u5B50\u84DD\u56FE");
        return false;
      }
      addNode("flow.subgraph", point, null, null, { subgraphId: sg.id }, sg.name);
      return true;
    }
    function collapseSelection() {
      const ids = selectedNodeIds();
      if (!ids.length) {
        store.toast("\u8BF7\u5148\u6846\u9009\u6216\u9009\u4E2D\u81F3\u5C11 1 \u4E2A\u8282\u70B9");
        return false;
      }
      const before = store.snapshotDoc();
      try {
        const { subgraph, callNode } = collapseNodesToSubgraph(
          store.doc,
          store.graph,
          store.activeSubgraph,
          ids,
          store.registry,
          portsSdk
        );
        store.checkpoint(before);
        store.setSelection([callNode.id]);
        store.selectedVariable = null;
        store.selectedSubgraph = null;
        store.selectedEdge = -1;
        store.inspectorTab = "properties";
        resetConnection();
        store.saveGraph();
        callbacks.render();
        store.toast("\u5DF2\u6298\u53E0 " + ids.length + " \u4E2A\u8282\u70B9\u4E3A\u5B50\u84DD\u56FE\u300C" + subgraph.name + "\u300D\uFF08\u53CC\u51FB\u8FDB\u5165\u7F16\u8F91\uFF09");
        return true;
      } catch (error) {
        store.toast(error.message);
        return false;
      }
    }
    function disconnect(edges) {
      if (!edges.length) return;
      store.checkpoint();
      store.graph.edges = store.graph.edges.filter((edge) => !edges.includes(edge));
      store.selectedEdge = -1;
      resetConnection();
      store.saveGraph();
      callbacks.render();
    }
    function toggleBreakpoint(nodeId) {
      const node = store.getNode(nodeId);
      if (!node) return;
      const spec = store.specOf(node);
      if (!spec || spec.missing || spec.entry || spec.mode === "pure") {
        store.toast("\u4EC5\u652F\u6301\u5728\u975E\u300C\u5F00\u59CB\u300D\u7684\u6267\u884C\u8282\u70B9\u4E0A\u8BBE\u7F6E\u65AD\u70B9");
        return;
      }
      store.checkpoint();
      if (node.breakpoint) delete node.breakpoint;
      else node.breakpoint = true;
      store.saveGraph();
      callbacks.render();
      store.toast(node.breakpoint ? "\u5DF2\u8BBE\u7F6E\u8282\u70B9\u65AD\u70B9 \xB7 \u6267\u884C\u5230\u8FBE\u524D\u5C06\u4E2D\u65AD\u6838\u67E5" : "\u5DF2\u53D6\u6D88\u8282\u70B9\u65AD\u70B9");
    }
    function runAutoLayout() {
      if (!store.graph.nodes.length || !window.blueprintLayout) return;
      const sizes = measureNodeSizes();
      const partial = store.selectedNodes.size >= 2;
      const { positions } = window.blueprintLayout.autoLayout(store.graph, registry, {
        selectedIds: partial ? store.selectedNodes : null,
        sizes
      });
      if (!positions.size) return;
      store.checkpoint();
      for (const node of store.graph.nodes) {
        const next = positions.get(node.id);
        if (next) {
          node.x = next.x;
          node.y = next.y;
        }
      }
      store.saveGraph();
      callbacks.render();
      if (!partial) fit();
      store.toast(partial ? "\u5DF2\u6574\u7406\u9009\u4E2D\u8282\u70B9\u5E03\u5C40\uFF08\u53EF Ctrl+Z \u64A4\u9500\uFF09" : "\u5DF2\u4E00\u952E\u6574\u7406\u5168\u56FE\u5E03\u5C40\uFF08\u53EF Ctrl+Z \u64A4\u9500\uFF09");
    }
    function addCommentBox() {
      const selectedList = [...store.selectedNodes].map(store.getNode).filter(Boolean);
      const sizes = measureNodeSizes();
      let box;
      if (selectedList.length) {
        const left = Math.min(...selectedList.map((n) => n.x)) - 26;
        const top = Math.min(...selectedList.map((n) => n.y)) - 48;
        const right = Math.max(...selectedList.map((n) => n.x + (sizes.get(n.id)?.width ?? store.specOf(n).width))) + 26;
        const bottom = Math.max(...selectedList.map((n) => n.y + (sizes.get(n.id)?.height ?? 140))) + 26;
        box = { x: snapCoord(left), y: snapCoord(top), width: Math.max(220, snapCoord(right - left)), height: Math.max(140, snapCoord(bottom - top)) };
      } else {
        const pt = centerPoint();
        box = { x: pt.x - 160, y: pt.y - 90, width: 340, height: 220 };
      }
      store.checkpoint();
      store.graph.comments ??= [];
      store.graph.comments.push({ id: crypto.randomUUID(), title: "\u529F\u80FD\u5206\u7EC4", ...box });
      store.saveGraph();
      renderComments();
      store.toast("\u5DF2\u6DFB\u52A0\u6CE8\u91CA\u5206\u7EC4\u6846 \xB7 \u53CC\u51FB\u6807\u9898\u53EF\u7F16\u8F91");
    }
    let lastPointerWorld = null;
    let pointerInsideViewport = false;
    function selectedNodeIds() {
      return store.selectedNodes.size ? [...store.selectedNodes] : store.selected ? [store.selected] : [];
    }
    function selectAll() {
      const ids = store.graph.nodes.map((n) => n.id);
      if (!ids.length) return false;
      store.setSelection(ids);
      store.selectedVariable = null;
      store.selectedEdge = -1;
      syncSelectionVisuals();
      callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render();
      store.toast("\u5DF2\u5168\u9009 " + ids.length + " \u4E2A\u8282\u70B9");
      return true;
    }
    function captureSubgraph(ids) {
      const nodes = ids.map(store.getNode).filter(Boolean);
      if (!nodes.length) return null;
      const idSet = new Set(nodes.map((n) => n.id));
      const edges = store.graph.edges.filter((e) => idSet.has(e.from.nodeId) && idSet.has(e.to.nodeId));
      return { nodes: structuredClone(nodes), edges: structuredClone(edges) };
    }
    function insertCopiedSubgraph(srcNodes, srcEdges, dx, dy) {
      const idMap = /* @__PURE__ */ new Map();
      const created = srcNodes.map((src) => {
        const nextId = crypto.randomUUID();
        idMap.set(src.id, nextId);
        return { ...structuredClone(src), id: nextId, x: snapCoord(src.x + dx), y: snapCoord(src.y + dy) };
      });
      const createdEdges = srcEdges.map((e) => ({
        from: { nodeId: idMap.get(e.from.nodeId), pinId: e.from.pinId },
        to: { nodeId: idMap.get(e.to.nodeId), pinId: e.to.pinId }
      }));
      store.checkpoint();
      store.graph.nodes.push(...created);
      store.graph.edges.push(...createdEdges);
      store.setSelection(created.map((n) => n.id));
      store.selectedVariable = null;
      store.selectedEdge = -1;
      store.saveGraph();
      callbacks.render();
      return created;
    }
    function copySelected(options = {}) {
      const payload = captureSubgraph(selectedNodeIds());
      if (!payload) return false;
      store.clipboard = { ...payload, pasteCount: 0, lastPasteAnchor: null };
      if (!options.silent) store.toast("\u5DF2\u590D\u5236 " + payload.nodes.length + " \u4E2A\u8282\u70B9");
      return true;
    }
    function isProtectedSubgraphBoundary(node) {
      if (!store.activeSubgraph || !node) return false;
      if (node.typeId === "subgraph.input") return true;
      if (node.typeId === "subgraph.output") {
        const outputs = store.graph.nodes.filter((n) => n.typeId === "subgraph.output");
        return outputs.length <= 1;
      }
      return false;
    }
    function cutSelected() {
      const ids = selectedNodeIds().filter((id) => !isProtectedSubgraphBoundary(store.getNode(id)));
      const payload = captureSubgraph(ids);
      if (!payload) {
        if (selectedNodeIds().length) store.toast("\u4E0D\u80FD\u526A\u5207\u5B50\u84DD\u56FE\u7684\u5165\u53E3/\u51FA\u53E3\u8282\u70B9");
        return false;
      }
      store.clipboard = { ...payload, pasteCount: 0, lastPasteAnchor: null };
      const idSet = new Set(payload.nodes.map((n) => n.id));
      store.checkpoint();
      store.graph.nodes = store.graph.nodes.filter((n) => !idSet.has(n.id));
      store.graph.edges = store.graph.edges.filter((e) => !idSet.has(e.from.nodeId) && !idSet.has(e.to.nodeId));
      store.setSelection([]);
      store.selectedVariable = null;
      store.selectedSubgraph = null;
      store.selectedEdge = -1;
      store.saveGraph();
      callbacks.render();
      store.toast("\u5DF2\u526A\u5207 " + payload.nodes.length + " \u4E2A\u8282\u70B9");
      return true;
    }
    function pasteClipboard(targetWorld) {
      if (!store.clipboard?.nodes?.length) return false;
      const clip = store.clipboard;
      const allowedNodes = clip.nodes.filter((n) => {
        if (store.activeSubgraph) return n.typeId !== "flow.start" && n.typeId !== "subgraph.input" && !wouldCreateCycle(store.doc, store.activeSubgraph.id, n.config?.subgraphId);
        return n.typeId !== "subgraph.input" && n.typeId !== "subgraph.output";
      });
      if (!allowedNodes.length) {
        store.toast("\u526A\u8D34\u677F\u4E2D\u7684\u8282\u70B9\u4E0D\u80FD\u7C98\u8D34\u5230\u5F53\u524D\u5C42\u7EA7");
        return false;
      }
      const allowedIds = new Set(allowedNodes.map((n) => n.id));
      const srcNodes = allowedNodes;
      const srcEdges = clip.edges.filter((e) => allowedIds.has(e.from.nodeId) && allowedIds.has(e.to.nodeId));
      const minX = Math.min(...srcNodes.map((n) => n.x));
      const minY = Math.min(...srcNodes.map((n) => n.y));
      let dx;
      let dy;
      if (targetWorld) {
        dx = snapCoord(targetWorld.x - minX);
        dy = snapCoord(targetWorld.y - minY);
        clip.pasteCount = 1;
        clip.lastPasteAnchor = { x: targetWorld.x, y: targetWorld.y };
      } else if (pointerInsideViewport && lastPointerWorld) {
        const sameSpot = clip.lastPasteAnchor && Math.hypot(lastPointerWorld.x - clip.lastPasteAnchor.x, lastPointerWorld.y - clip.lastPasteAnchor.y) < 16;
        const step = sameSpot ? clip.pasteCount : 0;
        const cascade = step * 30;
        dx = snapCoord(lastPointerWorld.x - minX + cascade);
        dy = snapCoord(lastPointerWorld.y - minY + cascade);
        clip.pasteCount = step + 1;
        clip.lastPasteAnchor = { x: lastPointerWorld.x, y: lastPointerWorld.y };
      } else {
        clip.pasteCount = (clip.pasteCount ?? 0) + 1;
        dx = 40 * clip.pasteCount;
        dy = 40 * clip.pasteCount;
        clip.lastPasteAnchor = null;
      }
      const created = insertCopiedSubgraph(srcNodes, srcEdges, dx, dy);
      store.toast("\u5DF2\u7C98\u8D34 " + created.length + " \u4E2A\u8282\u70B9");
      return true;
    }
    function duplicateSelected() {
      const ids = selectedNodeIds().filter((id) => {
        const n = store.getNode(id);
        return n && n.typeId !== "subgraph.input" && n.typeId !== "subgraph.output";
      });
      const payload = captureSubgraph(ids);
      if (!payload) return false;
      const created = insertCopiedSubgraph(payload.nodes, payload.edges, 40, 40);
      store.toast("\u5DF2\u590D\u5236\u526F\u672C\uFF08" + created.length + " \u4E2A\u8282\u70B9\uFF09");
      return true;
    }
    function deleteSelection() {
      if (store.selectedEdge >= 0) {
        store.checkpoint();
        store.graph.edges.splice(store.selectedEdge, 1);
        store.selectedEdge = -1;
        resetConnection();
        store.saveGraph();
        callbacks.render();
        return;
      }
      const rawIds = selectedNodeIds();
      if (!rawIds.length) return;
      const deletable = rawIds.filter((id) => !isProtectedSubgraphBoundary(store.getNode(id)));
      if (!deletable.length) {
        store.toast("\u4E0D\u80FD\u5220\u9664\u5B50\u84DD\u56FE\u7684\u5165\u53E3/\u51FA\u53E3\u8282\u70B9");
        return;
      }
      const ids = new Set(deletable);
      store.checkpoint();
      store.graph.nodes = store.graph.nodes.filter((node) => !ids.has(node.id));
      store.graph.edges = store.graph.edges.filter(({ from, to }) => !ids.has(from.nodeId) && !ids.has(to.nodeId));
      store.setSelection([]);
      store.selectedEdge = -1;
      resetConnection();
      store.saveGraph();
      callbacks.render();
    }
    function startInlineRename(nodeId) {
      const node = store.getNode(nodeId);
      const span = $("node-" + nodeId)?.querySelector(".node-title > span");
      if (!node || !span || store.specOf(node).variableAccess) return;
      const input = document.createElement("input");
      input.className = "node-title-input";
      input.value = store.nodeName(node);
      span.replaceWith(input);
      input.focus();
      input.select();
      let finished = false;
      const finish = (commit) => {
        if (finished) return;
        finished = true;
        const next = input.value.trim();
        if (commit && next !== store.nodeName(node)) {
          store.checkpoint();
          const spec = store.specOf(node);
          if (spec.subgraphRole === "call") {
            const sg = store.getSubgraph(node.config?.subgraphId);
            if (sg && next) {
              sg.name = next;
              for (const scope of [store.doc, ...store.doc.subgraphs ?? []]) {
                for (const n of scope.nodes ?? []) {
                  if (n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id) n.name = next;
                }
              }
            }
          } else if (next && next !== spec.label) {
            node.name = next;
          } else {
            delete node.name;
          }
          store.saveGraph();
        }
        callbacks.render();
      };
      input.addEventListener("blur", () => finish(true));
      input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(true);
        else if (event.key === "Escape") finish(false);
      });
    }
    function startPinRename(nodeId, side, pinId) {
      const node = store.getNode(nodeId);
      const card = $("node-" + nodeId);
      if (!node || !card) return;
      const span = [...card.querySelectorAll(".pin-label")].find((el) => el.dataset.pinLabelSide === side && el.dataset.pinLabelPin === pinId);
      if (!span) return;
      const port = store.pins(node, side).find((item) => item.id === pinId);
      if (!port) return;
      const input = document.createElement("input");
      input.className = "pin-label-input";
      input.maxLength = 40;
      input.value = port.label;
      input.placeholder = store.defaultPinLabel(node, side, pinId) || port.label;
      span.replaceWith(input);
      input.focus();
      input.select();
      let finished = false;
      const finish = (commit) => {
        if (finished) return;
        finished = true;
        if (commit) {
          const before = store.snapshotDoc();
          if (store.renamePin(node, side, pinId, input.value)) {
            store.checkpoint(before);
            store.saveGraph();
          }
        }
        callbacks.render();
      };
      input.addEventListener("blur", () => finish(true));
      input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(true);
        else if (event.key === "Escape") finish(false);
      });
    }
    function startCommentRename(commentId) {
      const comment = (store.graph.comments ?? []).find((c) => c.id === commentId);
      const span = $("comment-" + commentId)?.querySelector("[data-comment-title]");
      if (!comment || !span) return;
      const input = document.createElement("input");
      input.className = "node-title-input";
      input.value = comment.title || "";
      span.replaceWith(input);
      input.focus();
      input.select();
      let finished = false;
      const finish = (commit) => {
        if (finished) return;
        finished = true;
        if (commit) {
          store.checkpoint();
          comment.title = input.value.trim() || "\u5206\u7EC4\u6CE8\u91CA";
          store.saveGraph();
        }
        renderComments();
      };
      input.addEventListener("blur", () => finish(true));
      input.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(true);
        else if (event.key === "Escape") finish(false);
      });
    }
    function updateWireDrag(event) {
      if (!store.drag.moved) {
        resetConnection();
        viewport.classList.add("wiring");
        renderNodes();
      }
      store.drag.moved = true;
      const point = viewportPoint(event);
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".port");
      const plan = target && evaluateDrop(store.drag.origin, portRef(target), store.drag.moving);
      if (plan?.error) showWireTip(plan.error, "invalid-drop");
      else if (plan) {
        showWireTip(plan.replaced ? "\u677E\u5F00\u4EE5\u66FF\u6362 " + plan.replaced + " \u6761\u5DF2\u6709\u8FDE\u7EBF" : plan.changed ? "\u677E\u5F00\u4EE5" + (store.drag.moving.length ? "\u6539\u63A5" : "\u8FDE\u63A5") : "\u8FDE\u7EBF\u5DF2\u5B58\u5728", "can-drop");
      } else {
        showWireTip(store.drag.moving.length ? "\u62D6\u5230\u517C\u5BB9\u5F15\u811A\u6539\u63A5 \xB7 Esc \u53D6\u6D88" : "\u62D6\u5230\u517C\u5BB9\u5F15\u811A\uFF0C\u6216\u5728\u753B\u5E03\u7A7A\u767D\u5904\u677E\u5F00\u6DFB\u52A0\u8282\u70B9");
      }
      markDropTarget(target, !plan?.error);
      store.pointerWorld = target && !plan?.error ? locatePort(target.dataset.node, target.dataset.pin, target.dataset.side) : screenToWorld(...point);
      drawWires();
    }
    function finishWireDrag(event, gesture) {
      viewport.classList.remove("wiring");
      if (event.type === "pointercancel" || event.type === "lostpointercapture") {
        resetConnection();
        renderNodes();
        return;
      }
      if (!gesture.moved) {
        if (gesture.alt) disconnect(gesture.edge ? [gesture.edge] : store.edgesAt(gesture.origin));
        else if (gesture.edge) {
          store.selectedEdge = store.graph.edges.indexOf(gesture.edge);
          resetConnection();
          renderNodes();
          store.toast("\u8FDE\u7EBF\u5DF2\u9009\u4E2D \xB7 \u62D6\u52A8\u6539\u63A5 \xB7 Delete \u5220\u9664");
        } else clickPort(gesture.origin);
        return;
      }
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      const target = hit?.closest(".port");
      const plan = target ? evaluateDrop(gesture.origin, portRef(target), gesture.moving) : null;
      if (plan && !plan.error) {
        applyConnections(plan);
        return;
      }
      resetConnection();
      renderNodes();
      if (plan?.error) store.toast(plan.error);
      else if (!gesture.moving.length && hit && viewport.contains(hit) && !hit.closest(".node,.wire-hit")) {
        openWireMenu(gesture.origin, ...viewportPoint(event));
      }
    }
    $("wire-menu").addEventListener("click", (event) => {
      const variableChoice = event.target.closest("[data-variable-choice]");
      if (variableChoice && store.wireMenu?.variableId) {
        const variable = store.getVariable(store.wireMenu.variableId);
        const point2 = store.wireMenu.point;
        closeWireMenu();
        addVariableNode(variable, variableChoice.dataset.variableChoice, point2);
        return;
      }
      const choiceButton = event.target.closest("[data-wire-choice]");
      if (!choiceButton || !store.wireMenu) return;
      const { origin, point, choices } = store.wireMenu;
      const choice = choices[Number(choiceButton.dataset.wireChoice)];
      closeWireMenu();
      addNode(choice.key, point, origin, choice.pinId);
    });
    viewport.addEventListener("contextmenu", (event) => {
      if (!event.target.closest("input[data-node-config], textarea[data-node-config]")) event.preventDefault();
    });
    viewport.addEventListener("dblclick", (event) => {
      const pinLabel = event.target.closest(".pin-label");
      if (pinLabel) {
        startPinRename(pinLabel.dataset.pinLabelNode, pinLabel.dataset.pinLabelSide, pinLabel.dataset.pinLabelPin);
        return;
      }
      const head = event.target.closest(".node-head");
      if (head) {
        const card = head.closest("[data-card]");
        const node = card && store.getNode(card.dataset.card);
        if (!node || event.target.closest("[data-view-subgraph]")) return;
        if (store.specOf(node).subgraphRole === "call" && !event.altKey) callbacks.onOpenSubgraph(node);
        else startInlineRename(node.id);
        return;
      }
      const cHead = event.target.closest("[data-comment-drag]");
      if (cHead) startCommentRename(cHead.dataset.commentDrag);
    });
    let spacePan = false;
    let edgePanFrame = 0;
    function setSpacePan(active) {
      if (spacePan === active) return;
      spacePan = active;
      viewport.classList.toggle("space-pan", active);
    }
    function stopEdgePan() {
      if (!edgePanFrame) return;
      cancelAnimationFrame(edgePanFrame);
      edgePanFrame = 0;
    }
    function applyNodeDragPositions(drag) {
      const curWorld = screenToWorld(drag.lastVx, drag.lastVy);
      const wdx = curWorld.x - drag.startWorld.x;
      const wdy = curWorld.y - drag.startWorld.y;
      for (const item of drag.targets) {
        item.node.x = snapCoord(item.baseX + wdx);
        item.node.y = snapCoord(item.baseY + wdy);
        const el = $("node-" + item.node.id);
        if (el) {
          el.style.left = item.node.x + "px";
          el.style.top = item.node.y + "px";
        }
      }
      drawWires();
    }
    function updateMarquee(drag) {
      const anchorScreen = worldToScreen(drag.anchorWorld.x, drag.anchorWorld.y);
      const rawLeft = Math.min(anchorScreen.x, drag.lastVx);
      const rawTop = Math.min(anchorScreen.y, drag.lastVy);
      const rawRight = Math.max(anchorScreen.x, drag.lastVx);
      const rawBottom = Math.max(anchorScreen.y, drag.lastVy);
      const left = Math.max(0, Math.min(viewport.clientWidth, rawLeft));
      const top = Math.max(0, Math.min(viewport.clientHeight, rawTop));
      const right = Math.max(0, Math.min(viewport.clientWidth, rawRight));
      const bottom = Math.max(0, Math.min(viewport.clientHeight, rawBottom));
      const box = $("marquee");
      box.style.left = left + "px";
      box.style.top = top + "px";
      box.style.width = Math.max(0, right - left) + "px";
      box.style.height = Math.max(0, bottom - top) + "px";
      box.dataset.mode = drag.mode;
      box.hidden = false;
      const tl = screenToWorld(rawLeft, rawTop);
      const br = screenToWorld(rawRight, rawBottom);
      const hitIds = store.graph.nodes.filter((n) => {
        const w = drag.sizes.get(n.id)?.width ?? registry[n.typeId]?.width ?? 180;
        const h = drag.sizes.get(n.id)?.height ?? 130;
        return n.x + w >= tl.x && n.x <= br.x && n.y + h >= tl.y && n.y <= br.y;
      }).map((n) => n.id);
      let nextIds;
      if (drag.mode === "add") {
        nextIds = [.../* @__PURE__ */ new Set([...drag.baseSelection, ...hitIds])];
      } else if (drag.mode === "toggle") {
        const next = new Set(drag.baseSelection);
        for (const id of hitIds) {
          if (next.has(id)) next.delete(id);
          else next.add(id);
        }
        nextIds = [...next];
      } else {
        nextIds = hitIds;
      }
      const changed = nextIds.length !== store.selectedNodes.size || nextIds.some((id) => !store.selectedNodes.has(id));
      if (changed) {
        store.setSelection(nextIds);
        store.selectedVariable = null;
        store.selectedEdge = -1;
        syncSelectionVisuals();
      }
    }
    function edgePanVelocity(pos, size) {
      const margin = 38;
      const maxSpeed = 14;
      if (pos < margin) return Math.min(maxSpeed, Math.ceil((margin - pos) / margin * maxSpeed));
      if (pos > size - margin) return -Math.min(maxSpeed, Math.ceil((pos - (size - margin)) / margin * maxSpeed));
      return 0;
    }
    function ensureEdgePan() {
      if (edgePanFrame) return;
      const tick = () => {
        edgePanFrame = 0;
        const drag = store.drag;
        if (!drag || !drag.moved || drag.kind !== "marquee" && drag.kind !== "nodes" && drag.kind !== "wire") return;
        const sx = edgePanVelocity(drag.lastVx, viewport.clientWidth);
        const sy = edgePanVelocity(drag.lastVy, viewport.clientHeight);
        if (!sx && !sy) return;
        store.view.x += sx;
        store.view.y += sy;
        setView();
        if (drag.kind === "marquee") updateMarquee(drag);
        else if (drag.kind === "nodes") applyNodeDragPositions(drag);
        else if (drag.kind === "wire") {
          store.pointerWorld = screenToWorld(drag.lastVx, drag.lastVy);
          drawWires();
        }
        edgePanFrame = requestAnimationFrame(tick);
      };
      edgePanFrame = requestAnimationFrame(tick);
    }
    function cancelActiveMarquee() {
      if (store.drag?.kind !== "marquee") return false;
      const current = store.drag;
      stopEdgePan();
      store.drag = null;
      $("marquee").hidden = true;
      if (viewport.hasPointerCapture(current.pointer)) {
        try {
          viewport.releasePointerCapture(current.pointer);
        } catch {
        }
      }
      store.setSelection([...current.baseSelection]);
      syncSelectionVisuals();
      callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render();
      return true;
    }
    window.addEventListener("keydown", (event) => {
      if (event.code !== "Space" || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target.closest?.("dialog[open]") || event.target.matches?.("input,textarea,select,[contenteditable],button")) return;
      event.preventDefault();
      setSpacePan(true);
    });
    window.addEventListener("keyup", (event) => {
      if (event.code === "Space") setSpacePan(false);
    });
    window.addEventListener("blur", () => {
      setSpacePan(false);
      stopEdgePan();
    });
    viewport.addEventListener("pointerleave", () => {
      pointerInsideViewport = false;
    });
    viewport.addEventListener("pointerdown", (event) => {
      if (store.drag) return;
      if (event.button === 0 && event.target.closest("[data-view-subgraph]")) return;
      if (event.target.closest(".node-title-input, .pin-label-input") || event.button === 2 && event.target.closest("input[data-node-config], textarea[data-node-config]")) return;
      closeWireMenu();
      closeContextMenu();
      const [vx, vy] = viewportPoint(event);
      lastPointerWorld = screenToWorld(vx, vy);
      pointerInsideViewport = true;
      const delComment = event.target.closest("[data-del-comment]");
      if (delComment && event.button === 0) {
        store.checkpoint();
        store.graph.comments = (store.graph.comments ?? []).filter((c) => c.id !== delComment.dataset.delComment);
        store.saveGraph();
        renderComments();
        return;
      }
      if (event.button === 2) {
        const rightClickCardId = event.target.closest("[data-card]")?.dataset.card ?? null;
        store.drag = { kind: "pan", rightClick: true, rightClickCardId, x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y, pointer: event.pointerId };
        viewport.setPointerCapture(event.pointerId);
        return;
      }
      if (event.button === 1 || event.button === 0 && spacePan) {
        store.drag = { kind: "pan", x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y, pointer: event.pointerId };
        viewport.classList.add("panning");
        viewport.setPointerCapture(event.pointerId);
        return;
      }
      if (event.button !== 0) return;
      const resizeHandle = event.target.closest("[data-comment-resize]");
      if (resizeHandle) {
        const comment = (store.graph.comments ?? []).find((c) => c.id === resizeHandle.dataset.commentResize);
        if (!comment) return;
        store.drag = { kind: "comment-resize", comment, before: store.snapshotDoc(), x: event.clientX, y: event.clientY, baseW: comment.width, baseH: comment.height, pointer: event.pointerId };
        viewport.setPointerCapture(event.pointerId);
        return;
      }
      const commentHead = event.target.closest("[data-comment-drag]");
      if (commentHead) {
        if (event.detail >= 2) return;
        const comment = (store.graph.comments ?? []).find((c) => c.id === commentHead.dataset.commentDrag);
        if (!comment) return;
        const insideNodes = store.graph.nodes.filter((n) => n.x >= comment.x - 10 && n.x <= comment.x + comment.width && n.y >= comment.y - 10 && n.y <= comment.y + comment.height).map((n) => ({ node: n, baseX: n.x, baseY: n.y }));
        store.drag = { kind: "comment-move", comment, insideNodes, before: store.snapshotDoc(), x: event.clientX, y: event.clientY, baseX: comment.x, baseY: comment.y, pointer: event.pointerId };
        return;
      }
      const port = event.target.closest(".port");
      const wire = event.target.closest(".wire-hit");
      if (port || wire) {
        const edge = wire ? store.graph.edges[Number(wire.dataset.edge)] : null;
        const origin = port ? portRef(port) : { ...edge.to, side: "in" };
        const moving = edge ? [edge] : event.ctrlKey || event.metaKey ? store.edgesAt(origin) : [];
        store.drag = { kind: "wire", edge, origin, moving, alt: event.altKey, lastVx: vx, lastVy: vy, x: event.clientX, y: event.clientY, pointer: event.pointerId };
        event.preventDefault();
        viewport.setPointerCapture(event.pointerId);
        return;
      }
      const card = event.target.closest("[data-card]");
      if (card) {
        const node = store.getNode(card.dataset.card);
        let collapseToNodeId = null;
        if (event.ctrlKey || event.metaKey) {
          const next = new Set(store.selectedNodes);
          if (next.has(node.id)) next.delete(node.id);
          else next.add(node.id);
          store.setSelection([...next]);
        } else if (event.shiftKey) {
          const next = new Set(store.selectedNodes);
          next.add(node.id);
          store.setSelection([...next]);
        } else if (!store.selectedNodes.has(node.id)) {
          if (store.selected !== node.id && store.inspectorTab !== "progress") store.inspectorTab = "properties";
          store.setSelection([node.id]);
        } else {
          store.selected = node.id;
          if (store.selectedNodes.size > 1) collapseToNodeId = node.id;
        }
        store.selectedVariable = null;
        store.selectedSubgraph = null;
        store.selectedEdge = -1;
        const canDragNode = event.detail < 2 && !event.target.closest("input,textarea,select,button,.port,[data-node-config],[data-view-subgraph]");
        if (canDragNode && store.selectedNodes.has(node.id)) {
          const targets = [...store.selectedNodes].map(store.getNode).filter(Boolean).map((n) => ({ node: n, baseX: n.x, baseY: n.y }));
          store.drag = {
            kind: "nodes",
            targets,
            collapseToNodeId,
            startWorld: screenToWorld(vx, vy),
            lastVx: vx,
            lastVy: vy,
            before: store.snapshotDoc(),
            x: event.clientX,
            y: event.clientY,
            pointer: event.pointerId
          };
        }
        syncSelectionVisuals();
        callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render();
        return;
      }
      if (event.pointerType === "touch") {
        store.drag = { kind: "pan", x: event.clientX, y: event.clientY, baseX: store.view.x, baseY: store.view.y, pointer: event.pointerId };
        viewport.classList.add("panning");
      } else {
        const mode = event.shiftKey ? "add" : event.ctrlKey || event.metaKey ? "toggle" : "replace";
        store.drag = {
          kind: "marquee",
          mode,
          baseSelection: new Set(store.selectedNodes),
          anchorWorld: screenToWorld(vx, vy),
          sizes: measureNodeSizes(),
          lastVx: vx,
          lastVy: vy,
          x: event.clientX,
          y: event.clientY,
          pointer: event.pointerId
        };
      }
      if (store.drag) viewport.setPointerCapture(event.pointerId);
    });
    viewport.addEventListener("pointermove", (event) => {
      const [vx, vy] = viewportPoint(event);
      lastPointerWorld = screenToWorld(vx, vy);
      pointerInsideViewport = true;
      if (store.drag?.kind === "wire") {
        store.drag.lastVx = vx;
        store.drag.lastVy = vy;
        if (store.drag.pointer === event.pointerId && !store.drag.alt && (store.drag.moved || Math.hypot(event.clientX - store.drag.x, event.clientY - store.drag.y) >= 4)) {
          updateWireDrag(event);
          ensureEdgePan();
        }
        return;
      }
      if (store.pendingPort) {
        store.pointerWorld = lastPointerWorld;
        drawWires();
      }
      if (!store.drag) return;
      const dx = event.clientX - store.drag.x;
      const dy = event.clientY - store.drag.y;
      const moveThreshold = store.drag.rightClick ? 6 : 4;
      if (!store.drag.moved && Math.hypot(dx, dy) < moveThreshold) return;
      if (!store.drag.moved && (store.drag.kind === "nodes" || store.drag.kind === "comment-move")) {
        try {
          viewport.setPointerCapture(event.pointerId);
        } catch {
        }
      }
      store.drag.moved = true;
      if (store.drag.kind === "pan") {
        viewport.classList.add("panning");
        store.view.x = store.drag.baseX + dx;
        store.view.y = store.drag.baseY + dy;
        setView();
        return;
      }
      if (store.drag.kind === "marquee") {
        store.drag.lastVx = vx;
        store.drag.lastVy = vy;
        updateMarquee(store.drag);
        ensureEdgePan();
        return;
      }
      if (store.drag.kind === "comment-move") {
        const wdx = snapCoord(dx / store.view.scale);
        const wdy = snapCoord(dy / store.view.scale);
        store.drag.comment.x = store.drag.baseX + wdx;
        store.drag.comment.y = store.drag.baseY + wdy;
        const cel = $("comment-" + store.drag.comment.id);
        if (cel) {
          cel.style.left = store.drag.comment.x + "px";
          cel.style.top = store.drag.comment.y + "px";
        }
        for (const item of store.drag.insideNodes) {
          item.node.x = item.baseX + wdx;
          item.node.y = item.baseY + wdy;
          const nel = $("node-" + item.node.id);
          if (nel) {
            nel.style.left = item.node.x + "px";
            nel.style.top = item.node.y + "px";
          }
        }
        drawWires();
        return;
      }
      if (store.drag.kind === "comment-resize") {
        store.drag.comment.width = Math.max(180, snapCoord(store.drag.baseW + dx / store.view.scale));
        store.drag.comment.height = Math.max(110, snapCoord(store.drag.baseH + dy / store.view.scale));
        const cel = $("comment-" + store.drag.comment.id);
        if (cel) {
          cel.style.width = store.drag.comment.width + "px";
          cel.style.height = store.drag.comment.height + "px";
        }
        return;
      }
      if (store.drag.kind === "nodes") {
        store.drag.lastVx = vx;
        store.drag.lastVy = vy;
        applyNodeDragPositions(store.drag);
        ensureEdgePan();
      }
    });
    function endDrag(event) {
      if (!store.drag) return;
      const current = store.drag;
      stopEdgePan();
      if (current.kind === "wire") {
        if (event.pointerId !== current.pointer) return;
        store.drag = null;
        finishWireDrag(event, current);
        return;
      }
      store.drag = null;
      viewport.classList.remove("panning");
      if (current.kind === "marquee") {
        if (current.moved) {
          updateMarquee(current);
          $("marquee").hidden = true;
          callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render();
        } else {
          $("marquee").hidden = true;
          if (current.mode === "replace") {
            store.selectedEdge = -1;
            store.setSelection([]);
            resetConnection();
            callbacks.render();
          }
        }
        return;
      }
      if (current.kind === "nodes" && !current.moved && current.collapseToNodeId) {
        store.setSelection([current.collapseToNodeId]);
        store.selectedVariable = null;
        store.selectedEdge = -1;
        syncSelectionVisuals();
        callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render();
        return;
      }
      if ((current.kind === "nodes" || current.kind === "comment-move" || current.kind === "comment-resize") && current.moved) {
        store.checkpoint(current.before);
        store.saveGraph();
      } else if (current.kind === "pan" && !current.moved) {
        if (current.rightClick) {
          if (current.rightClickCardId && !store.selectedNodes.has(current.rightClickCardId)) {
            store.setSelection([current.rightClickCardId]);
            store.selectedVariable = null;
            store.selectedEdge = -1;
            syncSelectionVisuals();
            callbacks.onSelectChange ? callbacks.onSelectChange() : callbacks.render();
          }
          openContextMenu(...viewportPoint(event));
        } else {
          store.selectedEdge = -1;
          store.setSelection([]);
          resetConnection();
          callbacks.render();
        }
      }
    }
    viewport.addEventListener("pointerup", endDrag);
    viewport.addEventListener("pointercancel", endDrag);
    viewport.addEventListener("lostpointercapture", endDrag);
    window.addEventListener("pointerup", endDrag);
    viewport.addEventListener("click", (event) => {
      const viewButton = event.target.closest("[data-view-subgraph]");
      if (viewButton) {
        const node = store.getNode(viewButton.closest("[data-card]")?.dataset.card);
        if (node && event.detail <= 1) callbacks.onOpenSubgraph(node);
        return;
      }
      const port = event.target.closest(".port");
      if (port && event.detail === 0) clickPort(portRef(port));
    });
    viewport.addEventListener("wheel", (event) => {
      if (event.target.closest("textarea[data-node-config]")) return;
      event.preventDefault();
      zoomAt(store.view.scale * Math.exp(-event.deltaY * 16e-4), ...viewportPoint(event));
    }, { passive: false });
    const zoomCenter = (factor) => zoomAt(store.view.scale * factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
    $("zoom-in").onclick = () => zoomCenter(1.2);
    $("zoom-out").onclick = () => zoomCenter(1 / 1.2);
    $("fit").onclick = $("zoom-label").onclick = fit;
    let previousWidth = window.innerWidth;
    let resizeTimer;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (previousWidth !== window.innerWidth) {
          if (previousWidth < 580 !== window.innerWidth < 580) {
            store.adaptExampleLayout(store.graph);
            renderNodes();
          }
          fit();
        }
        previousWidth = window.innerWidth;
      }, 120);
    });
    return {
      viewport,
      curve: curve2,
      setView,
      screenToWorld,
      viewportPoint,
      zoomAt,
      fit,
      focusNode,
      centerPoint,
      renderNodes,
      drawWires,
      refreshNodeProgress,
      clearMediaCache: nodeContent.clearMediaCache,
      resetConnection,
      closeWireMenu,
      closeContextMenu,
      openVariableMenu,
      addNode,
      addVariableNode,
      addSubgraphCall,
      collapseSelection,
      renderBreadcrumb,
      planConnections,
      evaluateDrop,
      applyConnections,
      disconnect,
      toggleBreakpoint,
      runAutoLayout,
      addCommentBox,
      selectAll,
      copySelected,
      cutSelected,
      pasteClipboard,
      duplicateSelected,
      deleteSelection,
      cancelActiveMarquee
    };
  }

  // renderer/src/dialogs.js
  var subNodeWidth = 165;
  var subNodeHeader = 46;
  var subPinHeight = 18;
  var subPinY = (index) => subNodeHeader + subPinHeight * (index + 0.5);
  function subNodeHeight(node, showPins) {
    return subNodeHeader + (showPins ? Math.max(node.inputs.length, node.outputs.length) * subPinHeight : 0);
  }
  function curve(start, end) {
    const handle = Math.max(31, Math.abs(end.x - start.x) * 0.44);
    return "M" + start.x + "," + start.y + " C" + (start.x + handle) + "," + start.y + " " + (end.x - handle) + "," + end.y + " " + end.x + "," + end.y;
  }
  function createDialogs(store, callbacks) {
    let subState = null;
    let subPan = null;
    function currentBoundPin(node, internalNodeId, inputName) {
      const bindings = node?.config?.bindings ?? {};
      for (const [pinId, target] of Object.entries(bindings)) {
        if (target?.nodeId === internalNodeId && target?.input === inputName) return pinId;
      }
      return null;
    }
    function applySubViewBox() {
      if (!subState) return;
      const svg = $("subgraph-canvas").querySelector("svg");
      if (!svg) return;
      const { x, y, w, h } = subState.box;
      svg.setAttribute("viewBox", [x, y, w, h].map((n) => n.toFixed(1)).join(" "));
    }
    function renderSubgraphSidebar() {
      const sidebar = $("subgraph-inspector");
      if (!subState) return;
      const { node, view, selectedId } = subState;
      const internal = view.nodes.find((item) => item.id === selectedId);
      const heading = internal ? "<h3>" + escapeHtml(internal.title) + '</h3><p class="type-id">#' + escapeHtml(internal.id) + (internal.classType ? " \xB7 " + escapeHtml(internal.classType) : "") + "</p>" : "";
      if (view.format === "blueprint") {
        if (!internal) {
          sidebar.innerHTML = '<p class="empty">\u8FD9\u4E2A\u5B50\u84DD\u56FE\u6CA1\u6709\u8282\u70B9\u3002</p>';
          return;
        }
        const pins = (label, entries) => entries.length ? '<section class="subgraph-detail"><h4>' + label + "</h4>" + entries.map((pin) => '<div class="subgraph-param-head"><span>' + escapeHtml(pin.name) + "</span>" + store.tag(pin.suggestedType) + "</div>").join("") + "</section>" : "";
        const parameters = internal.parameters.map(({ name, value }) => '<div class="subgraph-param"><strong>' + escapeHtml(name) + "</strong><code>" + escapeHtml(typeof value === "string" ? value : JSON.stringify(value, null, 2)) + "</code></div>").join("");
        sidebar.innerHTML = heading + pins("\u8F93\u5165\u5F15\u811A", internal.inputs) + pins("\u8F93\u51FA\u5F15\u811A", internal.outputs) + (parameters ? '<section class="subgraph-detail"><h4>\u53C2\u6570</h4>' + parameters + "</section>" : "");
        return;
      }
      if (!internal) {
        sidebar.innerHTML = '<p class="empty">\u70B9\u51FB\u5DE6\u4FA7\u5B50\u56FE\u4E2D\u7684\u8282\u70B9\uFF0C\u67E5\u770B\u5176\u5185\u90E8\u53C2\u6570' + (view.bindable ? "\u5E76\u4E00\u952E\u7ED1\u5B9A\u4E3A\u5916\u5C42\u84DD\u56FE\u7684\u8F93\u5165\u5F15\u811A\u3002" : "\u3002") + "</p>" + (!view.bindable ? '<p class="hint">\u5F53\u524D\u4E3A\u7F16\u8F91\u5668\u683C\u5F0F\u5B50\u56FE\uFF08\u53EA\u8BFB\u9884\u89C8\uFF09\u3002\u5982\u9700\u7ED1\u5B9A\u53C2\u6570\u5E76\u63D0\u4EA4\u6267\u884C\uFF0C\u8BF7\u4ECE ComfyUI \u5BFC\u51FA API Format JSON\u3002</p>' : "");
        return;
      }
      const inputs = internal.inputs ?? [];
      const bindable = view.bindable && Boolean(node) && Boolean(store.registry[node.typeId]?.dynamicInputs);
      sidebar.innerHTML = heading + '<div style="margin-top:12px">' + (inputs.length ? inputs.map((inp) => {
        const boundPinId = bindable ? currentBoundPin(node, internal.id, inp.name) : null;
        const preview = inp.linked ? "\u6765\u81EA\u5185\u90E8\u8FDE\u7EBF" : JSON.stringify(inp.value);
        return '<div class="subgraph-param"><div class="subgraph-param-head"><strong>' + escapeHtml(inp.name) + "</strong>" + store.tag(inp.suggestedType ?? "Text") + '</div><code title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + "</code>" + (bindable && !inp.linked ? boundPinId ? '<button type="button" class="button secondary small" data-sub-unbind="' + escapeHtml(boundPinId) + '">\u5DF2\u7ED1\u5B9A \xB7 \u89E3\u9664\u5F15\u811A</button>' : '<button type="button" class="button secondary small" data-sub-bind="' + escapeHtml(inp.name) + '" data-sub-type="' + escapeHtml(inp.suggestedType ?? "Text") + '">\u66B4\u9732\u4E3A\u8F93\u5165\u5F15\u811A</button>' : "") + "</div>";
      }).join("") : '<p class="empty">\u6B64\u5185\u90E8\u8282\u70B9\u6CA1\u6709\u53EF\u914D\u7F6E\u53C2\u6570\u3002</p>') + "</div>";
    }
    function renderSubgraphSvg() {
      if (!subState) return;
      const { view, selectedId } = subState;
      const showPins = view.format === "blueprint";
      const byId = new Map(view.nodes.map((node) => [node.id, node]));
      const pinPoint = (node, pinId, side) => {
        const pins = side === "out" ? node.outputs : node.inputs;
        const index = showPins ? pins.findIndex((pin) => pin.id === pinId) : -1;
        return { x: node.x + (side === "out" ? subNodeWidth : 0), y: node.y + (index < 0 ? subNodeHeader / 2 : subPinY(index)) };
      };
      const edges = view.edges.map(({ from, to, fromPin, toPin, type }) => {
        const start = byId.get(from);
        const end = byId.get(to);
        if (!start || !end) return "";
        const kind = type ? " sub-edge-typed " + store.wireClass(type) : "";
        return '<path class="sub-edge' + kind + '" d="' + curve(pinPoint(start, fromPin, "out"), pinPoint(end, toPin, "in")) + '"/>';
      });
      const renderPins = (pins, outgoing) => pins.map((pin, index) => {
        const y2 = subPinY(index);
        const x2 = outgoing ? subNodeWidth : 0;
        const chars = Array.from(pin.name);
        const label = chars.length > 6 ? chars.slice(0, 5).join("") + "\u2026" : pin.name;
        return '<g class="sub-node-pin ' + store.wireClass(pin.suggestedType) + '"><title>' + escapeHtml(pin.name + " \xB7 " + pin.suggestedType) + '</title><circle cx="' + x2 + '" cy="' + y2 + '" r="3"/><text x="' + (outgoing ? x2 - 8 : 8) + '" y="' + (y2 + 4) + '" text-anchor="' + (outgoing ? "end" : "start") + '">' + escapeHtml(label) + "</text></g>";
      }).join("");
      const cards = view.nodes.map((node) => {
        const chars = Array.from(node.title);
        const title = chars.slice(0, 19).join("") + (chars.length > 19 ? "\u2026" : "");
        const selected = node.id === selectedId;
        return '<g class="sub-node-group' + (selected ? " selected" : "") + '" data-sub-node="' + escapeHtml(node.id) + '" transform="translate(' + node.x + " " + node.y + ')"><title>' + escapeHtml(node.title) + '</title><rect class="sub-node" width="' + subNodeWidth + '" height="' + subNodeHeight(node, showPins) + '" rx="9"/><circle class="sub-node-accent" cx="13" cy="23" r="3"/><text x="25" y="28">' + escapeHtml(title) + "</text>" + (showPins ? renderPins(node.inputs, false) + renderPins(node.outputs, true) : "") + "</g>";
      });
      const { x, y, w, h } = subState.box;
      $("subgraph-canvas").innerHTML = '<svg viewBox="' + [x, y, w, h].join(" ") + '" role="img" aria-label="\u5B50\u56FE\u8282\u70B9\u4E0E\u8FDE\u7EBF">' + edges.join("") + cards.join("") + "</svg>";
    }
    function showSubgraph(node, view) {
      if (!view) return;
      const showPins = view.format === "blueprint";
      const bounds = view.nodes.reduce((box, item) => ({
        minX: Math.min(box.minX, item.x),
        minY: Math.min(box.minY, item.y),
        maxX: Math.max(box.maxX, item.x + subNodeWidth),
        maxY: Math.max(box.maxY, item.y + subNodeHeight(item, showPins))
      }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
      const initialBox = view.nodes.length ? {
        x: bounds.minX - 36,
        y: bounds.minY - 28,
        w: Math.max(240, bounds.maxX - bounds.minX + 72),
        h: Math.max(160, bounds.maxY - bounds.minY + 56)
      } : { x: 0, y: 0, w: 240, h: 160 };
      subState = { node, view, initialBox, box: { ...initialBox }, selectedId: view.nodes[0]?.id ?? null };
      $("subgraph-title").textContent = view.title || "\u5B50\u56FE\u9884\u89C8";
      $("subgraph-count").textContent = view.nodes.length + " \u4E2A\u8282\u70B9 \xB7 " + view.edges.length + " \u6761\u8FDE\u7EBF \xB7 " + (showPins ? "\u5185\u5D4C\u5B50\u84DD\u56FE\uFF08\u53EA\u8BFB\uFF09" : view.format === "api" ? "API Format\uFF08\u652F\u6301\u53C2\u6570\u7ED1\u5B9A\uFF09" : "\u7F16\u8F91\u5668\u683C\u5F0F\uFF08\u53EA\u8BFB\uFF09");
      renderSubgraphSvg();
      renderSubgraphSidebar();
      if (!$("subgraph-dialog").open) $("subgraph-dialog").showModal();
    }
    const openEmbeddedSubgraph = store.safe(async (node) => {
      const tab = store.activeTab;
      const id = node.config.subgraphId;
      const view = await store.bridge.inspectNode(node.typeId, { subgraphId: id }, { subgraphs: store.graph.subgraphs });
      if (store.activeTab !== tab || store.getNode(node.id) !== node || node.config.subgraphId !== id) return;
      if (!view) throw new Error("\u627E\u4E0D\u5230\u6B64\u8282\u70B9\u5F15\u7528\u7684\u5B50\u84DD\u56FE");
      showSubgraph(null, view);
    });
    const subCanvas = $("subgraph-canvas");
    subCanvas.addEventListener("pointerdown", (event) => {
      if (!subState || event.button !== 0) return;
      const card = event.target.closest("[data-sub-node]");
      if (card) {
        subState.selectedId = card.dataset.subNode;
        renderSubgraphSvg();
        renderSubgraphSidebar();
        return;
      }
      subPan = { x: event.clientX, y: event.clientY, box: { ...subState.box }, pointer: event.pointerId };
      subCanvas.classList.add("panning");
      subCanvas.setPointerCapture(event.pointerId);
    });
    subCanvas.addEventListener("pointermove", (event) => {
      if (!subPan || !subState) return;
      const rect = subCanvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dx = (event.clientX - subPan.x) * (subPan.box.w / rect.width);
      const dy = (event.clientY - subPan.y) * (subPan.box.h / rect.height);
      subState.box.x = subPan.box.x - dx;
      subState.box.y = subPan.box.y - dy;
      applySubViewBox();
    });
    const stopSubPan = () => {
      subPan = null;
      subCanvas.classList.remove("panning");
    };
    subCanvas.addEventListener("pointerup", stopSubPan);
    subCanvas.addEventListener("pointercancel", stopSubPan);
    subCanvas.addEventListener("wheel", (event) => {
      if (!subState) return;
      event.preventDefault();
      const factor = Math.exp(event.deltaY * 14e-4);
      const rect = subCanvas.getBoundingClientRect();
      const rx = (event.clientX - rect.left) / Math.max(1, rect.width);
      const ry = (event.clientY - rect.top) / Math.max(1, rect.height);
      const nextW = Math.min(subState.initialBox.w * 4, Math.max(160, subState.box.w * factor));
      const nextH = nextW * (subState.box.h / subState.box.w);
      subState.box.x += (subState.box.w - nextW) * rx;
      subState.box.y += (subState.box.h - nextH) * ry;
      subState.box.w = nextW;
      subState.box.h = nextH;
      applySubViewBox();
    }, { passive: false });
    $("subgraph-reset").onclick = () => {
      if (!subState) return;
      subState.box = { ...subState.initialBox };
      applySubViewBox();
    };
    $("close-subgraph").onclick = () => $("subgraph-dialog").close();
    $("subgraph-inspector").addEventListener("click", (event) => {
      if (!subState?.node) return;
      const bindBtn = event.target.closest("[data-sub-bind]");
      const unbindBtn = event.target.closest("[data-sub-unbind]");
      const node = store.getNode(subState.node.id);
      if (!node) return;
      if (bindBtn) {
        const internal = subState.view.nodes.find((item) => item.id === subState.selectedId);
        if (!internal) return;
        const inputName = bindBtn.dataset.subBind;
        const pinType = bindBtn.dataset.subType || "Text";
        const pinId = "bind-" + crypto.randomUUID().slice(0, 8);
        store.checkpoint();
        node.custom.push(store.pin(pinId, internal.title + "." + inputName, pinType, false));
        node.config.bindings = { ...node.config.bindings ?? {}, [pinId]: { nodeId: internal.id, input: inputName } };
        store.saveGraph();
        callbacks.render();
        renderSubgraphSidebar();
        store.toast("\u5DF2\u5C06 #" + internal.id + "." + inputName + " \u7ED1\u5B9A\u4E3A\u8F93\u5165\u5F15\u811A");
      } else if (unbindBtn) {
        const pinId = unbindBtn.dataset.subUnbind;
        store.checkpoint();
        node.custom = node.custom.filter((port) => port.id !== pinId);
        store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== pinId);
        if (node.config.bindings) {
          const next = { ...node.config.bindings };
          delete next[pinId];
          node.config.bindings = next;
        }
        delete node.config[pinId];
        store.saveGraph();
        callbacks.render();
        renderSubgraphSidebar();
        store.toast("\u5DF2\u89E3\u9664\u5B50\u56FE\u53C2\u6570\u7ED1\u5B9A");
      }
    });
    function keyBadgeHtml(hasStored, hasEnv) {
      const ok = hasStored || hasEnv;
      const text = hasStored ? "\u5DF2\u4FDD\u5B58\u5BC6\u94A5" : hasEnv ? "\u4F7F\u7528\u73AF\u5883\u53D8\u91CF" : "\u672A\u914D\u7F6E";
      return '<span class="key-badge' + (ok ? " ok" : "") + '">' + text + "</span>";
    }
    let settingsTab = "agents";
    let editingAgentId = null;
    let editingSkillId = null;
    let editingMcpId = null;
    const probeResults = /* @__PURE__ */ new Map();
    function renderProbeHtml(key) {
      const res = probeResults.get(key);
      if (!res) return "";
      const toolsHtml = Array.isArray(res.tools) && res.tools.length ? '<ul class="mcp-tools-list">' + res.tools.map(
        (t) => "<li><code>" + escapeHtml(t.name) + "</code><span>" + escapeHtml(t.description || "") + "</span></li>"
      ).join("") + "</ul>" : "";
      return '<div class="probe-result ' + (res.ok ? "ok" : "fail") + '">' + escapeHtml(res.message) + toolsHtml + "</div>";
    }
    function updateComfyProbe(kind, result, container = $(kind + "-probe")) {
      if (!container?.isConnected) return;
      const key = kind + ":";
      probeResults.set(key, result);
      container.innerHTML = renderProbeHtml(key);
    }
    function providerLabel(id) {
      return store.settingsSnapshot?.providers?.[id]?.label ?? id;
    }
    function renderModelPickerHtml({ selectId, selectName, providerId, authMode, currentValue = "", allowEmpty = true, emptyLabel = "\u8DDF\u968F\u9ED8\u8BA4\u6A21\u578B" }) {
      const models = store.getProviderModels(providerId, authMode);
      const val = String(currentValue ?? "").trim();
      const inList = models.some((m) => m.id === val);
      const isCustom = Boolean(val) && !inList;
      const options = [];
      if (allowEmpty) {
        options.push('<option value=""' + (!val ? " selected" : "") + ">" + escapeHtml(emptyLabel) + "</option>");
      }
      for (const m of models) {
        options.push('<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + ">" + escapeHtml(m.label || m.id) + "</option>");
      }
      options.push('<option value="__custom__"' + (isCustom ? " selected" : "") + ">\u81EA\u5B9A\u4E49\u6A21\u578B ID\u2026</option>");
      return '<span class="select-wrap"><select id="' + escapeHtml(selectId) + '" name="' + escapeHtml(selectName) + '" data-model-select="' + escapeHtml(selectId) + '">' + options.join("") + "</select>" + icon("chevron") + '</span><input id="' + escapeHtml(selectId) + '-custom" name="' + escapeHtml(selectName) + 'Custom" placeholder="\u8F93\u5165\u81EA\u5B9A\u4E49\u6A21\u578B ID\uFF08\u5982 gpt-6.2-sol\uFF09" value="' + escapeHtml(isCustom ? val : "") + '"' + (isCustom ? "" : " hidden") + ' style="margin-top:6px">';
    }
    function readModelPickerValue(selectId) {
      const sel = $(selectId);
      if (!sel) return "";
      if (sel.value === "__custom__") return $(selectId + "-custom")?.value.trim() ?? "";
      return sel.value.trim();
    }
    function repopulateModelSelect(selectId, providerId, authMode, currentValue, allowEmpty, emptyLabel) {
      const sel = $(selectId);
      const customInput = $(selectId + "-custom");
      if (!sel) return;
      const models = store.getProviderModels(providerId, authMode);
      const val = String(currentValue ?? "").trim();
      const inList = models.some((m) => m.id === val);
      const isCustom = Boolean(val) && !inList;
      const opts = [];
      if (allowEmpty) {
        opts.push('<option value=""' + (!val ? " selected" : "") + ">" + escapeHtml(emptyLabel) + "</option>");
      }
      for (const m of models) {
        opts.push('<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + ">" + escapeHtml(m.label || m.id) + "</option>");
      }
      opts.push('<option value="__custom__"' + (isCustom ? " selected" : "") + ">\u81EA\u5B9A\u4E49\u6A21\u578B ID\u2026</option>");
      sel.innerHTML = opts.join("");
      if (customInput) {
        customInput.hidden = !isCustom;
        if (isCustom) customInput.value = val;
      }
    }
    function renderSettingsTabs() {
      for (const btn of $("settings-tabs").querySelectorAll("[data-settings-tab]")) {
        btn.setAttribute("aria-selected", String(btn.dataset.settingsTab === settingsTab));
      }
    }
    function renderAgentsSettings(s) {
      const editing = editingAgentId ? s.agents.find((a) => a.id === editingAgentId) : null;
      const listHtml = s.agents.length ? '<div class="entity-list">' + s.agents.map(
        (agent) => '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(agent.name) + '</strong><div class="entity-meta"><span class="key-badge ok">' + escapeHtml(providerLabel(agent.provider)) + "</span>" + (agent.model ? "<code>" + escapeHtml(agent.model) + "</code>" : "<span>\u9ED8\u8BA4\u6A21\u578B</span>") + "<span>Skills: " + (agent.skills?.length ?? 0) + "</span><span>MCP: " + (agent.mcpServers?.length ?? 0) + '</span></div></div><div class="entity-card-actions"><button type="button" class="button secondary small" data-edit-agent="' + escapeHtml(agent.id) + '">\u7F16\u8F91</button><button type="button" class="button danger small" data-del-agent="' + escapeHtml(agent.id) + '">\u5220\u9664</button></div></div>'
      ).join("") + "</div>" : '<p class="empty">\u8FD8\u6CA1\u6709 Agent \u914D\u7F6E\uFF0C\u8BF7\u5728\u4E0B\u65B9\u521B\u5EFA\u3002</p>';
      const skillsCheckboxes = s.skills.length ? '<div class="check-grid">' + s.skills.map(
        (skill) => '<label class="check-pill"><input type="checkbox" name="agentSkills" value="' + escapeHtml(skill.id) + '"' + (editing?.skills?.includes(skill.id) ? " checked" : "") + "><span>" + escapeHtml(skill.name) + "</span></label>"
      ).join("") + "</div>" : '<p class="hint">\u5C1A\u672A\u521B\u5EFA Skill\uFF0C\u53EF\u5148\u5728\u300CSkills\u300D\u6807\u7B7E\u9875\u6DFB\u52A0\u3002</p>';
      const mcpCheckboxes = s.mcpServers.length ? '<div class="check-grid">' + s.mcpServers.map(
        (mcp) => '<label class="check-pill"><input type="checkbox" name="agentMcp" value="' + escapeHtml(mcp.id) + '"' + (editing?.mcpServers?.includes(mcp.id) ? " checked" : "") + "><span>" + escapeHtml(mcp.name) + " (" + escapeHtml(mcp.transport) + ")</span></label>"
      ).join("") + "</div>" : '<p class="hint">\u5C1A\u672A\u914D\u7F6E MCP \u670D\u52A1\uFF0C\u53EF\u5148\u5728\u300CMCP \u670D\u52A1\u300D\u6807\u7B7E\u9875\u6DFB\u52A0\u3002</p>';
      return listHtml + '<form id="agent-form" class="entity-form"><h3>' + (editing ? "\u7F16\u8F91 Agent\uFF1A" + escapeHtml(editing.name) : "\u521B\u5EFA\u65B0 Agent\uFF08Codex / Gemini / DeepSeek / Claude / \u81EA\u5B9A\u4E49\uFF09") + '</h3><input type="hidden" name="entityId" value="' + escapeHtml(editing?.id ?? "") + '"><div class="field"><label class="label-line" for="ag-name">Agent \u540D\u79F0</label><input id="ag-name" name="name" required placeholder="\u4F8B\u5982\uFF1ADeepSeek \u4EE3\u7801\u5BA1\u67E5 Agent" value="' + escapeHtml(editing?.name ?? "") + '"></div><div class="field"><label class="label-line" for="ag-provider">\u5E95\u5C42\u6A21\u578B\u670D\u52A1\uFF08Provider\uFF09</label><span class="select-wrap"><select id="ag-provider" name="provider">' + Object.values(s.providers).map((p) => '<option value="' + escapeHtml(p.id) + '"' + ((editing?.provider ?? "codex") === p.id ? " selected" : "") + ">" + escapeHtml(p.label) + "</option>").join("") + "</select>" + icon("chevron") + '</span></div><div class="field"><label class="label-line" for="ag-model">\u6307\u5B9A\u6A21\u578B</label>' + renderModelPickerHtml({
        selectId: "ag-model",
        selectName: "model",
        providerId: editing?.provider ?? "codex",
        currentValue: editing?.model ?? "",
        allowEmpty: true,
        emptyLabel: "\u8DDF\u968F\u8BE5\u670D\u52A1\u9ED8\u8BA4\u6A21\u578B"
      }) + '</div><div class="field"><label class="label-line" for="ag-system">\u7CFB\u7EDF\u63D0\u793A\u8BCD\uFF08System Prompt\uFF09</label><textarea id="ag-system" name="systemPrompt" rows="3" placeholder="\u5B9A\u4E49\u8BE5 Agent \u7684\u89D2\u8272\u4E0E\u884C\u4E3A\u51C6\u5219\u2026">' + escapeHtml(editing?.systemPrompt ?? "") + '</textarea></div><div class="field"><div class="label-line">\u7ED1\u5B9A Skills</div>' + skillsCheckboxes + '</div><div class="field"><div class="label-line">\u7ED1\u5B9A MCP \u670D\u52A1</div>' + mcpCheckboxes + '</div><div class="field"><label class="label-line" for="ag-steps">\u6700\u5927\u5DE5\u5177\u8C03\u7528\u8F6E\u6B21</label><input id="ag-steps" name="maxSteps" type="number" min="1" max="20" value="' + escapeHtml(editing?.maxSteps ?? 8) + '"></div><div class="dialog-actions">' + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-agent">\u53D6\u6D88\u7F16\u8F91</button>' : "") + '<button type="submit" class="button primary small" id="save-agent-btn">' + (editing ? "\u66F4\u65B0 Agent" : "\u521B\u5EFA Agent") + "</button></div></form>";
    }
    function renderSkillsSettings(s) {
      const editing = editingSkillId ? s.skills.find((item) => item.id === editingSkillId) : null;
      const listHtml = s.skills.length ? '<div class="entity-list">' + s.skills.map(
        (skill) => '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(skill.name) + '</strong><div class="entity-meta"><code>' + escapeHtml(skill.id) + "</code>" + (skill.description ? "<span>" + escapeHtml(skill.description) + "</span>" : "") + '</div></div><div class="entity-card-actions"><button type="button" class="button secondary small" data-edit-skill="' + escapeHtml(skill.id) + '">\u7F16\u8F91</button><button type="button" class="button danger small" data-del-skill="' + escapeHtml(skill.id) + '">\u5220\u9664</button></div></div>'
      ).join("") + "</div>" : '<p class="empty">\u5C1A\u672A\u521B\u5EFA Skill\u3002\u684C\u9762/CLI \u4E5F\u4F1A\u81EA\u52A8\u626B\u63CF\u5DE5\u4F5C\u76EE\u5F55\u4E0B\u7684 skills/*/SKILL.md\u3002</p>';
      return listHtml + '<form id="skill-form" class="entity-form"><h3>' + (editing ? "\u7F16\u8F91 Skill\uFF1A" + escapeHtml(editing.name) : "\u65B0\u5EFA Skill\uFF08\u9002\u7528\u4E8E\u5168\u90E8 Agent\uFF09") + '</h3><input type="hidden" name="entityId" value="' + escapeHtml(editing?.id ?? "") + '"><div class="field"><label class="label-line" for="sk-name">Skill \u540D\u79F0</label><input id="sk-name" name="name" required placeholder="\u4F8B\u5982\uFF1A\u4EE3\u7801\u5BA1\u67E5\u89C4\u8303" value="' + escapeHtml(editing?.name ?? "") + '"></div><div class="field"><label class="label-line" for="sk-desc">\u7B80\u4ECB</label><input id="sk-desc" name="description" placeholder="\u4E00\u53E5\u8BDD\u8BF4\u660E\u9002\u7528\u573A\u666F" value="' + escapeHtml(editing?.description ?? "") + '"></div><div class="field"><label class="label-line" for="sk-content">\u6307\u4EE4\u6B63\u6587\uFF08Markdown\uFF09</label><textarea id="sk-content" name="content" rows="5" required placeholder="\u8F93\u5165\u8BE5 Skill \u7684\u6B65\u9AA4\u3001\u89C4\u5219\u548C\u8F93\u51FA\u683C\u5F0F\u8981\u6C42\u2026">' + escapeHtml(editing?.content ?? "") + '</textarea></div><div class="dialog-actions">' + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-skill">\u53D6\u6D88\u7F16\u8F91</button>' : "") + '<button type="submit" class="button primary small" id="save-skill-btn">' + (editing ? "\u66F4\u65B0 Skill" : "\u6DFB\u52A0 Skill") + "</button></div></form>";
    }
    function renderMcpSettings(s) {
      const editing = editingMcpId ? s.mcpServers.find((item) => item.id === editingMcpId) : null;
      const transport = editing?.transport ?? "http";
      const listHtml = s.mcpServers.length ? '<div class="entity-list">' + s.mcpServers.map(
        (mcp) => '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(mcp.name) + '</strong><div class="entity-meta"><span class="key-badge ok">' + escapeHtml(mcp.transport.toUpperCase()) + "</span><code>" + escapeHtml(mcp.transport === "stdio" ? [mcp.command, ...mcp.args ?? []].join(" ") : mcp.url) + "</code>" + (mcp.hasAuthToken ? '<span class="key-badge ok">\u5DF2\u5B58 Token</span>' : "") + "</div>" + renderProbeHtml("mcp:" + mcp.id) + '</div><div class="entity-card-actions"><button type="button" class="button secondary small" data-probe-mcp="' + escapeHtml(mcp.id) + '">\u6D4B\u8BD5 / \u5DE5\u5177</button><button type="button" class="button secondary small" data-edit-mcp="' + escapeHtml(mcp.id) + '">\u7F16\u8F91</button><button type="button" class="button danger small" data-del-mcp="' + escapeHtml(mcp.id) + '">\u5220\u9664</button></div></div>'
      ).join("") + "</div>" : '<p class="empty">\u5C1A\u672A\u914D\u7F6E MCP \u670D\u52A1\u5668\u3002\u652F\u6301 Streamable HTTP MCP\uFF08\u53CC\u7AEF\uFF09\u4E0E\u672C\u5730 Stdio MCP\uFF08\u684C\u9762/CLI\uFF09\u3002</p>';
      return listHtml + '<form id="mcp-form" class="entity-form"><h3>' + (editing ? "\u7F16\u8F91 MCP \u670D\u52A1\uFF1A" + escapeHtml(editing.name) : "\u6DFB\u52A0 MCP \u670D\u52A1\uFF08\u5168\u90E8 Agent \u901A\u7528\uFF09") + '</h3><input type="hidden" name="entityId" value="' + escapeHtml(editing?.id ?? "") + '"><div class="field"><label class="label-line" for="mcp-name">\u670D\u52A1\u540D\u79F0</label><input id="mcp-name" name="name" required placeholder="\u4F8B\u5982\uFF1A\u6587\u4EF6\u7CFB\u7EDF MCP / \u6570\u636E\u5E93 MCP" value="' + escapeHtml(editing?.name ?? "") + '"></div><div class="field"><label class="label-line" for="mcp-transport">\u4F20\u8F93\u65B9\u5F0F</label><span class="select-wrap"><select id="mcp-transport" name="transport"><option value="http"' + (transport === "http" ? " selected" : "") + '>HTTP / Streamable MCP\uFF08\u684C\u9762 + Web\uFF09</option><option value="stdio"' + (transport === "stdio" ? " selected" : "") + '>Stdio \u672C\u5730\u8FDB\u7A0B\uFF08\u4EC5\u684C\u9762 / CLI\uFF09</option></select></span></div><div class="field" data-mcp-kind="http"' + (transport === "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-url">MCP Endpoint URL</label><input id="mcp-url" name="url" placeholder="http://127.0.0.1:3001/mcp" value="' + escapeHtml(editing?.url ?? "") + '"></div><div class="field" data-mcp-kind="http"' + (transport === "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-token"><span>Bearer Token\uFF08\u53EF\u9009\uFF09</span>' + (editing ? keyBadgeHtml(editing.hasAuthToken, false) : "") + '</label><input id="mcp-token" name="authToken" type="password" autocomplete="off" placeholder="\u7559\u7A7A\u8868\u793A\u4FDD\u6301\u5F53\u524D Token"></div><div class="field" data-mcp-kind="stdio"' + (transport !== "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-cmd">\u542F\u52A8\u547D\u4EE4\uFF08Command\uFF09</label><input id="mcp-cmd" name="command" placeholder="\u4F8B\u5982\uFF1Anpx" value="' + escapeHtml(editing?.command ?? "") + '"></div><div class="field" data-mcp-kind="stdio"' + (transport !== "stdio" ? " hidden" : "") + '><label class="label-line" for="mcp-args">\u547D\u4EE4\u53C2\u6570\uFF08\u7A7A\u683C\u5206\u9694\uFF09</label><input id="mcp-args" name="args" placeholder="\u4F8B\u5982\uFF1A-y @modelcontextprotocol/server-filesystem ." value="' + escapeHtml((editing?.args ?? []).join(" ")) + '"></div><div class="dialog-actions">' + (editing ? '<button type="button" class="button secondary small" id="cancel-edit-mcp">\u53D6\u6D88\u7F16\u8F91</button>' : "") + '<button type="submit" class="button primary small" id="save-mcp-btn">' + (editing ? "\u66F4\u65B0 MCP" : "\u6DFB\u52A0 MCP") + "</button></div></form>";
    }
    function renderProvidersSettings(s) {
      const providerBlocks = ["codex", "gemini", "deepseek", "anthropic", "custom"].map((id) => {
        const p = s.providers[id];
        if (id === "codex") {
          const isCli = p.authMode === "codex-cli";
          const sandbox = p.sandbox === "workspace-write" ? "workspace-write" : "read-only";
          return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3><div class="entity-card-actions"><button type="button" class="button secondary small" data-login-codex="1"' + (isCli ? "" : " hidden") + '>\u767B\u5F55 Codex \u8D26\u53F7</button><button type="button" class="button secondary small" data-probe-provider="codex">' + (isCli ? "\u68C0\u6D4B\u767B\u5F55\u72B6\u6001" : "\u6D4B\u8BD5\u8FDE\u63A5") + "</button></div></div>" + renderProbeHtml("provider:codex") + '<div class="field"><label class="label-line" for="set-codex-auth"><span>\u8BA4\u8BC1\u65B9\u5F0F</span><span class="key-badge' + (isCli || p.hasApiKey || p.hasEnvApiKey ? " ok" : "") + '">' + (isCli ? "Codex \u8BA2\u9605\u8BA4\u8BC1" : p.hasApiKey ? "API Key \u5DF2\u4FDD\u5B58" : p.hasEnvApiKey ? "\u73AF\u5883\u53D8\u91CF API Key" : "\u672A\u914D\u7F6E") + '</span></label><span class="select-wrap"><select id="set-codex-auth" name="codexAuthMode"><option value="api-key"' + (!isCli ? " selected" : "") + '>API Key\uFF08\u6309 Token \u8BA1\u8D39 \xB7 \u684C\u9762 + Web\uFF09</option><option value="codex-cli"' + (isCli ? " selected" : "") + '>Codex \u767B\u5F55\u8BA4\u8BC1\uFF08\u4F7F\u7528 ChatGPT / Codex \u8BA2\u9605\u989D\u5EA6 \xB7 \u684C\u9762 / CLI\uFF09</option></select></span></div><div class="field" data-codex-mode="codex-cli"' + (isCli ? "" : " hidden") + '><label class="label-line" for="set-codex-sandbox">Codex \u6267\u884C\u6C99\u76D2\u7B56\u7565</label><span class="select-wrap"><select id="set-codex-sandbox" name="codexSandbox"><option value="read-only"' + (sandbox === "read-only" ? " selected" : "") + '>\u53EA\u8BFB\u5206\u6790\uFF08read-only \xB7 \u63A8\u8350\uFF09</option><option value="workspace-write"' + (sandbox === "workspace-write" ? " selected" : "") + '>\u5141\u8BB8\u5199\u5165\u5DE5\u4F5C\u76EE\u5F55\uFF08workspace-write\uFF09</option></select></span></div><div class="field" data-codex-mode="codex-cli"' + (isCli ? "" : " hidden") + '><label class="label-line" for="set-codex-cli">Codex CLI \u547D\u4EE4\u8DEF\u5F84</label><input id="set-codex-cli" name="codexCliPath" placeholder="codex" value="' + escapeHtml(p.cliPath || "codex") + '"><p class="hint">\u901A\u8FC7\u672C\u673A\u5B98\u65B9 Codex CLI\uFF08codex login / codex exec\uFF09\u8D70 ChatGPT \u8BA2\u9605\u989D\u5EA6\uFF0C\u6267\u884C\u65F6\u81EA\u52A8\u5FFD\u7565\u73AF\u5883\u53D8\u91CF\u4E2D\u7684 API Key \u907F\u514D\u8BEF\u6263\u8D39\u3002</p></div><div class="field" data-codex-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-codex-endpoint">API \u5730\u5740</label><input id="set-codex-endpoint" name="codexEndpoint" value="' + escapeHtml(p.endpoint) + '"></div><div class="field"><label class="label-line" for="set-codex-model"><span>' + (isCli ? "Codex \u6A21\u578B" : "\u9ED8\u8BA4\u6A21\u578B") + '</span><button type="button" class="button secondary small" data-refresh-models="codex">\u5237\u65B0\u6A21\u578B</button></label>' + renderModelPickerHtml({
            selectId: "set-codex-model",
            selectName: "codexModel",
            providerId: "codex",
            authMode: isCli ? "codex-cli" : "api-key",
            currentValue: isCli && p.model === "gpt-4.1-mini" ? "" : p.model,
            allowEmpty: isCli,
            emptyLabel: "\u81EA\u52A8\uFF08\u4F7F\u7528 Codex CLI \u9ED8\u8BA4\u6A21\u578B\uFF09"
          }) + '</div><div class="field" data-codex-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-codex-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label><input id="set-codex-key" name="codexApiKey" type="password" autocomplete="off" placeholder="\u7559\u7A7A\u8868\u793A\u4FDD\u6301\u5F53\u524D\u5BC6\u94A5"><label class="port-multiple-option"><input id="clear-codex-key" type="checkbox">\u6E05\u9664\u5DF2\u4FDD\u5B58\u7684 API Key</label></div></section>';
        }
        if (id === "gemini") {
          const isCli = p.authMode === "antigravity-cli";
          const sandbox = p.sandbox === "workspace-write" ? "workspace-write" : "read-only";
          return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3><div class="entity-card-actions"><button type="button" class="button secondary small" data-login-antigravity="1"' + (isCli ? "" : " hidden") + '>\u767B\u5F55 Antigravity \u8D26\u53F7</button><button type="button" class="button secondary small" data-probe-provider="gemini">' + (isCli ? "\u68C0\u6D4B\u767B\u5F55\u72B6\u6001" : "\u6D4B\u8BD5\u8FDE\u63A5") + "</button></div></div>" + renderProbeHtml("provider:gemini") + '<div class="field"><label class="label-line" for="set-gemini-auth"><span>\u8BA4\u8BC1\u65B9\u5F0F</span><span class="key-badge' + (isCli || p.hasApiKey || p.hasEnvApiKey ? " ok" : "") + '">' + (isCli ? "Antigravity \u8D26\u53F7\u8BA4\u8BC1" : p.hasApiKey ? "API Key \u5DF2\u4FDD\u5B58" : p.hasEnvApiKey ? "\u73AF\u5883\u53D8\u91CF API Key" : "\u672A\u914D\u7F6E") + '</span></label><span class="select-wrap"><select id="set-gemini-auth" name="geminiAuthMode"><option value="api-key"' + (!isCli ? " selected" : "") + '>API Key\uFF08Gemini API \xB7 \u684C\u9762 + Web\uFF09</option><option value="antigravity-cli"' + (isCli ? " selected" : "") + '>Antigravity \u767B\u5F55\u8BA4\u8BC1\uFF08\u4F7F\u7528\u4E2A\u4EBA / AI Pro / Ultra \u989D\u5EA6 \xB7 \u684C\u9762 / CLI\uFF09</option></select></span></div><div class="field" data-gemini-mode="antigravity-cli"' + (isCli ? "" : " hidden") + '><label class="label-line" for="set-gemini-sandbox">Antigravity \u6267\u884C\u6C99\u76D2\u7B56\u7565</label><span class="select-wrap"><select id="set-gemini-sandbox" name="geminiSandbox"><option value="read-only"' + (sandbox === "read-only" ? " selected" : "") + '>\u53EA\u8BFB\u89C4\u5212\uFF08--sandbox --mode=plan \xB7 \u63A8\u8350\uFF09</option><option value="workspace-write"' + (sandbox === "workspace-write" ? " selected" : "") + '>\u5141\u8BB8\u4FEE\u6539\u5DE5\u4F5C\u76EE\u5F55\uFF08--sandbox --mode=accept-edits\uFF09</option></select></span></div><div class="field" data-gemini-mode="antigravity-cli"' + (isCli ? "" : " hidden") + '><label class="label-line" for="set-gemini-cli">Antigravity CLI \u547D\u4EE4\u8DEF\u5F84</label><input id="set-gemini-cli" name="geminiCliPath" placeholder="agy" value="' + escapeHtml(p.cliPath || "agy") + '"><p class="hint">\u901A\u8FC7\u672C\u673A\u5B98\u65B9 Antigravity CLI\uFF08agy / agy -p\uFF09\u8D70\u4E2A\u4EBA Google / Antigravity / AI Pro &amp; Ultra \u989D\u5EA6\uFF0C\u6267\u884C\u65F6\u81EA\u52A8\u5FFD\u7565\u73AF\u5883\u53D8\u91CF\u4E2D\u7684 GEMINI_API_KEY / GOOGLE_API_KEY \u907F\u514D\u8BEF\u6263\u8D39\u3002</p></div><div class="field" data-gemini-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-gemini-endpoint">API \u5730\u5740</label><input id="set-gemini-endpoint" name="geminiEndpoint" value="' + escapeHtml(p.endpoint) + '"></div><div class="field"><label class="label-line" for="set-gemini-model"><span>' + (isCli ? "Antigravity \u6A21\u578B" : "\u9ED8\u8BA4\u6A21\u578B") + '</span><button type="button" class="button secondary small" data-refresh-models="gemini">\u5237\u65B0\u6A21\u578B</button></label>' + renderModelPickerHtml({
            selectId: "set-gemini-model",
            selectName: "geminiModel",
            providerId: "gemini",
            authMode: isCli ? "antigravity-cli" : "api-key",
            currentValue: isCli && p.model === "gemini-2.5-flash" ? "" : p.model,
            allowEmpty: isCli,
            emptyLabel: "\u81EA\u52A8\uFF08\u4F7F\u7528 Antigravity CLI \u9ED8\u8BA4\u6A21\u578B\uFF09"
          }) + '</div><div class="field" data-gemini-mode="api-key"' + (isCli ? " hidden" : "") + '><label class="label-line" for="set-gemini-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label><input id="set-gemini-key" name="geminiApiKey" type="password" autocomplete="off" placeholder="\u7559\u7A7A\u8868\u793A\u4FDD\u6301\u5F53\u524D\u5BC6\u94A5"><label class="port-multiple-option"><input id="clear-gemini-key" type="checkbox">\u6E05\u9664\u5DF2\u4FDD\u5B58\u7684 API Key</label></div></section>';
        }
        return '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">' + escapeHtml(p.label) + '</h3><button type="button" class="button secondary small" data-probe-provider="' + escapeHtml(id) + '">\u6D4B\u8BD5\u8FDE\u63A5</button></div>' + renderProbeHtml("provider:" + id) + '<div class="field"><label class="label-line" for="set-' + id + '-endpoint">API \u5730\u5740</label><input id="set-' + id + '-endpoint" name="' + id + 'Endpoint" value="' + escapeHtml(p.endpoint) + '"></div><div class="field"><label class="label-line" for="set-' + id + '-model"><span>\u9ED8\u8BA4\u6A21\u578B</span><button type="button" class="button secondary small" data-refresh-models="' + escapeHtml(id) + '">\u5237\u65B0\u6A21\u578B</button></label>' + renderModelPickerHtml({
          selectId: "set-" + id + "-model",
          selectName: id + "Model",
          providerId: id,
          authMode: "api-key",
          currentValue: p.model,
          allowEmpty: false
        }) + '</div><div class="field"><label class="label-line" for="set-' + id + '-key"><span>API Key</span>' + keyBadgeHtml(p.hasApiKey, p.hasEnvApiKey) + '</label><input id="set-' + id + '-key" name="' + id + 'ApiKey" type="password" autocomplete="off" placeholder="\u7559\u7A7A\u8868\u793A\u4FDD\u6301\u5F53\u524D\u5BC6\u94A5"><label class="port-multiple-option"><input id="clear-' + id + '-key" type="checkbox">\u6E05\u9664\u5DF2\u4FDD\u5B58\u7684 API Key</label></div></section>';
      }).join("");
      return '<form id="providers-form">' + providerBlocks + '<section class="settings-section"><div class="label-line" style="margin-bottom:10px"><h3 style="margin:0">Comfy \u6267\u884C\u5668</h3><div class="entity-card-actions"><button type="button" class="button secondary small" data-probe-comfy="comfy-local">\u6D4B\u8BD5\u672C\u5730</button><button type="button" class="button secondary small" data-probe-comfy="comfy-cloud">\u6D4B\u8BD5\u4E91\u7AEF</button></div></div><div id="comfy-local-probe" aria-live="polite">' + renderProbeHtml("comfy-local:") + '</div><div id="comfy-cloud-probe" aria-live="polite">' + renderProbeHtml("comfy-cloud:") + '</div><div class="field"><label class="label-line" for="set-comfy-local">\u672C\u5730 GPU \xB7 ComfyUI \u5730\u5740</label><input id="set-comfy-local" name="comfyLocalUrl" value="' + escapeHtml(s.comfy.localUrl) + '"></div><div class="field"><label class="label-line" for="set-comfy-cloud">Comfy Cloud \u5730\u5740</label><input id="set-comfy-cloud" name="comfyCloudUrl" value="' + escapeHtml(s.comfy.cloudUrl) + '" placeholder="' + escapeHtml(s.comfy.defaultCloudUrl) + '"></div><div class="field"><label class="label-line" for="set-comfy-key"><span>Comfy Cloud API Key</span>' + keyBadgeHtml(s.comfy.hasCloudApiKey, s.comfy.hasEnvCloudApiKey) + '</label><input id="set-comfy-key" name="comfyCloudApiKey" type="password" autocomplete="off" placeholder="\u7559\u7A7A\u8868\u793A\u4FDD\u6301\u5F53\u524D\u5BC6\u94A5"><label class="port-multiple-option"><input id="clear-comfy-key" type="checkbox">\u6E05\u9664\u5DF2\u4FDD\u5B58\u7684 Cloud Key</label></div></section><div class="dialog-actions"><button id="save-settings-btn" type="submit" class="button primary">\u4FDD\u5B58\u670D\u52A1\u8BBE\u7F6E</button></div></form>';
    }
    function renderPluginsSettings() {
      const status = store.pluginStatus;
      if (!status) return '<p class="empty">\u6B63\u5728\u8BFB\u53D6\u6269\u5C55\u63D2\u4EF6\u72B6\u6001\u2026</p>';
      const isDesktop = status.platform === "desktop";
      const policy = status.policy ?? { allowExternal: false, trustedIds: [], disabledIds: [] };
      const permLabels = { fs: "\u6587\u4EF6\u7CFB\u7EDF", network: "\u7F51\u7EDC\u8BF7\u6C42", exec: "\u672C\u5730\u547D\u4EE4", ai: "AI \u6A21\u578B", comfy: "Comfy", ui: "\u81EA\u5B9A\u4E49\u9884\u89C8" };
      const statusLabels = {
        loaded: ["\u5DF2\u542F\u7528", "ok"],
        untrusted: ["\u5F85\u4FE1\u4EFB\uFF08\u53D7\u9650\uFF09", "warn"],
        disabled: ["\u5DF2\u7981\u7528", "muted"],
        "incompatible-target": ["\u5F53\u524D\u7AEF\u4E0D\u652F\u6301", "muted"],
        error: ["\u52A0\u8F7D\u5931\u8D25", "fail"]
      };
      const renderPerms = (perms) => perms?.length ? perms.map((p) => '<span class="plugin-perm-badge">' + escapeHtml(permLabels[p] ?? p) + "</span>").join("") : '<span class="plugin-perm-badge none">\u65E0\u989D\u5916\u6743\u9650</span>';
      const externalCards = status.external?.length ? '<div class="entity-list">' + status.external.map((item) => {
        const [stLabel, stCls] = statusLabels[item.status] ?? [item.status, "muted"];
        const isDisabled = policy.disabledIds?.includes(item.id);
        const isTrusted = policy.trustedIds?.includes(item.id);
        const actions = isDesktop ? (item.status === "untrusted" ? '<button type="button" class="button primary small" data-plugin-trust="' + escapeHtml(item.id) + '">\u4FE1\u4EFB\u5E76\u542F\u7528</button>' : "") + (isTrusted && !policy.allowExternal ? '<button type="button" class="button secondary small" data-plugin-untrust="' + escapeHtml(item.id) + '">\u64A4\u9500\u4FE1\u4EFB</button>' : "") + '<button type="button" class="button secondary small" data-plugin-toggle-disable="' + escapeHtml(item.id) + '">' + (isDisabled ? "\u6062\u590D\u542F\u7528" : "\u7981\u7528") + "</button>" : "";
        return '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(item.name) + " <code>v" + escapeHtml(item.version) + '</code></strong><div class="entity-meta"><span class="plugin-status-badge ' + stCls + '">' + escapeHtml(stLabel) + "</span><code>" + escapeHtml(item.id) + "</code>" + (item.namespace ? "<span>\u547D\u540D\u7A7A\u95F4 <code>" + escapeHtml(item.namespace) + ".*</code></span>" : "") + (item.nodeIds?.length ? "<span>" + item.nodeIds.length + " \u4E2A\u8282\u70B9</span>" : "") + "</div>" + (item.description ? '<p class="hint">' + escapeHtml(item.description) + "</p>" : "") + '<div class="entity-meta">' + renderPerms(item.permissions) + (item.repository ? '<span title="' + escapeHtml(item.repository) + '">\u4ED3\u5E93\uFF1A<code>' + escapeHtml(item.repository) + "</code></span>" : "") + "</div>" + (item.error ? '<div class="probe-result fail">' + escapeHtml(item.error) + "</div>" : "") + '</div><div class="entity-card-actions">' + actions + "</div></div>";
      }).join("") + "</div>" : '<p class="empty" style="margin-bottom:14px">' + (isDesktop ? "\u63D2\u4EF6\u76EE\u5F55\u4E2D\u6682\u672A\u53D1\u73B0\u5916\u90E8\u884C\u4E1A\u6269\u5C55\u5305\u3002\u5C06\u5E26 manifest.json \u7684\u6269\u5C55\u653E\u5165\u63D2\u4EF6\u76EE\u5F55\u540E\u70B9\u51FB\u300C\u91CD\u65B0\u626B\u63CF\u300D\u3002" : "\u6D4F\u89C8\u5668\u7248\u51FA\u4E8E\u5B89\u5168\u6C99\u7BB1\u9650\u5236\u4E0D\u76F4\u63A5\u52A0\u8F7D\u672C\u673A JS \u63D2\u4EF6\uFF1B\u5305\u542B\u5916\u90E8\u6269\u5C55\u7684\u84DD\u56FE\u4ECD\u53EF\u5B89\u5168\u6253\u5F00\u67E5\u770B\u5360\u4F4D\u8282\u70B9\uFF0C\u8FD0\u884C\u8BF7\u4F7F\u7528\u684C\u9762\u7248\u6216 CLI\u3002") + "</p>";
      const errorBlocks = status.errors?.length ? '<div class="settings-section"><h3>\u52A0\u8F7D\u5F02\u5E38\u4E0E\u51B2\u7A81\u9694\u79BB</h3>' + status.errors.map(
        (err) => '<div class="probe-result fail"><strong>' + escapeHtml(err.name || err.pluginId || err.dir || "\u672A\u77E5\u63D2\u4EF6") + "</strong>\uFF1A" + escapeHtml(err.message) + "</div>"
      ).join("") + "</div>" : "";
      const coreBuiltin = (status.builtin ?? []).filter((p) => p.tier === "core");
      const officialBuiltin = (status.builtin ?? []).filter((p) => p.tier !== "core");
      const renderBuiltinCards = (list) => '<div class="entity-list">' + list.map(
        (item) => '<div class="entity-card"><div class="entity-card-main"><strong>' + escapeHtml(item.name) + '</strong><div class="entity-meta"><code>' + escapeHtml(item.id) + "</code><span>" + (item.nodeIds?.length ?? 0) + " \u4E2A\u8282\u70B9</span>" + renderPerms(item.permissions) + "</div>" + (item.description ? '<p class="hint">' + escapeHtml(item.description) + "</p>" : "") + "</div></div>"
      ).join("") + "</div>";
      return '<section class="settings-section"><div class="plugin-warning-box"><strong>\u5B89\u5168\u8FB9\u754C\u4E0E\u793E\u533A\u6269\u5C55\u514D\u8D23\u58F0\u660E</strong><p>BP Studio \u6838\u5FC3\u4EC5\u7EF4\u62A4\u5F15\u64CE\u3001SDK \u5951\u7EA6\uFF08<code>v' + escapeHtml(status.sdkVersion || "0.2.0") + "</code>\uFF09\u4E0E\u901A\u7528\u6807\u51C6\u5E93\u3002\u5782\u76F4\u884C\u4E1A\u6269\u5C55\u7531\u5404\u81EA\u4F5C\u8005\u5728\u72EC\u7ACB\u4ED3\u5E93\u7EF4\u62A4\uFF0C\u4E3B\u9879\u76EE\u4E0D\u5BA1\u6838\u884C\u4E1A\u4E1A\u52A1\u903B\u8F91\u3002\u542F\u7528\u672C\u673A\u5916\u90E8\u6269\u5C55\u610F\u5473\u7740\u4FE1\u4EFB\u5176\u4F5C\u8005\u4EE3\u7801\u3002</p></div>" + (isDesktop ? '<div class="plugin-policy-bar"><label class="check-pill"><input type="checkbox" id="plugin-allow-external" data-plugin-allow-external="1"' + (policy.allowExternal ? " checked" : "") + '><span>\u5141\u8BB8\u52A0\u8F7D\u6240\u6709\u5DF2\u5B89\u88C5\u793E\u533A\u6269\u5C55\uFF08\u5173\u95ED\u53D7\u9650\u6A21\u5F0F\uFF09</span></label><div class="entity-card-actions"><button type="button" class="button secondary small" data-plugin-open-dir="1">\u6253\u5F00\u63D2\u4EF6\u76EE\u5F55</button><button type="button" class="button secondary small" data-plugin-reload="1">\u91CD\u65B0\u626B\u63CF\u6269\u5C55</button></div></div>' + (status.pluginDirs?.length ? '<p class="hint" style="margin-top:6px">\u63D2\u4EF6\u626B\u63CF\u8DEF\u5F84\uFF1A<code>' + escapeHtml(status.pluginDirs.join(" ; ")) + "</code></p>" : "") : "") + '</section><section class="settings-section"><h3>\u793E\u533A / \u5916\u90E8\u884C\u4E1A\u6269\u5C55</h3>' + externalCards + "</section>" + errorBlocks + '<section class="settings-section"><h3>\u5B98\u65B9\u793A\u8303\u6269\u5C55\uFF08\u53EF\u72EC\u7ACB\u6F14\u5316\uFF09</h3>' + renderBuiltinCards(officialBuiltin) + '</section><section class="settings-section"><h3>\u5185\u7F6E\u901A\u7528\u6807\u51C6\u5E93</h3>' + renderBuiltinCards(coreBuiltin) + '</section><section class="settings-section"><h3>\u884C\u4E1A\u6269\u5C55\u4E09\u5C42\u63A8\u8350\u8DEF\u5F84</h3><div class="plugin-ladder"><div><strong>L1 \u5B50\u84DD\u56FE\u6A21\u677F\u5305</strong><span>\u4F18\u5148\u7528\u5185\u7F6E\u8282\u70B9 + \u5B50\u84DD\u56FE\u7F16\u6392\u884C\u4E1A\u6D41\u7A0B\uFF0C\u96F6\u4EE3\u7801\u3001\u5168\u7AEF\u901A\u7528\u3001\u6700\u5B89\u5168\u3002</span></div><div><strong>L2 MCP / CLI / HTTP \u6865\u63A5</strong><span>Python / C# / CAD / Revit / ERP \u5DE5\u5177\u63A8\u8350\u5C01\u88C5\u4E3A MCP Server \u6216\u672C\u5730\u547D\u4EE4\u884C\u63A5\u5165\u3002</span></div><div><strong>L3 \u72EC\u7ACB SDK \u63D2\u4EF6\u5305</strong><span>\u4EC5\u5728\u9700\u8981\u81EA\u5B9A\u4E49\u5F15\u811A\u7C7B\u578B\u6216\u6C99\u7BB1\u9884\u89C8\u65F6\u7F16\u5199\u72EC\u7ACB\u63D2\u4EF6\u4ED3\u5E93\uFF0C\u53D1\u5E03\u524D\u8FD0\u884C <code>npm run plugin:verify -- &lt;\u76EE\u5F55&gt;</code> \u81EA\u52A8\u6821\u9A8C\u5951\u7EA6\u3002</span></div></div></section>';
    }
    function renderSettingsBody() {
      const s = store.settingsSnapshot;
      renderSettingsTabs();
      const container = $("settings-content");
      if (settingsTab === "agents") container.innerHTML = renderAgentsSettings(s);
      else if (settingsTab === "skills") container.innerHTML = renderSkillsSettings(s);
      else if (settingsTab === "mcp") container.innerHTML = renderMcpSettings(s);
      else if (settingsTab === "plugins") container.innerHTML = renderPluginsSettings();
      else container.innerHTML = renderProvidersSettings(s);
    }
    async function openSettingsDialog(initialTab = "agents") {
      store.settingsSnapshot = await store.bridge.settings();
      try {
        store.pluginStatus = await store.bridge.plugins?.();
      } catch {
      }
      settingsTab = initialTab;
      editingAgentId = null;
      editingSkillId = null;
      editingMcpId = null;
      const isWeb = store.bridge.platform === "web";
      $("settings-platform-hint").textContent = isWeb ? "Web \u7248\u652F\u6301\u591A\u5382\u5546 API Key\uFF08\u542B Gemini\uFF09\u3001Skills \u4E0E HTTP MCP\uFF08Codex / Antigravity \u8D26\u53F7\u8BA4\u8BC1\u3001Stdio MCP \u4E0E\u672C\u673A\u6269\u5C55\u8BF7\u4F7F\u7528\u684C\u9762\u7248\u6216 CLI\uFF09\u3002" : "\u684C\u9762\u7248\u652F\u6301 Codex / Antigravity \u8D26\u53F7\u989D\u5EA6\u8BA4\u8BC1\u3001\u591A\u5382\u5546 API Key\uFF08\u7CFB\u7EDF\u5BC6\u94A5\u94FE\u52A0\u5BC6\u4FDD\u5B58\uFF09\u3001Stdio MCP \u4E0E\u672C\u673A\u5916\u90E8\u6269\u5C55\u7BA1\u7406\u3002";
      renderSettingsBody();
      $("settings-dialog").showModal();
    }
    $("close-settings").onclick = () => $("settings-dialog").close();
    $("settings-tabs").addEventListener("click", store.safe(async (event) => {
      const tab = event.target.closest("[data-settings-tab]");
      if (!tab) return;
      settingsTab = tab.dataset.settingsTab;
      if (settingsTab === "plugins") {
        store.pluginStatus = await store.bridge.plugins?.();
      }
      renderSettingsBody();
    }));
    function collectProvidersPatch() {
      const providersPatch = {};
      for (const id of ["codex", "gemini", "deepseek", "anthropic", "custom"]) {
        const keyEl = $("set-" + id + "-key");
        const clearEl = $("clear-" + id + "-key");
        const keyInput = keyEl ? keyEl.value.trim() : "";
        const clear = clearEl ? clearEl.checked : false;
        const entry = {
          endpoint: $("set-" + id + "-endpoint")?.value.trim() ?? store.settingsSnapshot.providers[id]?.endpoint ?? "",
          model: readModelPickerValue("set-" + id + "-model"),
          ...clear ? { apiKey: "" } : keyInput ? { apiKey: keyInput } : {}
        };
        if (id === "codex") {
          entry.authMode = $("set-codex-auth")?.value === "codex-cli" ? "codex-cli" : "api-key";
          entry.cliPath = $("set-codex-cli")?.value.trim() || "codex";
          entry.sandbox = $("set-codex-sandbox")?.value === "workspace-write" ? "workspace-write" : "read-only";
        } else if (id === "gemini") {
          entry.authMode = $("set-gemini-auth")?.value === "antigravity-cli" ? "antigravity-cli" : "api-key";
          entry.cliPath = $("set-gemini-cli")?.value.trim() || "agy";
          entry.sandbox = $("set-gemini-sandbox")?.value === "workspace-write" ? "workspace-write" : "read-only";
        }
        providersPatch[id] = entry;
      }
      return providersPatch;
    }
    function collectComfyPatch() {
      const key = $("set-comfy-key").value.trim();
      return {
        localUrl: $("set-comfy-local").value.trim(),
        cloudUrl: $("set-comfy-cloud").value.trim(),
        ...key ? { cloudApiKey: key } : $("clear-comfy-key").checked ? { cloudApiKey: "" } : {}
      };
    }
    $("settings-content").addEventListener("change", (event) => {
      const target = event.target;
      if (target.dataset.modelSelect) {
        const customEl = $(target.dataset.modelSelect + "-custom");
        if (customEl) {
          customEl.hidden = target.value !== "__custom__";
          if (!customEl.hidden) customEl.focus();
        }
      }
      if (target.id === "ag-provider") {
        repopulateModelSelect("ag-model", target.value, void 0, "", true, "\u8DDF\u968F\u8BE5\u670D\u52A1\u9ED8\u8BA4\u6A21\u578B");
      }
      if (target.id === "mcp-transport") {
        const mode = target.value;
        for (const el of $("settings-content").querySelectorAll("[data-mcp-kind]")) {
          el.hidden = el.dataset.mcpKind !== mode;
        }
      }
      if (target.dataset.pluginAllowExternal) {
        store.safe(async () => {
          const res = await store.bridge.updatePluginPolicy?.({ allowExternal: target.checked });
          if (res?.status) store.pluginStatus = res.status;
          if (res?.catalog) {
            store.applyCatalog(res.catalog);
            callbacks.onCatalogChange?.();
          }
          renderSettingsBody();
          store.toast(target.checked ? "\u5DF2\u5141\u8BB8\u52A0\u8F7D\u793E\u533A\u6269\u5C55\u5E76\u91CD\u65B0\u88C5\u914D\u76EE\u5F55" : "\u5DF2\u5F00\u542F\u53D7\u9650\u6A21\u5F0F\uFF0C\u4EC5\u52A0\u8F7D\u5DF2\u5355\u72EC\u4FE1\u4EFB\u7684\u6269\u5C55");
        })();
        return;
      }
      if (target.id === "set-codex-auth") {
        const mode = target.value;
        for (const el of $("settings-content").querySelectorAll("[data-codex-mode]")) {
          el.hidden = el.dataset.codexMode !== mode;
        }
        const loginBtn = $("settings-content").querySelector("[data-login-codex]");
        if (loginBtn) loginBtn.hidden = mode !== "codex-cli";
        const probeBtn = $("settings-content").querySelector('[data-probe-provider="codex"]');
        if (probeBtn) probeBtn.textContent = mode === "codex-cli" ? "\u68C0\u6D4B\u767B\u5F55\u72B6\u6001" : "\u6D4B\u8BD5\u8FDE\u63A5";
        const currentModel = readModelPickerValue("set-codex-model");
        const nextVal = mode === "codex-cli" && currentModel === "gpt-4.1-mini" ? "" : mode === "api-key" && !currentModel ? "gpt-4.1-mini" : currentModel;
        repopulateModelSelect("set-codex-model", "codex", mode, nextVal, mode === "codex-cli", "\u81EA\u52A8\uFF08\u4F7F\u7528 Codex CLI \u9ED8\u8BA4\u6A21\u578B\uFF09");
      }
      if (target.id === "set-gemini-auth") {
        const mode = target.value;
        for (const el of $("settings-content").querySelectorAll("[data-gemini-mode]")) {
          el.hidden = el.dataset.geminiMode !== mode;
        }
        const loginBtn = $("settings-content").querySelector("[data-login-antigravity]");
        if (loginBtn) loginBtn.hidden = mode !== "antigravity-cli";
        const probeBtn = $("settings-content").querySelector('[data-probe-provider="gemini"]');
        if (probeBtn) probeBtn.textContent = mode === "antigravity-cli" ? "\u68C0\u6D4B\u767B\u5F55\u72B6\u6001" : "\u6D4B\u8BD5\u8FDE\u63A5";
        const currentModel = readModelPickerValue("set-gemini-model");
        const nextVal = mode === "antigravity-cli" && currentModel === "gemini-2.5-flash" ? "" : mode === "api-key" && !currentModel ? "gemini-2.5-flash" : currentModel;
        repopulateModelSelect("set-gemini-model", "gemini", mode, nextVal, mode === "antigravity-cli", "\u81EA\u52A8\uFF08\u4F7F\u7528 Antigravity CLI \u9ED8\u8BA4\u6A21\u578B\uFF09");
      }
    });
    $("settings-content").addEventListener("click", store.safe(async (event) => {
      const s = store.settingsSnapshot;
      if (event.target.closest("[data-plugin-open-dir]")) {
        const opened = await store.bridge.openPluginDir?.();
        if (!opened) store.toast("\u5F53\u524D\u5E73\u53F0\u4E0D\u652F\u6301\u6253\u5F00\u672C\u5730\u63D2\u4EF6\u76EE\u5F55");
        return;
      }
      if (event.target.closest("[data-plugin-reload]")) {
        const res = await store.bridge.reloadPlugins?.();
        if (res?.status) store.pluginStatus = res.status;
        if (res?.catalog) {
          store.applyCatalog(res.catalog);
          callbacks.onCatalogChange?.();
        }
        renderSettingsBody();
        store.toast("\u5DF2\u91CD\u65B0\u626B\u63CF\u5E76\u5237\u65B0\u6269\u5C55\u76EE\u5F55");
        return;
      }
      const trustBtn = event.target.closest("[data-plugin-trust]");
      if (trustBtn) {
        const id = trustBtn.dataset.pluginTrust;
        const policy = store.pluginStatus?.policy ?? { trustedIds: [], disabledIds: [] };
        const trustedIds = [.../* @__PURE__ */ new Set([...policy.trustedIds ?? [], id])];
        const disabledIds = (policy.disabledIds ?? []).filter((item) => item !== id);
        const res = await store.bridge.updatePluginPolicy?.({ trustedIds, disabledIds });
        if (res?.status) store.pluginStatus = res.status;
        if (res?.catalog) {
          store.applyCatalog(res.catalog);
          callbacks.onCatalogChange?.();
        }
        renderSettingsBody();
        store.toast("\u5DF2\u4FE1\u4EFB\u5E76\u542F\u7528\u6269\u5C55\uFF1A" + id);
        return;
      }
      const untrustBtn = event.target.closest("[data-plugin-untrust]");
      if (untrustBtn) {
        const id = untrustBtn.dataset.pluginUntrust;
        const policy = store.pluginStatus?.policy ?? { trustedIds: [] };
        const trustedIds = (policy.trustedIds ?? []).filter((item) => item !== id);
        const res = await store.bridge.updatePluginPolicy?.({ trustedIds });
        if (res?.status) store.pluginStatus = res.status;
        if (res?.catalog) {
          store.applyCatalog(res.catalog);
          callbacks.onCatalogChange?.();
        }
        renderSettingsBody();
        store.toast("\u5DF2\u64A4\u9500\u6269\u5C55\u4FE1\u4EFB\uFF1A" + id);
        return;
      }
      const toggleDisableBtn = event.target.closest("[data-plugin-toggle-disable]");
      if (toggleDisableBtn) {
        const id = toggleDisableBtn.dataset.pluginToggleDisable;
        const policy = store.pluginStatus?.policy ?? { disabledIds: [] };
        const current = new Set(policy.disabledIds ?? []);
        const enabling = current.has(id);
        if (enabling) current.delete(id);
        else current.add(id);
        const res = await store.bridge.updatePluginPolicy?.({ disabledIds: [...current] });
        if (res?.status) store.pluginStatus = res.status;
        if (res?.catalog) {
          store.applyCatalog(res.catalog);
          callbacks.onCatalogChange?.();
        }
        renderSettingsBody();
        store.toast((enabling ? "\u5DF2\u6062\u590D\u542F\u7528\u6269\u5C55\uFF1A" : "\u5DF2\u7981\u7528\u6269\u5C55\uFF1A") + id);
        return;
      }
      const refreshModels = event.target.closest("[data-refresh-models]");
      if (refreshModels) {
        const id = refreshModels.dataset.refreshModels;
        const authMode = id === "codex" ? $("set-codex-auth")?.value || s.providers.codex.authMode : id === "gemini" ? $("set-gemini-auth")?.value || s.providers.gemini.authMode : "api-key";
        if ($("providers-form")) {
          const patch = collectProvidersPatch();
          store.settingsSnapshot = await store.bridge.saveSettings({
            ...id === "codex" ? { codex: patch.codex } : {},
            providers: { [id]: patch[id] }
          });
        }
        probeResults.set("provider:" + id, { ok: true, message: "\u6B63\u5728\u83B7\u53D6\u53EF\u7528\u6A21\u578B\u5217\u8868\u2026" });
        renderSettingsBody();
        const res = await store.refreshProviderModels(id, authMode);
        probeResults.set("provider:" + id, { ok: res.ok, message: res.message || "\u5DF2\u52A0\u8F7D " + (res.models?.length ?? 0) + " \u4E2A\u6A21\u578B" });
        renderSettingsBody();
        return;
      }
      const loginCodex = event.target.closest("[data-login-codex]");
      if (loginCodex) {
        const patch = collectProvidersPatch();
        store.settingsSnapshot = await store.bridge.saveSettings({ codex: patch.codex, providers: { codex: patch.codex } });
        probeResults.set("provider:codex", { ok: true, message: "\u6B63\u5728\u6253\u5F00\u6D4F\u89C8\u5668\u8FDB\u884C Codex \u8D26\u53F7\u6388\u6743\uFF0C\u8BF7\u5728\u6D4F\u89C8\u5668\u5B8C\u6210\u767B\u5F55\u2026" });
        renderSettingsBody();
        const res = await store.bridge.loginCodex({ cliPath: patch.codex.cliPath });
        if (res.ok) await store.refreshProviderModels("codex", "codex-cli");
        probeResults.set("provider:codex", res);
        renderSettingsBody();
        store.toast(res.ok ? "Codex \u8BA2\u9605\u8BA4\u8BC1\u6210\u529F" : "Codex \u767B\u5F55\u672A\u5B8C\u6210");
        return;
      }
      const loginAntigravity = event.target.closest("[data-login-antigravity]");
      if (loginAntigravity) {
        const patch = collectProvidersPatch();
        store.settingsSnapshot = await store.bridge.saveSettings({ providers: { gemini: patch.gemini } });
        probeResults.set("provider:gemini", { ok: true, message: "\u6B63\u5728\u542F\u52A8 Antigravity CLI\uFF08agy\uFF09\u8FDB\u884C Google \u8D26\u53F7\u6388\u6743\u2026" });
        renderSettingsBody();
        const res = await store.bridge.loginAntigravity({ cliPath: patch.gemini.cliPath });
        if (res.ok) await store.refreshProviderModels("gemini", "antigravity-cli");
        probeResults.set("provider:gemini", res);
        renderSettingsBody();
        store.toast(res.ok ? "\u5DF2\u542F\u52A8 Antigravity \u8D26\u53F7\u767B\u5F55" : "Antigravity \u767B\u5F55\u672A\u5B8C\u6210");
        return;
      }
      const probeMcp = event.target.closest("[data-probe-mcp]");
      if (probeMcp) {
        const id = probeMcp.dataset.probeMcp;
        probeResults.set("mcp:" + id, { ok: true, message: "\u6B63\u5728\u8FDE\u63A5\u5E76\u63A2\u6D4B MCP \u5DE5\u5177\u5217\u8868\u2026" });
        renderSettingsBody();
        probeResults.set("mcp:" + id, await store.bridge.probeService("mcp", id, store.activeTab.id));
        renderSettingsBody();
        return;
      }
      const probeProv = event.target.closest("[data-probe-provider]");
      if (probeProv) {
        const id = probeProv.dataset.probeProvider;
        if ($("providers-form")) {
          const patch = collectProvidersPatch();
          store.settingsSnapshot = await store.bridge.saveSettings({
            ...id === "codex" ? { codex: patch.codex } : {},
            providers: { [id]: patch[id] }
          });
        }
        const probeMsg = id === "codex" && store.settingsSnapshot.providers.codex.authMode === "codex-cli" ? "\u6B63\u5728\u68C0\u6D4B\u672C\u673A Codex CLI \u767B\u5F55\u72B6\u6001\u2026" : id === "gemini" && store.settingsSnapshot.providers.gemini.authMode === "antigravity-cli" ? "\u6B63\u5728\u68C0\u6D4B\u672C\u673A Antigravity CLI \u767B\u5F55\u72B6\u6001\u2026" : "\u6B63\u5728\u6D4B\u8BD5\u6A21\u578B\u670D\u52A1\u8FDE\u901A\u6027\u2026";
        probeResults.set("provider:" + id, { ok: true, message: probeMsg });
        renderSettingsBody();
        probeResults.set("provider:" + id, await store.bridge.probeService("provider", id, store.activeTab.id));
        renderSettingsBody();
        return;
      }
      const probeComfy = event.target.closest("[data-probe-comfy]");
      if (probeComfy) {
        const kind = probeComfy.dataset.probeComfy;
        const draft = collectComfyPatch();
        const pending = kind === "comfy-cloud" ? draft.cloudUrl !== s.comfy.cloudUrl || Object.hasOwn(draft, "cloudApiKey") : draft.localUrl !== s.comfy.localUrl;
        if (pending) {
          updateComfyProbe(kind, { ok: false, message: "\u8BF7\u5148\u4FDD\u5B58\u670D\u52A1\u8BBE\u7F6E\uFF0C\u518D\u6D4B\u8BD5\u8FDE\u63A5\u3002" });
          return;
        }
        const container = $(kind + "-probe");
        probeComfy.disabled = true;
        updateComfyProbe(kind, { ok: true, message: "\u6B63\u5728\u63A2\u6D4B Comfy \u670D\u52A1\u2026" }, container);
        try {
          const result = await store.bridge.probeService(kind, "", store.activeTab.id);
          updateComfyProbe(kind, result, container);
        } finally {
          probeComfy.disabled = false;
        }
        return;
      }
      const editAgent = event.target.closest("[data-edit-agent]");
      if (editAgent) {
        editingAgentId = editAgent.dataset.editAgent;
        renderSettingsBody();
        return;
      }
      if (event.target.id === "cancel-edit-agent") {
        editingAgentId = null;
        renderSettingsBody();
        return;
      }
      const delAgent = event.target.closest("[data-del-agent]");
      if (delAgent) {
        const next = s.agents.filter((item) => item.id !== delAgent.dataset.delAgent);
        store.settingsSnapshot = await store.bridge.saveSettings({ agents: next });
        if (editingAgentId === delAgent.dataset.delAgent) editingAgentId = null;
        renderSettingsBody();
        callbacks.render();
        store.toast("\u5DF2\u5220\u9664 Agent");
        return;
      }
      const editSkill = event.target.closest("[data-edit-skill]");
      if (editSkill) {
        editingSkillId = editSkill.dataset.editSkill;
        renderSettingsBody();
        return;
      }
      if (event.target.id === "cancel-edit-skill") {
        editingSkillId = null;
        renderSettingsBody();
        return;
      }
      const delSkill = event.target.closest("[data-del-skill]");
      if (delSkill) {
        const next = s.skills.filter((item) => item.id !== delSkill.dataset.delSkill);
        store.settingsSnapshot = await store.bridge.saveSettings({ skills: next });
        if (editingSkillId === delSkill.dataset.delSkill) editingSkillId = null;
        renderSettingsBody();
        callbacks.render();
        store.toast("\u5DF2\u5220\u9664 Skill");
        return;
      }
      const editMcp = event.target.closest("[data-edit-mcp]");
      if (editMcp) {
        editingMcpId = editMcp.dataset.editMcp;
        renderSettingsBody();
        return;
      }
      if (event.target.id === "cancel-edit-mcp") {
        editingMcpId = null;
        renderSettingsBody();
        return;
      }
      const delMcp = event.target.closest("[data-del-mcp]");
      if (delMcp) {
        const next = s.mcpServers.filter((item) => item.id !== delMcp.dataset.delMcp);
        store.settingsSnapshot = await store.bridge.saveSettings({ mcpServers: next });
        if (editingMcpId === delMcp.dataset.delMcp) editingMcpId = null;
        renderSettingsBody();
        callbacks.render();
        store.toast("\u5DF2\u5220\u9664 MCP \u670D\u52A1");
      }
    }));
    $("settings-content").addEventListener("submit", store.safe(async (event) => {
      event.preventDefault();
      const form = event.target;
      const formId = form.getAttribute("id");
      const s = store.settingsSnapshot;
      if (formId === "agent-form") {
        const data = new FormData(form);
        const id = String(data.get("entityId") || "").trim() || "agent-" + crypto.randomUUID().slice(0, 8);
        const entry = {
          id,
          name: String(data.get("name") || "").trim(),
          provider: String(data.get("provider") || "codex"),
          model: readModelPickerValue("ag-model"),
          systemPrompt: String(data.get("systemPrompt") || ""),
          skills: data.getAll("agentSkills").map(String),
          mcpServers: data.getAll("agentMcp").map(String),
          maxSteps: Number(data.get("maxSteps") || 8)
        };
        const exists = s.agents.some((item) => item.id === id);
        const next = exists ? s.agents.map((item) => item.id === id ? entry : item) : [...s.agents, entry];
        store.settingsSnapshot = await store.bridge.saveSettings({ agents: next });
        editingAgentId = null;
        renderSettingsBody();
        callbacks.render();
        store.toast(exists ? "Agent \u5DF2\u66F4\u65B0" : "\u5DF2\u521B\u5EFA Agent\uFF1A" + entry.name);
        return;
      }
      if (formId === "skill-form") {
        const data = new FormData(form);
        const id = String(data.get("entityId") || "").trim() || "skill-" + crypto.randomUUID().slice(0, 8);
        const entry = {
          id,
          name: String(data.get("name") || "").trim(),
          description: String(data.get("description") || "").trim(),
          content: String(data.get("content") || "").trim()
        };
        const exists = s.skills.some((item) => item.id === id);
        const next = exists ? s.skills.map((item) => item.id === id ? entry : item) : [...s.skills, entry];
        store.settingsSnapshot = await store.bridge.saveSettings({ skills: next });
        editingSkillId = null;
        renderSettingsBody();
        callbacks.render();
        store.toast(exists ? "Skill \u5DF2\u66F4\u65B0" : "\u5DF2\u6DFB\u52A0 Skill\uFF1A" + entry.name);
        return;
      }
      if (formId === "mcp-form") {
        const data = new FormData(form);
        const id = String(data.get("entityId") || "").trim() || "mcp-" + crypto.randomUUID().slice(0, 8);
        const token = String(data.get("authToken") || "").trim();
        const entry = {
          id,
          name: String(data.get("name") || "").trim(),
          transport: String(data.get("transport") || "http"),
          url: String(data.get("url") || "").trim(),
          command: String(data.get("command") || "").trim(),
          args: String(data.get("args") || "").trim(),
          ...token ? { authToken: token } : {}
        };
        const exists = s.mcpServers.some((item) => item.id === id);
        const next = exists ? s.mcpServers.map((item) => item.id === id ? entry : item) : [...s.mcpServers, entry];
        store.settingsSnapshot = await store.bridge.saveSettings({ mcpServers: next });
        editingMcpId = null;
        renderSettingsBody();
        callbacks.render();
        store.toast(exists ? "MCP \u670D\u52A1\u5DF2\u66F4\u65B0" : "\u5DF2\u6DFB\u52A0 MCP \u670D\u52A1\uFF1A" + entry.name);
        return;
      }
      if (formId === "providers-form") {
        const comfy = collectComfyPatch();
        if (/[^\x21-\x7e]/.test(comfy.cloudApiKey ?? "")) {
          updateComfyProbe("comfy-cloud", { ok: false, message: "Comfy Cloud API Key \u683C\u5F0F\u6709\u8BEF\uFF0C\u8BF7\u53EA\u7C98\u8D34\u5BC6\u94A5\u672C\u8EAB\u3002" });
          $("set-comfy-key").focus();
          return;
        }
        const providersPatch = collectProvidersPatch();
        const patch = {
          codex: providersPatch.codex,
          providers: providersPatch,
          comfy
        };
        store.settingsSnapshot = await store.bridge.saveSettings(patch);
        probeResults.delete("comfy-local:");
        probeResults.delete("comfy-cloud:");
        renderSettingsBody();
        store.toast("\u670D\u52A1\u8BBE\u7F6E\u5DF2\u4FDD\u5B58");
      }
    }));
    async function askCloseDialog({ heading, message, discardLabel, saveLabel }) {
      const dialog = $("close-tab-dialog");
      if (dialog.open) return "cancel";
      $("close-tab-heading").textContent = heading;
      $("close-tab-message").textContent = message;
      $("close-tab-discard").textContent = discardLabel;
      $("close-tab-save").textContent = saveLabel;
      return new Promise((resolve) => {
        dialog.returnValue = "cancel";
        dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
        dialog.showModal();
      });
    }
    function confirmUnsavedTab(name) {
      return askCloseDialog({
        heading: "\u4FDD\u5B58\u4FEE\u6539\uFF1F",
        message: "\u300C" + name + "\u300D\u6709\u672A\u4FDD\u5B58\u7684\u4FEE\u6539\u3002",
        discardLabel: "\u5173\u95ED\u8349\u7A3F",
        saveLabel: "\u4FDD\u5B58\u5E76\u5173\u95ED"
      });
    }
    function confirmWindowClose(dirtyCount) {
      return askCloseDialog({
        heading: "\u9000\u51FA BP Studio\uFF1F",
        message: "\u5F53\u524D\u6709 " + dirtyCount + " \u4E2A\u6807\u7B7E\u5B58\u5728\u672A\u4FDD\u5B58\u4FEE\u6539\u3002",
        discardLabel: "\u4E0D\u4FDD\u5B58\u9000\u51FA",
        saveLabel: "\u9010\u4E2A\u4FDD\u5B58\u5E76\u9000\u51FA"
      });
    }
    return { showSubgraph, openEmbeddedSubgraph, openSettingsDialog, confirmUnsavedTab, confirmWindowClose };
  }

  // renderer/src/inspector.js
  function createInspector(store, canvas, dialogs, callbacks) {
    const inspector = $("inspector");
    const catalog = $("catalog");
    const { registry, wireTypes, variableTypes, categories, portsSdk } = store;
    function showLibrary(mode) {
      store.libraryTab = mode;
      $("show-nodes").setAttribute("aria-selected", String(mode === "nodes"));
      $("show-variables").setAttribute("aria-selected", String(mode === "variables"));
      $("show-subgraphs")?.setAttribute("aria-selected", String(mode === "subgraphs"));
      $("catalog-search").hidden = $("catalog-hint").hidden = catalog.hidden = mode !== "nodes";
      $("variables-panel").hidden = mode !== "variables";
      if ($("subgraphs-panel")) $("subgraphs-panel").hidden = mode !== "subgraphs";
    }
    function renderCatalog() {
      const search = $("search").value.trim().toLowerCase();
      catalog.innerHTML = categories.map(([category, keys]) => {
        const matching = keys.filter((key) => (registry[key].label + " " + key + " " + category).toLowerCase().includes(search));
        if (!matching.length) return "";
        return "<details open><summary>" + icon("chevron") + escapeHtml(category) + '</summary><div class="catalog-list">' + matching.map((key) => {
          const def = registry[key];
          return '<button type="button" class="catalog-item" data-add="' + escapeHtml(key) + '" draggable="true">' + tile(def) + "<span>" + escapeHtml(def.label) + '</span><span class="add">' + icon("plus") + "</span></button>";
        }).join("") + "</div></details>";
      }).join("") || '<p class="empty">\u6CA1\u6709\u5339\u914D\u7684\u8282\u70B9\u3002</p>';
    }
    function renderVariableList() {
      $("variable-list").innerHTML = (store.graph.variables ?? []).map((variable) => '<button type="button" draggable="true" class="variable-row" data-variable="' + escapeHtml(variable.id) + '" aria-pressed="' + (variable.id === store.selectedVariable) + '"><i class="variable-dot ' + store.wireClass(variable.type) + '"></i><span class="variable-label">' + escapeHtml(variable.name) + "</span>" + store.tag(variable.type) + "</button>").join("") || '<p class="variable-hint">\u8FD8\u6CA1\u6709\u53D8\u91CF\u3002</p>';
      const available = Boolean(store.getVariable(store.selectedVariable));
      $("get-variable").disabled = $("set-variable").disabled = !available;
    }
    function renderSubgraphList() {
      const list = $("subgraph-list");
      if (!list) return;
      const subgraphs = store.doc?.subgraphs ?? [];
      const activeSgId = store.activeSubgraph?.id ?? "";
      list.innerHTML = subgraphs.map((sg) => {
        const inCount = (sg.inputs ?? []).length;
        const outCount = (sg.outputs ?? []).length;
        const isEditing = sg.id === activeSgId;
        return '<button type="button" draggable="true" class="variable-row subgraph-row' + (isEditing ? " active-scope" : "") + '" data-subgraph-item="' + escapeHtml(sg.id) + '" aria-pressed="' + (sg.id === store.selectedSubgraph) + '" title="\u5355\u51FB\u7BA1\u7406\u5F15\u811A\uFF0C\u53CC\u51FB\u8FDB\u5165\u753B\u5E03\u7F16\u8F91\uFF0C\u62D6\u5230\u753B\u5E03\u6DFB\u52A0\u8C03\u7528"><span class="subgraph-badge">' + icon("grid") + '</span><span class="variable-label">' + escapeHtml(sg.name) + '</span><span class="muted subgraph-meta">' + inCount + "\u5165/" + outCount + "\u51FA</span></button>";
      }).join("") || '<p class="variable-hint">\u8FD8\u6CA1\u6709\u5B50\u84DD\u56FE\u3002\u70B9\u53F3\u4E0A\u89D2 + \u65B0\u5EFA\uFF0C\u6216\u5728\u753B\u5E03\u6846\u9009\u8282\u70B9\u6309 Ctrl+G \u6298\u53E0\u3002</p>';
      const available = Boolean(store.getSubgraph(store.selectedSubgraph));
      if ($("call-subgraph")) $("call-subgraph").disabled = !available;
      if ($("enter-subgraph")) $("enter-subgraph").disabled = !available;
    }
    function editVariable(id) {
      store.selectedVariable = id;
      store.selectedSubgraph = null;
      store.setSelection([]);
      store.selectedEdge = -1;
      canvas.resetConnection();
      if (window.matchMedia("(max-width: 970px)").matches) {
        document.body.classList.remove("library-open");
        document.body.classList.add("inspector-open");
      }
      callbacks.render();
    }
    function editSubgraph(id) {
      if (!store.getSubgraph(id)) return;
      store.selectedSubgraph = id;
      store.selectedVariable = null;
      store.setSelection([]);
      store.selectedEdge = -1;
      canvas.resetConnection();
      if (window.matchMedia("(max-width: 970px)").matches) {
        document.body.classList.remove("library-open");
        document.body.classList.add("inspector-open");
      }
      callbacks.render();
    }
    function inputField(key, label, type, value, multiline = false) {
      const field = multiline ? '<textarea id="prop-' + escapeHtml(key) + '" data-config="' + escapeHtml(key) + '" rows="5">' + escapeHtml(value) + "</textarea>" : '<input id="prop-' + escapeHtml(key) + '" data-config="' + escapeHtml(key) + '" data-field-type="' + escapeHtml(type) + '" value="' + escapeHtml(value) + '">';
      return '<div class="field"><label class="label-line" for="prop-' + escapeHtml(key) + '"><span>' + escapeHtml(label) + "</span>" + store.tag(type) + "</label>" + field + "</div>";
    }
    function linkedField(node, key, label, type) {
      const sources = store.edgesAt({ nodeId: node.id, pinId: key, side: "in" }).map(({ from }) => store.getNode(from.nodeId)).filter(Boolean);
      if (!sources.length) return "";
      return '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + "</span>" + store.tag(type) + "</div>" + sources.map((source) => '<div class="connection">' + icon("link") + "<span>\u6765\u81EA " + escapeHtml(store.nodeName(source)) + "</span></div>").join("") + "</div>";
    }
    function renderSubgraphBindings(node) {
      const bindings = node.config.bindings ?? {};
      const entries = Object.entries(bindings).filter(([pinId]) => node.custom.some((port) => port.id === pinId));
      if (!entries.length) return "";
      return '<div class="binding-list">' + entries.map(([pinId, target]) => {
        const port = node.custom.find((item) => item.id === pinId);
        return '<div class="binding-row"><span>' + escapeHtml(port?.label ?? pinId) + " \u2192 <code>#" + escapeHtml(target.nodeId) + "." + escapeHtml(target.input) + '</code></span><button type="button" class="icon-btn" data-remove-port="' + escapeHtml(pinId) + '" title="\u89E3\u9664\u53C2\u6570\u7ED1\u5B9A" aria-label="\u89E3\u9664\u53C2\u6570\u7ED1\u5B9A">' + icon("close") + "</button></div>";
      }).join("") + "</div>";
    }
    function propertyFields(node) {
      const manifest = store.specOf(node);
      if (manifest.missing) {
        const plugin = manifest.missingPlugin;
        const repoHtml = plugin?.repository ? '<div class="missing-plugin-row"><span>\u6765\u6E90\u4ED3\u5E93</span><code title="' + escapeHtml(plugin.repository) + '">' + escapeHtml(plugin.repository) + "</code></div>" : "";
        return '<div class="missing-plugin-card"><strong>\u672A\u5B89\u88C5\u8BE5\u8282\u70B9\u6240\u5C5E\u6269\u5C55</strong><p class="hint">\u5F53\u524D\u753B\u5E03\u5DF2\u4EE5\u5360\u4F4D\u6A21\u5F0F\u4FDD\u7559\u6B64\u8282\u70B9\u3001\u53C2\u6570\u4E0E\u6240\u6709\u8FDE\u7EBF\uFF1B\u5B89\u88C5\u5E76\u4FE1\u4EFB\u5BF9\u5E94\u6269\u5C55\u540E\u5373\u53EF\u6062\u590D\u5B8C\u6574\u7F16\u8F91\u4E0E\u8FD0\u884C\u3002</p><div class="missing-plugin-meta"><div class="missing-plugin-row"><span>\u8282\u70B9\u6807\u8BC6</span><code>' + escapeHtml(node.typeId) + "</code></div>" + (plugin ? '<div class="missing-plugin-row"><span>\u6240\u9700\u6269\u5C55</span><code>' + escapeHtml((plugin.name || plugin.id) + (plugin.version ? " v" + plugin.version : "")) + "</code></div>" : "") + repoHtml + '</div><div style="margin-top:10px"><button type="button" class="button secondary small" data-open-settings="plugins">\u6253\u5F00\u6269\u5C55\u7BA1\u7406</button></div></div><div class="field" style="margin-top:12px"><div class="label-line"><span>\u5DF2\u4FDD\u7559\u7684\u539F\u59CB\u53C2\u6570\uFF08\u53EA\u8BFB\uFF09</span></div><pre class="review-pre">' + escapeHtml(JSON.stringify(node.config ?? {}, null, 2)) + '</pre></div><div class="version-row"><span>\u8282\u70B9\u7248\u672C</span><code>v' + escapeHtml(node.version ?? 1) + "</code></div>";
      }
      const config = { ...manifest.defaults, ...node.config };
      let fields = "";
      if (manifest.subgraphRole === "input" || manifest.subgraphRole === "output") {
        if (store.activeSubgraph) {
          return renderSubgraphSignatureSection(store.activeSubgraph, { compact: true });
        }
      }
      if (manifest.subgraphRole === "call") {
        const subgraphs = store.doc?.subgraphs ?? [];
        const currentId = String(config.subgraphId ?? "");
        const targetSg = store.getSubgraph(currentId);
        const activeScopeId = store.activeSubgraph?.id ?? null;
        fields += '<div class="field"><label class="label-line" for="prop-subgraph-select"><span>\u8C03\u7528\u7684\u5B50\u84DD\u56FE</span></label><span class="select-wrap"><select id="prop-subgraph-select" data-call-subgraph-select="1"><option value="">\u8BF7\u9009\u62E9\u5B50\u84DD\u56FE\u2026</option>' + subgraphs.map((sg) => {
          const cyclic = wouldCreateCycle(store.doc, activeScopeId, sg.id);
          return '<option value="' + escapeHtml(sg.id) + '"' + (sg.id === currentId ? " selected" : "") + (cyclic ? " disabled" : "") + ">" + escapeHtml(sg.name + (cyclic ? "\uFF08\u9012\u5F52\u51B2\u7A81\uFF09" : "")) + "</option>";
        }).join("") + "</select>" + icon("chevron") + "</span></div>";
        if (targetSg) {
          fields += '<div class="workflow-controls" style="margin-bottom:12px"><button type="button" class="button primary small" data-enter-subgraph-id="' + escapeHtml(targetSg.id) + '">\u8FDB\u5165\u7F16\u8F91\u5B50\u84DD\u56FE</button><button type="button" class="button secondary small" data-edit-subgraph-id="' + escapeHtml(targetSg.id) + '">\u7BA1\u7406\u5F15\u811A\u7B7E\u540D</button></div>';
          for (const pin of targetSg.inputs ?? []) {
            const linked = linkedField(node, pin.id, pin.label || pin.id, pin.type);
            if (linked) {
              fields += linked;
            } else if (pin.type === "Boolean") {
              const val = Boolean(config[pin.id] ?? false);
              fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(pin.id) + '"><span>' + escapeHtml(pin.label || pin.id) + "</span>" + store.tag(pin.type) + '</label><span class="select-wrap"><select id="prop-' + escapeHtml(pin.id) + '" data-config="' + escapeHtml(pin.id) + '" data-field-type="Boolean"><option value="false"' + (!val ? " selected" : "") + '>\u4E0D\u6210\u7ACB (false)</option><option value="true"' + (val ? " selected" : "") + ">\u6210\u7ACB (true)</option></select>" + icon("chevron") + "</span></div>";
            } else if (pin.type === "Text" || pin.type === "Number" || pin.type === "Any") {
              fields += inputField(pin.id, pin.label || pin.id, pin.type, config[pin.id] ?? "");
            }
          }
        }
        return fields + '<div class="version-row"><span>\u8282\u70B9\u7248\u672C</span><code>v' + escapeHtml(node.version ?? 1) + "</code></div>";
      }
      const variable = manifest.variableAccess && store.getVariable(node.config.variableId);
      if (variable) {
        fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(variable.name) + "</span>" + store.tag(variable.type) + '</div><button type="button" class="button secondary" data-edit-variable="' + escapeHtml(variable.id) + '">\u7F16\u8F91\u53D8\u91CF</button></div>';
      }
      for (const field of nodeFields(store, node)) {
        const { id, label, type, editor, options, fileTitle } = field;
        const linked = linkedField(node, id, label, type);
        if (linked) {
          fields += linked;
          continue;
        }
        if (editor === "agent-profile") {
          const agents = store.settingsSnapshot?.agents ?? [];
          const selectedId = config[id] ?? "inline";
          fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + '</label><div class="inline-manage-row"><span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-agent-select="' + escapeHtml(id) + '">' + agents.map((agent) => '<option value="' + escapeHtml(agent.id) + '"' + (selectedId === agent.id ? " selected" : "") + ">" + escapeHtml(agent.name + " (" + agent.provider + ")") + "</option>").join("") + '<option value="inline"' + (selectedId === "inline" ? " selected" : "") + ">\u8282\u70B9\u5185\u8054\u914D\u7F6E\u2026</option></select>" + icon("chevron") + '</span><button type="button" class="button secondary small" data-open-settings="agents">\u7BA1\u7406</button></div></div>';
        } else if (editor === "model-select") {
          const profile = config.agentId && config.agentId !== "inline" ? (store.settingsSnapshot?.agents ?? []).find((a) => a.id === config.agentId) : null;
          const providerId = config.agentId === "inline" ? config.provider || "codex" : profile?.provider || "codex";
          const models = store.getProviderModels(providerId);
          const val = String(config[id] ?? "").trim();
          const inList = models.some((m) => m.id === val);
          const isCustom = Boolean(val) && !inList;
          fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '"><span>' + escapeHtml(label) + '</span><button type="button" class="button secondary small" data-refresh-node-models="' + escapeHtml(providerId) + '">\u5237\u65B0</button></label><span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-model-override="' + escapeHtml(id) + '"><option value=""' + (!val ? " selected" : "") + ">\u8DDF\u968F Agent / \u670D\u52A1\u9ED8\u8BA4</option>" + models.map((m) => '<option value="' + escapeHtml(m.id) + '"' + (val === m.id ? " selected" : "") + ">" + escapeHtml(m.label || m.id) + "</option>").join("") + '<option value="__custom__"' + (isCustom ? " selected" : "") + ">\u81EA\u5B9A\u4E49\u6A21\u578B ID\u2026</option></select>" + icon("chevron") + '</span><input id="prop-' + escapeHtml(id) + '-custom" data-config="' + escapeHtml(id) + '" data-field-type="Text" placeholder="\u8F93\u5165\u81EA\u5B9A\u4E49\u6A21\u578B ID\uFF08\u5982 gpt-6.2-sol\uFF09" value="' + escapeHtml(isCustom ? val : "") + '"' + (isCustom ? "" : " hidden") + ' style="margin-top:6px"></div>';
        } else if (editor === "skill-picker") {
          const skills = store.settingsSnapshot?.skills ?? [];
          const active = new Set(Array.isArray(config[id]) ? config[id] : []);
          fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + '</span><button type="button" class="button secondary small" data-open-settings="skills">\u7BA1\u7406 Skills</button></div>' + (skills.length ? '<div class="check-grid">' + skills.map(
            (skill) => '<label class="check-pill"><input type="checkbox" data-array-toggle="' + escapeHtml(id) + '" value="' + escapeHtml(skill.id) + '"' + (active.has(skill.id) ? " checked" : "") + "><span>" + escapeHtml(skill.name) + "</span></label>"
          ).join("") + "</div>" : '<p class="hint">\u6682\u65E0\u53EF\u7528 Skill\uFF0C\u70B9\u53F3\u4FA7\u300C\u7BA1\u7406 Skills\u300D\u6DFB\u52A0\u3002</p>') + "</div>";
        } else if (editor === "mcp-picker") {
          const servers = store.settingsSnapshot?.mcpServers ?? [];
          const active = new Set(Array.isArray(config[id]) ? config[id] : []);
          fields += '<div class="field"><div class="label-line"><span>' + escapeHtml(label) + '</span><button type="button" class="button secondary small" data-open-settings="mcp">\u7BA1\u7406 MCP</button></div>' + (servers.length ? '<div class="check-grid">' + servers.map(
            (server) => '<label class="check-pill"><input type="checkbox" data-array-toggle="' + escapeHtml(id) + '" value="' + escapeHtml(server.id) + '"' + (active.has(server.id) ? " checked" : "") + "><span>" + escapeHtml(server.name) + "</span></label>"
          ).join("") + "</div>" : '<p class="hint">\u6682\u65E0 MCP \u670D\u52A1\uFF0C\u70B9\u53F3\u4FA7\u300C\u7BA1\u7406 MCP\u300D\u6DFB\u52A0\u3002</p>') + "</div>";
        } else if (editor === "subgraph") {
          fields += '<div class="field"><div class="label-line">' + escapeHtml(label) + "</div>" + (config.workflowName ? '<p class="hint">' + escapeHtml(config.workflowName) + "</p>" : "") + '<div class="workflow-controls"><button type="button" class="button secondary" data-subgraph="import" data-subgraph-field="' + escapeHtml(id) + '" data-subgraph-title="' + escapeHtml(fileTitle || "\u5BFC\u5165 JSON") + '">\u5BFC\u5165 JSON</button>' + (config[id] ? '<button type="button" class="button secondary" data-subgraph="view">\u67E5\u770B\u5B50\u56FE / \u7ED1\u5B9A\u53C2\u6570</button>' : "") + "</div>" + renderSubgraphBindings(node) + '<p class="hint">\u53EF\u5728\u5B50\u56FE\u9884\u89C8\u4E2D\u70B9\u51FB\u5185\u90E8\u8282\u70B9\u5C06\u53C2\u6570\u66B4\u9732\u4E3A\u8F93\u5165\u5F15\u811A\uFF1B\u6267\u884C\u5668\u5730\u5740\u8BF7\u5728\u300C\u670D\u52A1\u8BBE\u7F6E\u300D\u914D\u7F6E\u3002</p></div>';
        } else if (editor === "select") {
          fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + '</label><span class="select-wrap"><select id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" data-field-type="' + escapeHtml(type) + '">' + options.map(([value, title]) => '<option value="' + escapeHtml(value) + '"' + (String(config[id]) === String(value) ? " selected" : "") + ">" + escapeHtml(title) + "</option>").join("") + "</select>" + icon("chevron") + "</span></div>";
        } else if (editor === "linked") {
          fields += '<div class="field"><div class="label-line">' + escapeHtml(label) + store.tag(type) + '</div><p class="hint">' + (field.multiple ? "\u53EF\u6309\u987A\u5E8F\u63A5\u5165\u591A\u4E2A\u8F93\u51FA\u3002" : "\u8FDE\u63A5\u753B\u5E03\u4E0A\u7684\u517C\u5BB9\u5F15\u811A\u3002") + "</p></div>";
        } else if (editor === "file") {
          fields += '<div class="field"><label class="label-line" for="prop-' + escapeHtml(id) + '">' + escapeHtml(label) + store.tag(type) + '</label><div class="file-control"><input id="prop-' + escapeHtml(id) + '" data-config="' + escapeHtml(id) + '" value="' + escapeHtml(config[id]) + '"><button type="button" class="button secondary" data-pick-file="' + escapeHtml(id) + '">\u9009\u62E9</button></div></div>';
        } else {
          fields += inputField(id, label, type, config[id], editor === "textarea");
        }
      }
      if (!fields) fields = '<p class="empty">\u6B64\u8282\u70B9\u4F7F\u7528\u753B\u5E03\u4E0A\u7684\u5F15\u811A\u8FDE\u63A5\u3002</p>';
      const breakpointToggle = manifest.mode !== "pure" && !manifest.entry ? '<label class="breakpoint-toggle"><input type="checkbox" data-toggle-breakpoint="1"' + (node.breakpoint ? " checked" : "") + "><span>\u6267\u884C\u5230\u8FBE\u524D\u4E2D\u65AD\uFF08\u65AD\u70B9 \xB7 F9\uFF09</span></label>" : "";
      const canCollapse = !manifest.missing && !manifest.entry && !manifest.variableAccess && manifest.subgraphRole !== "input" && manifest.subgraphRole !== "output";
      const collapseAction = canCollapse ? '<div class="workflow-controls" style="margin-top:10px"><button type="button" class="button secondary small" data-collapse-selected="1">\u6298\u53E0\u4E3A\u5B50\u84DD\u56FE (Ctrl+G)</button></div>' : "";
      return fields + breakpointToggle + collapseAction + '<div class="version-row"><span>\u8282\u70B9\u7248\u672C</span><code>v' + node.version + "</code></div>";
    }
    function interfaceFields(node) {
      const bindings = store.getBindings();
      const customIds = new Set(node.custom.map((port) => port.id));
      const sections = [["\u8F93\u5165", "in"], ["\u8F93\u51FA", "out"]].map(([label, side]) => {
        const ports = store.pins(node, side, bindings);
        if (!ports.length) return "";
        return '<section class="port-group"><h4>' + label + "</h4>" + ports.map((port) => {
          const isCustom = side === "in" && customIds.has(port.id);
          const defaultLabel = store.defaultPinLabel(node, side, port.id, bindings);
          const renamed = store.isPinRenamed(node, side, port.id);
          return '<div class="port-list-row"><input class="port-label-input" type="text" maxlength="40" value="' + escapeHtml(port.label) + '" placeholder="' + escapeHtml(defaultLabel || port.label) + '" title="' + escapeHtml(isCustom ? "\u4FEE\u6539\u81EA\u5B9A\u4E49\u5F15\u811A\u540D\u79F0" : "\u4FEE\u6539\u5F15\u811A\u663E\u793A\u540D\uFF08\u9ED8\u8BA4\uFF1A" + defaultLabel + "\uFF0C\u6E05\u7A7A\u6062\u590D\u9ED8\u8BA4\uFF09") + '" aria-label="\u5F15\u811A\u540D\u79F0 ' + escapeHtml(port.label) + '" data-pin-label="1" data-pin-side="' + side + '" data-pin-id="' + escapeHtml(port.id) + '">' + store.tag(port.type) + '<span class="port-multiplicity">' + (store.acceptsMultiple(port, side) ? "\u591A\u7EBF" : "\u5355\u7EBF") + "</span>" + (renamed ? '<button type="button" class="icon-btn" title="\u6062\u590D\u9ED8\u8BA4\u540D\u79F0\uFF08' + escapeHtml(defaultLabel) + '\uFF09" aria-label="\u6062\u590D\u9ED8\u8BA4\u540D\u79F0 ' + escapeHtml(defaultLabel) + '" data-reset-pin-side="' + side + '" data-reset-pin-id="' + escapeHtml(port.id) + '">' + icon("undo") + "</button>" : "") + (isCustom ? '<button type="button" class="icon-btn" title="\u79FB\u9664\u5F15\u811A" aria-label="\u79FB\u9664 ' + escapeHtml(port.label) + '" data-remove-port="' + escapeHtml(port.id) + '">' + icon("close") + "</button>" : "") + "</div>";
        }).join("") + "</section>";
      }).join("");
      if (!store.specOf(node).dynamicInputs) return sections;
      const typeChoices = [...Object.keys(wireTypes).filter((type) => type !== "Exec"), "Any"];
      return sections + '<form class="port-form"><h4>\u81EA\u5B9A\u4E49\u8F93\u5165\u5F15\u811A</h4><div class="port-form-fields"><input name="label" maxlength="24" placeholder="\u5F15\u811A\u540D\u79F0" required aria-label="\u5F15\u811A\u540D\u79F0"><span class="select-wrap"><select name="type" aria-label="\u5F15\u811A\u7C7B\u578B">' + typeChoices.map((type) => '<option value="' + escapeHtml(type) + '">' + escapeHtml(type) + "</option>").join("") + "</select>" + icon("chevron") + '</span></div><label class="port-multiple-option"><input type="checkbox" name="multiple">\u5141\u8BB8\u591A\u6761\u8FDE\u7EBF</label><button class="button secondary" type="submit">' + icon("plus") + "\u6DFB\u52A0\u5F15\u811A</button></form>";
    }
    function pinTypeOptions() {
      const base = Object.entries(wireTypes).filter(([type]) => type !== "Exec").map(([type, [, label]]) => [type, label + " (" + type + ")"]);
      base.push(["Text[]", "\u6587\u672C\u5217\u8868 (Text[])"], ["Number[]", "\u6570\u503C\u5217\u8868 (Number[])"], ["Any", "\u4EFB\u610F\u7C7B\u578B (Any)"]);
      const seen = /* @__PURE__ */ new Set();
      return base.filter(([t]) => {
        if (seen.has(t)) return false;
        seen.add(t);
        return true;
      });
    }
    function renderSubgraphSignatureSection(sg, options = {}) {
      const typeOpts = pinTypeOptions().map(([value, label]) => '<option value="' + escapeHtml(value) + '">' + escapeHtml(label) + "</option>").join("");
      const renderSide = (side, title, list) => '<section class="sg-pin-section"><div class="label-line"><strong>' + title + '</strong><span class="muted">' + list.length + " \u9879</span></div>" + (list.length ? '<div class="binding-list">' + list.map(
        (p) => '<div class="binding-row"><input class="port-label-input" type="text" maxlength="40" value="' + escapeHtml(p.label || p.id) + '" title="\u4FEE\u6539\u5B50\u84DD\u56FE\u5F15\u811A\u540D\u79F0" aria-label="\u5B50\u84DD\u56FE\u5F15\u811A\u540D\u79F0 ' + escapeHtml(p.label || p.id) + '" data-sg-pin-label="1" data-sg-pin-side="' + side + '" data-sg-id="' + escapeHtml(sg.id) + '" data-sg-pin-id="' + escapeHtml(p.id) + '">' + store.tag(p.type) + '<button type="button" class="icon-btn" data-sg-del-pin="' + side + '" data-sg-id="' + escapeHtml(sg.id) + '" data-sg-pin-id="' + escapeHtml(p.id) + '" title="\u79FB\u9664\u5F15\u811A" aria-label="\u79FB\u9664\u5F15\u811A">' + icon("close") + "</button></div>"
      ).join("") + "</div>" : '<p class="hint" style="margin:4px 0 8px">\u6682\u65E0' + title + "\u3002</p>") + '<form class="sg-pin-form" data-sg-add-pin="' + side + '" data-sg-id="' + escapeHtml(sg.id) + '"><input name="label" placeholder="\u65B0' + title + '\u540D\u79F0" maxlength="40" required><span class="select-wrap"><select name="type">' + typeOpts + "</select>" + icon("chevron") + '</span><button type="submit" class="button secondary small">\u6DFB\u52A0</button></form></section>';
      const callers = countSubgraphCallers(store.doc, sg.id);
      const actionsHtml = options.compact ? "" : '<div class="workflow-controls" style="margin-bottom:12px"><button type="button" class="button primary small" data-enter-subgraph-id="' + escapeHtml(sg.id) + '">\u8FDB\u5165\u753B\u5E03\u7F16\u8F91</button><button type="button" class="button secondary small" data-call-subgraph-id="' + escapeHtml(sg.id) + '">\u6DFB\u52A0\u5230\u5F53\u524D\u753B\u5E03</button></div>';
      const deleteHtml = options.compact ? "" : '<button type="button" id="delete-subgraph" data-delete-subgraph="' + escapeHtml(sg.id) + '" class="button secondary variable-delete"' + (callers > 0 ? ' title="\u5F53\u524D\u6709 ' + callers + ' \u4E2A\u8282\u70B9\u8C03\u7528\u6B64\u5B50\u84DD\u56FE"' : "") + ">\u5220\u9664\u5B50\u84DD\u56FE" + (callers > 0 ? "\uFF08\u88AB\u8C03\u7528 " + callers + " \u6B21\uFF09" : "") + "</button>";
      return actionsHtml + '<div class="field"><label for="subgraph-name" class="label-line"><span>\u5B50\u84DD\u56FE\u540D\u79F0</span><span class="muted">' + (sg.nodes?.length ?? 0) + ' \u4E2A\u8282\u70B9</span></label><input id="subgraph-name" data-sg-name="' + escapeHtml(sg.id) + '" maxlength="80" value="' + escapeHtml(sg.name) + '"></div>' + renderSide("in", "\u8F93\u5165\u5F15\u811A", sg.inputs ?? []) + renderSide("out", "\u8F93\u51FA\u5F15\u811A", sg.outputs ?? []) + deleteHtml;
    }
    function renderSubgraphInspector(sg) {
      inspector.innerHTML = '<div class="inspector-head">' + tile({ style: "flow", glyph: "grid" }) + "<div><h3>" + escapeHtml(sg.name) + '</h3><p class="type-id">\u5B50\u84DD\u56FE \xB7 ' + escapeHtml(sg.id) + '</p></div></div><section class="inspector-body">' + renderSubgraphSignatureSection(sg, { compact: false }) + "</section>";
    }
    function renderVariableInspector(variable) {
      const type = variableTypes[variable.type];
      const value = variable.defaultValue;
      const id = ' id="variable-default" data-var-field="defaultValue"';
      let valueControl;
      if (type.editor === "boolean") {
        valueControl = '<span class="select-wrap"><select' + id + '><option value="true"' + (value ? " selected" : "") + '>\u771F</option><option value="false"' + (!value ? " selected" : "") + ">\u5047</option></select>" + icon("chevron") + "</span>";
      } else if (type.editor === "json") {
        valueControl = "<textarea" + id + ' rows="5">' + escapeHtml(JSON.stringify(value, null, 2)) + "</textarea>";
      } else if (type.editor === "image" || type.editor === "file-ref") {
        valueControl = '<div class="file-control"><input' + id + ' value="' + escapeHtml(value?.path ?? "") + '" placeholder="\u9009\u62E9\u6216\u8F93\u5165\u6587\u4EF6\u8DEF\u5F84"><button type="button" class="button secondary" data-var-pick-file="1">\u9009\u62E9</button></div>';
      } else {
        valueControl = "<input" + id + (type.editor === "number" ? ' type="number" step="any"' : "") + ' value="' + escapeHtml(value) + '">';
      }
      inspector.innerHTML = '<div class="inspector-head">' + tile({ style: "data", glyph: "variable" }) + "<div><h3>" + escapeHtml(variable.name) + '</h3><p class="type-id">\u84DD\u56FE\u53D8\u91CF</p></div></div><section class="inspector-body"><div class="field"><label for="variable-name" class="label-line">\u540D\u79F0</label><input id="variable-name" data-var-field="name" maxlength="80" value="' + escapeHtml(variable.name) + '"></div><div class="field"><label for="variable-type" class="label-line">\u7C7B\u578B</label><span class="select-wrap"><select id="variable-type" data-var-field="type">' + Object.entries(variableTypes).map(
        ([key, meta]) => '<option value="' + escapeHtml(key) + '"' + (key === variable.type ? " selected" : "") + ">" + escapeHtml(meta.label) + "</option>"
      ).join("") + "</select>" + icon("chevron") + '</span></div><div class="field"><label for="variable-default" class="label-line"><span>\u9ED8\u8BA4\u503C</span>' + store.tag(variable.type) + "</label>" + valueControl + '<p class="hint">\u6BCF\u6B21\u8FD0\u884C\u4ECE\u8FD9\u4E2A\u503C\u5F00\u59CB\u3002</p></div><button type="button" id="delete-variable" class="button secondary variable-delete">\u5220\u9664\u53D8\u91CF</button></section>';
    }
    function formatLoopLabel(entry) {
      const base = "\u7B2C " + entry.visit + " \u6B21";
      if (!entry.loopPath?.length) return base;
      return base + " \xB7 \u5FAA\u73AF [" + entry.loopPath.map((step) => step.index).join("/") + "]";
    }
    function progressFields(node) {
      const def = store.specOf(node);
      const record = store.nodeRun(node.id);
      const current = store.getNodeActivation(node.id);
      const steps = current?.steps ?? def.steps.map(({ label }) => ({ label, phase: "idle" }));
      const phase = current?.phase ?? "idle";
      const status = phaseLabels[phase];
      const total = def.steps.length;
      const complete = current?.complete ?? 0;
      const count = complete + " / " + steps.length + " \u6B65";
      const glyphByPhase = { completed: "check", failed: "close", stopped: "stop" };
      const rail = total ? '<div class="progress-rail" role="progressbar" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete + '"><span style="--progress:' + 100 * complete / total + '%"></span></div>' : "";
      const iterationSelect = record && record.history.length > 1 ? '<div class="field progress-iterations"><label class="label-line" for="progress-iteration"><span>\u6267\u884C\u8F68\u8FF9</span><span class="muted">\u5171 ' + record.history.length + ' \u6B21</span></label><span class="select-wrap"><select id="progress-iteration">' + record.history.map((entry) => '<option value="' + escapeHtml(entry.activationId) + '"' + (entry.activationId === current?.activationId ? " selected" : "") + ">" + escapeHtml(formatLoopLabel(entry) + " \xB7 " + phaseLabels[entry.phase]) + "</option>").join("") + "</select>" + icon("chevron") + "</span></div>" : "";
      const outputs = current?.outputs && Object.keys(current.outputs).length ? '<div class="progress-outputs"><h4>\u8F93\u51FA\u6570\u636E\u9884\u89C8</h4>' + Object.entries(current.outputs).map(([key, preview]) => '<div class="output-row"><span>' + escapeHtml(key) + '</span><code title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + "</code></div>").join("") + "</div>" : "";
      return '<section class="progress-summary phase-' + phase + '"><div class="progress-summary-title"><strong>\u6267\u884C\u8FDB\u5EA6</strong><span class="progress-state">' + status + "</span></div>" + rail + '<div class="progress-meta"><span>' + count + "</span>" + (current?.visit > 1 ? "<span>\u7B2C " + current.visit + " \u6B21\u6267\u884C</span>" : "") + (current?.elapsed !== void 0 ? "<span>" + formatDuration(current.elapsed) + "</span>" : "") + "</div></section>" + iterationSelect + outputs + '<ol class="progress-steps" aria-label="\u6267\u884C\u6B65\u9AA4">' + steps.map((step, index) => {
        const stepGlyph = glyphByPhase[step.phase];
        const isActive = step.phase === "running";
        return '<li class="progress-step phase-' + step.phase + '"' + (isActive ? ' aria-current="step"' : "") + '><span class="step-marker" aria-hidden="true">' + (stepGlyph ? icon(stepGlyph) : index + 1) + '</span><div class="step-content"><div class="step-heading"><strong>' + escapeHtml(step.label) + '</strong><span class="step-status">' + phaseLabels[step.phase] + "</span></div>" + (step.detail ? "<p>" + escapeHtml(step.detail) + "</p>" : "") + "</div></li>";
      }).join("") + "</ol>";
    }
    function renderInspector() {
      const subgraph = store.getSubgraph(store.selectedSubgraph);
      if (subgraph) {
        $("inspector-title").textContent = "\u5B50\u84DD\u56FE\u7B7E\u540D";
        renderSubgraphInspector(subgraph);
        return;
      }
      const variable = store.getVariable(store.selectedVariable);
      $("inspector-title").textContent = variable ? "\u53D8\u91CF\u5C5E\u6027" : "\u8282\u70B9\u5C5E\u6027";
      if (variable) {
        renderVariableInspector(variable);
        return;
      }
      const node = store.getNode(store.selected);
      if (!node) {
        inspector.innerHTML = '<div class="inspector-body"><p class="empty">\u9009\u62E9\u753B\u5E03\u4E0A\u7684\u8282\u70B9\u67E5\u770B\u5C5E\u6027\u3002</p></div>';
        return;
      }
      const def = store.specOf(node);
      const tabs = [["properties", "\u5C5E\u6027"], ["interface", "\u5F15\u811A"], ["progress", "\u8FDB\u5EA6"]];
      const fields = { properties: propertyFields, interface: interfaceFields, progress: progressFields };
      inspector.innerHTML = '<div class="inspector-head">' + tile(def) + "<div><h3>" + escapeHtml(store.nodeName(node)) + '</h3><p class="type-id">' + escapeHtml(node.typeId) + '</p></div></div><div class="tabs" role="tablist" aria-label="\u8282\u70B9\u8BBE\u7F6E">' + tabs.map(([id, label]) => '<button id="tab-' + id + '" type="button" role="tab" data-tab="' + id + '" aria-selected="' + (store.inspectorTab === id) + '">' + label + "</button>").join("") + '</div><section class="inspector-body" role="tabpanel" aria-labelledby="tab-' + store.inspectorTab + '"' + (store.inspectorTab === "progress" ? ' id="node-progress-panel"' : "") + ">" + fields[store.inspectorTab](node) + "</section>";
    }
    function refreshProgressPanel(node) {
      if (node.id === store.selected && store.inspectorTab === "progress") {
        const panel = $("node-progress-panel");
        const current = store.getNode(store.selected);
        if (panel && current) panel.innerHTML = progressFields(current);
      }
    }
    async function changeVariable(input, overrideValue) {
      const current = store.getVariable(store.selectedVariable);
      if (!current) return;
      const tab = store.activeTab;
      const activeSgId = store.activeSubgraph?.id ?? null;
      const before = store.snapshotDoc();
      const proposed = JSON.parse(before);
      const proposedScope = activeSgId ? (proposed.subgraphs ?? []).find((sg) => sg.id === activeSgId) : proposed;
      if (!proposedScope) return;
      const variable = (proposedScope.variables ?? []).find(({ id }) => id === current.id);
      if (!variable) return;
      const field = input.dataset.varField;
      let removed = 0;
      if (field === "name") variable.name = input.value.trim();
      else if (field === "defaultValue") {
        const editor = variableTypes[current.type].editor;
        if (overrideValue !== void 0) variable.defaultValue = overrideValue;
        else if (editor === "json") variable.defaultValue = JSON.parse(input.value);
        else if (editor === "number") variable.defaultValue = input.valueAsNumber;
        else if (editor === "image") variable.defaultValue = { kind: "image", path: input.value.trim() };
        else if (editor === "file-ref") variable.defaultValue = { kind: "file", path: input.value.trim() };
        else variable.defaultValue = editor === "boolean" ? input.value === "true" : input.value;
      } else if (field === "type" && input.value !== current.type) {
        variable.type = input.value;
        variable.defaultValue = structuredClone(variableTypes[variable.type].initial);
        const bindings = portsSdk.inferTypeBindings({ ...proposedScope, subgraphs: proposed.subgraphs ?? [] }, registry, void 0, activeSgId ? proposedScope : null);
        const byId = new Map(proposedScope.nodes.map((node) => [node.id, node]));
        const lookupPort = (ref, side) => {
          const node = byId.get(ref.nodeId);
          const bound = (proposedScope.variables ?? []).find(({ id }) => id === node.config.variableId);
          const spec = store.specOf(node);
          const targetSg = spec.subgraphRole === "call" ? (proposed.subgraphs ?? []).find((sg) => sg.id === node.config.subgraphId) ?? null : spec.subgraphRole && activeSgId ? proposedScope : null;
          return portsSdk.resolvePorts(node, spec, bound, bindings.get(node.id) ?? null, targetSg)[side].find(({ id }) => id === ref.pinId);
        };
        for (const node of proposedScope.nodes) {
          if (node.config.variableId === variable.id && store.specOf(node).variableAccess === "set") {
            node.config.value = structuredClone(variable.defaultValue);
          }
        }
        proposedScope.edges = proposedScope.edges.filter(({ from, to }) => {
          const out = lookupPort(from, "out");
          const inp = lookupPort(to, "in");
          return out && inp && portsSdk.typesCompatible(out.type, inp.type);
        });
        removed = store.graph.edges.length - proposedScope.edges.length;
      }
      let validated;
      try {
        validated = await store.bridge.validate(proposed);
      } catch (error) {
        if (tab === store.activeTab && store.selectedVariable === current.id) renderInspector();
        throw error;
      }
      if (store.activeTab !== tab || store.snapshotDoc() !== before || JSON.stringify(validated) === before) return;
      store.checkpoint(before);
      store.doc = validated;
      store.syncScope();
      store.selectedEdge = -1;
      canvas.resetConnection();
      store.saveGraph();
      if (field === "type") callbacks.render();
      else {
        canvas.renderNodes();
        renderVariableList();
        if (store.selectedVariable === current.id) {
          const title = inspector.querySelector(".inspector-head h3");
          if (title) title.textContent = variable.name;
        }
      }
      if (removed) store.toast("\u7C7B\u578B\u5DF2\u66F4\u65B0\uFF0C\u5DF2\u79FB\u9664 " + removed + " \u6761\u4E0D\u517C\u5BB9\u7684\u8FDE\u7EBF\u3002\u53EF\u64A4\u9500\u3002");
    }
    $("show-nodes").onclick = () => showLibrary("nodes");
    $("show-variables").onclick = () => showLibrary("variables");
    if ($("show-subgraphs")) $("show-subgraphs").onclick = () => showLibrary("subgraphs");
    $("search").addEventListener("input", renderCatalog);
    catalog.addEventListener("click", (event) => {
      const item = event.target.closest("[data-add]");
      if (item) canvas.addNode(item.dataset.add, canvas.screenToWorld(canvas.viewport.clientWidth * 0.48, canvas.viewport.clientHeight * 0.47));
    });
    catalog.addEventListener("dragstart", (event) => {
      const item = event.target.closest("[data-add]");
      if (item) {
        event.dataTransfer.setData("text/blueprint-node", item.dataset.add);
        event.dataTransfer.effectAllowed = "copy";
      }
    });
    $("add-variable").onclick = () => {
      store.checkpoint();
      let name = "\u65B0\u53D8\u91CF";
      let suffix = 1;
      while (store.graph.variables.some((item) => item.name === name)) name = "\u65B0\u53D8\u91CF " + ++suffix;
      const variable = { id: crypto.randomUUID(), name, type: "Text", defaultValue: "" };
      store.graph.variables.push(variable);
      editVariable(variable.id);
      store.saveGraph();
      $("variable-name")?.select();
    };
    $("variable-list").addEventListener("click", (event) => {
      const row = event.target.closest("[data-variable]");
      if (row) editVariable(row.dataset.variable);
    });
    $("variable-list").addEventListener("dragstart", (event) => {
      const row = event.target.closest("[data-variable]");
      if (!row) return;
      event.dataTransfer.setData("text/blueprint-variable", row.dataset.variable);
      event.dataTransfer.effectAllowed = "copy";
    });
    $("get-variable").onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "get", canvas.centerPoint());
    $("set-variable").onclick = () => canvas.addVariableNode(store.getVariable(store.selectedVariable), "set", canvas.centerPoint());
    if ($("add-subgraph")) {
      $("add-subgraph").onclick = () => {
        store.checkpoint();
        const sg = createEmptySubgraph(store.doc);
        store.saveGraph();
        editSubgraph(sg.id);
        $("subgraph-name")?.select();
        store.toast("\u5DF2\u521B\u5EFA\u5B50\u84DD\u56FE\u300C" + sg.name + "\u300D");
      };
    }
    $("subgraph-list")?.addEventListener("click", (event) => {
      const row = event.target.closest("[data-subgraph-item]");
      if (row) editSubgraph(row.dataset.subgraphItem);
    });
    $("subgraph-list")?.addEventListener("dblclick", (event) => {
      const row = event.target.closest("[data-subgraph-item]");
      if (row) callbacks.onEnterSubgraph?.(row.dataset.subgraphItem);
    });
    $("subgraph-list")?.addEventListener("dragstart", (event) => {
      const row = event.target.closest("[data-subgraph-item]");
      if (!row) return;
      event.dataTransfer.setData("text/blueprint-subgraph", row.dataset.subgraphItem);
      event.dataTransfer.effectAllowed = "copy";
    });
    if ($("call-subgraph")) $("call-subgraph").onclick = () => canvas.addSubgraphCall(store.selectedSubgraph, canvas.centerPoint());
    if ($("enter-subgraph")) $("enter-subgraph").onclick = () => callbacks.onEnterSubgraph?.(store.selectedSubgraph);
    inspector.addEventListener("click", (event) => {
      const refreshNodeModels = event.target.closest("[data-refresh-node-models]");
      if (refreshNodeModels) {
        const providerId = refreshNodeModels.dataset.refreshNodeModels;
        store.safe(async () => {
          const res = await store.refreshProviderModels(providerId);
          renderInspector();
          store.toast(res.message || "\u6A21\u578B\u5217\u8868\u5DF2\u5237\u65B0");
        })();
        return;
      }
      const openSettings = event.target.closest("[data-open-settings]");
      if (openSettings) {
        store.safe(() => dialogs.openSettingsDialog(openSettings.dataset.openSettings))();
        return;
      }
      const edit = event.target.closest("[data-edit-variable]");
      if (edit) {
        showLibrary("variables");
        editVariable(edit.dataset.editVariable);
        return;
      }
      const varPick = event.target.closest("[data-var-pick-file]");
      if (varPick) {
        const variable = store.getVariable(store.selectedVariable);
        if (!variable) return;
        store.safe(async () => {
          const path = await store.bridge.file(store.activeTab.id);
          if (!path) return;
          const input = $("variable-default");
          if (input) input.value = path;
          const kind = variable.type === "Image" ? "image" : "file";
          await changeVariable({ dataset: { varField: "defaultValue" } }, { kind, path });
          renderInspector();
        })();
        return;
      }
      if (event.target.closest("#delete-variable")) {
        const variable = store.getVariable(store.selectedVariable);
        if (!variable) return;
        const bindings = new Set(store.graph.nodes.filter((node2) => node2.config.variableId === variable.id).map((node2) => node2.id));
        if (!confirm("\u5220\u9664\u53D8\u91CF\u300C" + variable.name + "\u300D" + (bindings.size ? "\u53CA\u5176 " + bindings.size + " \u4E2A\u53D6\u503C\u6216\u8D4B\u503C\u8282\u70B9" : "") + "\uFF1F")) return;
        store.checkpoint();
        store.graph.variables = store.graph.variables.filter((item) => item !== variable);
        store.graph.nodes = store.graph.nodes.filter((node2) => !bindings.has(node2.id));
        store.graph.edges = store.graph.edges.filter((edge) => !bindings.has(edge.from.nodeId) && !bindings.has(edge.to.nodeId));
        store.selectedVariable = null;
        canvas.resetConnection();
        store.saveGraph();
        callbacks.render();
        return;
      }
      const file = event.target.closest("[data-pick-file]");
      const subgraph = event.target.closest("[data-subgraph]");
      if (file || subgraph) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        store.safe(async () => {
          if (file) {
            const path = await store.bridge.file(store.activeTab.id);
            if (!path || store.getNode(node2.id) !== node2) return;
            store.checkpoint();
            node2.config[file.dataset.pickFile] = path;
            canvas.clearMediaCache();
            store.saveGraph();
            callbacks.render();
          } else if (subgraph.dataset.subgraph === "view") {
            const view = await store.bridge.inspectNode(node2.typeId, node2.config);
            if (!view) throw new Error("\u6B64\u8282\u70B9\u6CA1\u6709\u53EF\u9884\u89C8\u7684\u5B50\u56FE");
            dialogs.showSubgraph(node2, view);
          } else {
            const picked = await store.bridge.pickJson(store.activeTab.id, subgraph.dataset.subgraphTitle);
            if (!picked || store.getNode(node2.id) !== node2) return;
            const fieldId = subgraph.dataset.subgraphField || "workflow";
            const candidate = { ...node2.config, [fieldId]: picked.data, workflowName: picked.name };
            const view = await store.bridge.inspectNode(node2.typeId, candidate);
            if (!view) throw new Error("\u6240\u9009 JSON \u4E0D\u7B26\u5408\u6B64\u8282\u70B9\u7684\u5B50\u56FE\u683C\u5F0F");
            store.checkpoint();
            node2.config[fieldId] = picked.data;
            node2.config.workflowName = picked.name;
            node2.name = picked.name;
            store.saveGraph();
            callbacks.render();
            dialogs.showSubgraph(node2, view);
          }
        })();
        return;
      }
      const tab = event.target.closest("[data-tab]");
      if (tab) {
        store.inspectorTab = tab.dataset.tab;
        renderInspector();
        inspector.querySelector('[data-tab="' + store.inspectorTab + '"]')?.focus();
        return;
      }
      if (event.target.closest("[data-collapse-selected]")) {
        canvas.collapseSelection();
        return;
      }
      const enterSg = event.target.closest("[data-enter-subgraph-id]");
      if (enterSg) {
        callbacks.onEnterSubgraph?.(enterSg.dataset.enterSubgraphId);
        return;
      }
      const editSg = event.target.closest("[data-edit-subgraph-id]");
      if (editSg) {
        showLibrary("subgraphs");
        editSubgraph(editSg.dataset.editSubgraphId);
        return;
      }
      const callSg = event.target.closest("[data-call-subgraph-id]");
      if (callSg) {
        canvas.addSubgraphCall(callSg.dataset.callSubgraphId, canvas.centerPoint());
        return;
      }
      const delSg = event.target.closest("[data-delete-subgraph]");
      if (delSg) {
        const sgId = delSg.dataset.deleteSubgraph;
        const sg = store.getSubgraph(sgId);
        if (!sg) return;
        const callers = countSubgraphCallers(store.doc, sgId);
        if (callers > 0) {
          store.toast("\u4ECD\u6709 " + callers + " \u4E2A\u8C03\u7528\u8282\u70B9\u5F15\u7528\u300C" + sg.name + "\u300D\uFF0C\u8BF7\u5148\u79FB\u9664\u5BF9\u5E94\u8C03\u7528\u8282\u70B9");
          return;
        }
        if (!confirm("\u5220\u9664\u5B50\u84DD\u56FE\u300C" + sg.name + "\u300D\uFF1F\u6B64\u64CD\u4F5C\u53EF\u64A4\u9500\u3002")) return;
        store.checkpoint();
        deleteSubgraph(store.doc, sgId);
        if (store.subgraphStack.includes(sgId)) {
          const idx = store.subgraphStack.indexOf(sgId);
          store.subgraphStack = store.subgraphStack.slice(0, idx);
        }
        store.selectedSubgraph = null;
        store.syncScope();
        store.saveGraph();
        callbacks.render();
        store.toast("\u5DF2\u5220\u9664\u5B50\u84DD\u56FE\u300C" + sg.name + "\u300D");
        return;
      }
      const delSgPin = event.target.closest("[data-sg-del-pin]");
      if (delSgPin) {
        const sg = store.getSubgraph(delSgPin.dataset.sgId);
        if (!sg) return;
        store.checkpoint();
        removeSubgraphPin(store.doc, sg, delSgPin.dataset.sgDelPin, delSgPin.dataset.sgPinId);
        store.selectedEdge = -1;
        canvas.resetConnection();
        store.saveGraph();
        callbacks.render();
        return;
      }
      const resetPin = event.target.closest("[data-reset-pin-id]");
      if (resetPin) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        const before = store.snapshotDoc();
        if (store.renamePin(node2, resetPin.dataset.resetPinSide, resetPin.dataset.resetPinId, "")) {
          store.checkpoint(before);
          store.saveGraph();
          callbacks.render();
        }
        return;
      }
      const button = event.target.closest("[data-remove-port]");
      if (!button) return;
      const node = store.getNode(store.selected);
      if (!node) return;
      const id = button.dataset.removePort;
      store.checkpoint();
      node.custom = node.custom.filter((port) => port.id !== id);
      store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== id);
      if (node.config.bindings && Object.hasOwn(node.config.bindings, id)) {
        const next = { ...node.config.bindings };
        delete next[id];
        node.config.bindings = next;
      }
      delete node.config[id];
      store.selectedEdge = -1;
      canvas.resetConnection();
      store.saveGraph();
      callbacks.render();
    });
    let propertyBefore;
    inspector.addEventListener("focusin", (event) => {
      if (event.target.matches("[data-config], [data-sg-name], [data-pin-label], [data-sg-pin-label]")) {
        propertyBefore = store.snapshotDoc();
        if (event.target.matches("[data-pin-label], [data-sg-pin-label]")) {
          event.target.dataset.origLabel = event.target.value;
        }
      }
    });
    inspector.addEventListener("input", (event) => {
      const input = event.target;
      if (input.dataset.pinLabel) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        const side = input.dataset.pinSide;
        const pinId = input.dataset.pinId;
        if (store.renamePin(node2, side, pinId, input.value)) {
          canvas.renderNodes();
          store.saveGraph();
        }
        return;
      }
      if (input.dataset.sgPinLabel) {
        const sg = store.getSubgraph(input.dataset.sgId);
        if (!sg) return;
        if (store.renameSubgraphPin(sg, input.dataset.sgPinSide, input.dataset.sgPinId, input.value)) {
          canvas.renderNodes();
          store.saveGraph();
        }
        return;
      }
      if (input.dataset.sgName) {
        const sg = store.getSubgraph(input.dataset.sgName);
        const val = input.value.trim();
        if (!sg || !val) return;
        sg.name = val;
        for (const scope of [store.doc, ...store.doc.subgraphs ?? []]) {
          for (const n of scope.nodes ?? []) {
            if (n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id) {
              n.name = val;
            }
          }
        }
        const title = inspector.querySelector(".inspector-head h3");
        if (title && store.selectedSubgraph === sg.id) title.textContent = val;
        renderSubgraphList();
        canvas.renderBreadcrumb();
        canvas.renderNodes();
        store.saveGraph();
        return;
      }
      if (!input.dataset.config || input.tagName === "SELECT") return;
      const node = store.getNode(store.selected);
      if (!node) return;
      node.config[input.dataset.config] = readControl(input);
      store.saveGraph();
      canvas.renderNodes();
    });
    inspector.addEventListener("change", (event) => {
      const input = event.target;
      if (input.dataset.pinLabel) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        const side = input.dataset.pinSide;
        const pinId = input.dataset.pinId;
        store.renamePin(node2, side, pinId, input.value);
        if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore);
        propertyBefore = store.snapshotDoc();
        store.saveGraph();
        callbacks.render();
        return;
      }
      if (input.dataset.sgPinLabel) {
        const sg = store.getSubgraph(input.dataset.sgId);
        if (!sg) return;
        const side = input.dataset.sgPinSide;
        const pinId = input.dataset.sgPinId;
        const listKey = side === "in" ? "inputs" : "outputs";
        const current = (sg[listKey] ?? []).find((p) => p.id === pinId);
        if (!input.value.trim()) {
          if (current) input.value = current.label || current.id;
          return;
        }
        store.renameSubgraphPin(sg, side, pinId, input.value);
        if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore);
        propertyBefore = store.snapshotDoc();
        store.saveGraph();
        callbacks.render();
        return;
      }
      if (input.dataset.sgName) {
        const sg = store.getSubgraph(input.dataset.sgName);
        if (!sg) return;
        const val = input.value.trim();
        if (!val) {
          input.value = sg.name;
          return;
        }
        if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore);
        sg.name = val;
        for (const scope of [store.doc, ...store.doc.subgraphs ?? []]) {
          for (const n of scope.nodes ?? []) {
            if (n.typeId === "flow.subgraph" && n.config?.subgraphId === sg.id) {
              n.name = val;
            }
          }
        }
        propertyBefore = store.snapshotDoc();
        store.saveGraph();
        callbacks.render();
        return;
      }
      if (input.dataset.callSubgraphSelect) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        const nextId = input.value;
        if (nextId && wouldCreateCycle(store.doc, store.activeSubgraph?.id ?? null, nextId)) {
          store.toast("\u4E0D\u80FD\u9012\u5F52\u8C03\u7528\u5F53\u524D\u5B50\u84DD\u56FE\u6216\u5176\u7956\u5148\u5B50\u84DD\u56FE");
          renderInspector();
          return;
        }
        store.checkpoint();
        node2.config.subgraphId = nextId;
        const targetSg = store.getSubgraph(nextId);
        if (targetSg) node2.name = targetSg.name;
        const validIn = /* @__PURE__ */ new Set(["in", ...(targetSg?.inputs ?? []).map((p) => p.id)]);
        const validOut = /* @__PURE__ */ new Set(["done", "failed", "error", ...(targetSg?.outputs ?? []).map((p) => p.id)]);
        store.graph.edges = store.graph.edges.filter((e) => (e.to.nodeId !== node2.id || validIn.has(e.to.pinId)) && (e.from.nodeId !== node2.id || validOut.has(e.from.pinId)));
        store.selectedEdge = -1;
        canvas.resetConnection();
        store.saveGraph();
        callbacks.render();
        return;
      }
      if (input.dataset.toggleBreakpoint) {
        const node2 = store.getNode(store.selected);
        if (node2) canvas.toggleBreakpoint(node2.id);
        return;
      }
      if (input.dataset.modelOverride) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        const fieldId = input.dataset.modelOverride;
        const customEl = $("prop-" + fieldId + "-custom");
        if (input.value === "__custom__") {
          if (customEl) {
            customEl.hidden = false;
            customEl.focus();
          }
          return;
        }
        if (customEl) customEl.hidden = true;
        store.checkpoint();
        node2.config[fieldId] = input.value;
        store.saveGraph();
        callbacks.render();
        return;
      }
      if (input.dataset.agentSelect) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        store.checkpoint();
        const fieldId = input.dataset.agentSelect;
        node2.config[fieldId] = input.value;
        const profile = (store.settingsSnapshot?.agents ?? []).find((item) => item.id === input.value);
        node2.config.agentName = profile ? profile.name : "\u5185\u8054 \xB7 " + (node2.config.provider || "codex");
        store.saveGraph();
        callbacks.render();
        return;
      }
      if (input.dataset.arrayToggle) {
        const node2 = store.getNode(store.selected);
        if (!node2) return;
        store.checkpoint();
        const key = input.dataset.arrayToggle;
        const current = new Set(Array.isArray(node2.config[key]) ? node2.config[key] : []);
        if (input.checked) current.add(input.value);
        else current.delete(input.value);
        node2.config[key] = [...current];
        store.saveGraph();
        canvas.renderNodes();
        return;
      }
      if (input.id === "progress-iteration") {
        const record = store.nodeRun(store.selected);
        if (record) {
          record.selectedActivation = input.value;
          const node2 = store.getNode(store.selected);
          if (node2) refreshProgressPanel(node2);
        }
        return;
      }
      if (input.dataset.varField) {
        if (input.tagName === "SELECT") store.safe(() => changeVariable(input))();
        return;
      }
      const node = store.getNode(store.selected);
      if (!node || !input.dataset.config) return;
      if (input.tagName === "SELECT") store.checkpoint();
      else if (propertyBefore && propertyBefore !== store.snapshotDoc()) store.checkpoint(propertyBefore);
      node.config[input.dataset.config] = readControl(input);
      propertyBefore = store.snapshotDoc();
      if (input.tagName !== "SELECT") {
        store.saveGraph();
        canvas.renderNodes();
        return;
      }
      store.saveGraph();
      callbacks.render();
    });
    inspector.addEventListener("focusout", (event) => {
      if (event.target.matches("[data-var-field]:not(select)")) store.safe(() => changeVariable(event.target))();
    });
    inspector.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target.matches("input[data-var-field], input[data-sg-name], input[data-pin-label], input[data-sg-pin-label]")) {
        event.preventDefault();
        event.target.blur();
      } else if (event.key === "Escape" && event.target.matches("input[data-pin-label], input[data-sg-pin-label]")) {
        event.preventDefault();
        const input = event.target;
        const orig = input.dataset.origLabel ?? "";
        if (input.dataset.pinLabel) {
          const node = store.getNode(store.selected);
          if (node) store.renamePin(node, input.dataset.pinSide, input.dataset.pinId, orig);
        } else if (input.dataset.sgPinLabel) {
          const sg = store.getSubgraph(input.dataset.sgId);
          if (sg) store.renameSubgraphPin(sg, input.dataset.sgPinSide, input.dataset.sgPinId, orig);
        }
        input.value = orig;
        propertyBefore = store.snapshotDoc();
        store.saveGraph();
        callbacks.render();
      }
    });
    inspector.addEventListener("submit", (event) => {
      if (event.target.matches(".sg-pin-form")) {
        event.preventDefault();
        const side = event.target.dataset.sgAddPin;
        const sg = store.getSubgraph(event.target.dataset.sgId);
        if (!sg) return;
        const form2 = new FormData(event.target);
        const label2 = String(form2.get("label") ?? "").trim();
        const type = String(form2.get("type") ?? "Text");
        if (!label2) return;
        store.checkpoint();
        const listKey = side === "in" ? "inputs" : "outputs";
        sg[listKey] ??= [];
        const usedIds = /* @__PURE__ */ new Set(["in", "done", "failed", "error", ...sg[listKey].map((p) => p.id)]);
        let pinId = (side === "in" ? "in_" : "out_") + crypto.randomUUID().slice(0, 6);
        while (usedIds.has(pinId)) pinId = (side === "in" ? "in_" : "out_") + crypto.randomUUID().slice(0, 6);
        sg[listKey].push({ id: pinId, label: label2, type });
        store.saveGraph();
        callbacks.render();
        inspector.querySelector('.sg-pin-form[data-sg-add-pin="' + side + '"] [name="label"]')?.focus();
        return;
      }
      if (!event.target.matches(".port-form")) return;
      event.preventDefault();
      const form = new FormData(event.target);
      const label = String(form.get("label") ?? "").trim();
      if (!label) return;
      store.checkpoint();
      const node = store.getNode(store.selected);
      node.custom.push(store.pin("custom-" + crypto.randomUUID().slice(0, 8), label, form.get("type"), form.has("multiple")));
      store.saveGraph();
      callbacks.render();
      inspector.querySelector('[name="label"]')?.focus();
    });
    function syncConfigControl(node, id) {
      if (store.selected !== node.id) return;
      const control = inspector.querySelector('[data-config="' + CSS.escape(id) + '"]');
      if (control) control.value = node.config[id];
    }
    return { showLibrary, renderCatalog, renderVariableList, renderSubgraphList, editVariable, editSubgraph, renderInspector, refreshProgressPanel, syncConfigControl };
  }

  // renderer/src/runtime.js
  var MAX_ACTIVATIONS = 50;
  var PULSE_MS = 900;
  function formatInspectValue(value) {
    if (value === void 0) return "";
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  function parseOverrideValue(pause, raw) {
    const type = pause.dataType;
    if (type === "Text") return raw;
    if (type === "Boolean") return raw === "true";
    if (type === "Number") {
      const num = Number(raw);
      if (!Number.isFinite(num) || !String(raw).trim()) throw new Error("\u6838\u67E5\u4FEE\u8BA2\u503C\u5FC5\u987B\u662F\u6709\u6548\u6570\u503C");
      return num;
    }
    return JSON.parse(raw);
  }
  function extractImageRefs(pause) {
    const refs = [];
    const seen = /* @__PURE__ */ new Set();
    const collect = (value) => {
      if (!value) return;
      if (Array.isArray(value)) {
        value.forEach(collect);
        return;
      }
      if (typeof value === "object" && value.kind === "image" && typeof value.path === "string" && !seen.has(value.path)) {
        seen.add(value.path);
        refs.push(value.path);
      }
    };
    collect(pause.data);
    for (const item of pause.snapshot?.upstream ?? []) collect(item.value);
    for (const item of pause.snapshot?.recent ?? []) {
      for (const out of Object.values(item.outputs ?? {})) collect(out.value);
    }
    return refs;
  }
  function createRuntime(store, canvas, callbacks) {
    let pulseTimer;
    let diagTimer;
    function refreshDiagnostics() {
      clearTimeout(diagTimer);
      diagTimer = setTimeout(async () => {
        const tab = store.activeTab;
        try {
          const issues = await store.bridge.diagnose?.(tab.graph) ?? [];
          if (tab !== store.activeTab) return;
          const errors = issues.filter((item) => item.severity === "error").length;
          const warns = issues.filter((item) => item.severity === "warn").length;
          const badge = $("diag-badge");
          if (badge) {
            badge.textContent = String(issues.length);
            badge.className = "diag-badge" + (errors ? " has-error" : warns ? " has-warn" : "");
          }
          const list = $("diagnostics");
          if (list) {
            list.innerHTML = issues.length ? issues.map(
              (issue) => '<div class="diag-row" role="button" tabindex="0"' + (issue.nodeId ? ' data-focus-node="' + escapeHtml(issue.nodeId) + '"' : "") + (issue.subgraphId ? ' data-focus-subgraph="' + escapeHtml(issue.subgraphId) + '"' : "") + '><span class="diag-tag ' + escapeHtml(issue.severity) + '">' + (issue.severity === "error" ? "\u9519\u8BEF" : "\u63D0\u793A") + "</span><span>" + escapeHtml(issue.message) + "</span></div>"
            ).join("") : '<p class="empty" style="padding:8px 4px">\u5F53\u524D\u84DD\u56FE\u6CA1\u6709\u9759\u6001\u7F16\u8BD1\u9519\u8BEF\u6216\u8B66\u544A\u3002</p>';
          }
        } catch {
        }
      }, 220);
    }
    function focusDiagnosticRow(row) {
      const sgId = row.dataset.focusSubgraph || "";
      const nodeId = row.dataset.focusNode || "";
      if (sgId) {
        if (store.scopeKey() !== sgId) callbacks.onNavigateSubgraph?.(sgId);
      } else if (store.subgraphStack.length) {
        callbacks.onExitSubgraph?.(0);
      }
      if (nodeId) canvas.focusNode(nodeId);
    }
    $("diagnostics").addEventListener("click", (event) => {
      if (String(window.getSelection?.() ?? "").length > 0) return;
      const row = event.target.closest("[data-focus-node], [data-focus-subgraph]");
      if (row) focusDiagnosticRow(row);
    });
    $("diagnostics").addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const row = event.target.closest("[data-focus-node], [data-focus-subgraph]");
      if (!row) return;
      event.preventDefault();
      focusDiagnosticRow(row);
    });
    for (const btn of document.querySelectorAll("[data-console-tab]")) {
      btn.addEventListener("click", () => store.showConsole(true, btn.dataset.consoleTab));
    }
    function schedulePulseRefresh() {
      clearTimeout(pulseTimer);
      const now = Date.now();
      let nextExpiry = Infinity;
      for (const flow of store.edgeFlows.values()) {
        if (flow.activeUntil > now && flow.activeUntil < nextExpiry) nextExpiry = flow.activeUntil;
      }
      if (Number.isFinite(nextExpiry)) {
        pulseTimer = setTimeout(() => {
          canvas.drawWires();
          schedulePulseRefresh();
        }, Math.max(40, nextExpiry - now + 20));
      }
    }
    function recordNodeEvent(tab, event) {
      const scopeId = event.subgraphId ?? "";
      const key = store.nodeRunKey(event.nodeId, scopeId);
      const entry = { ...event.state, activationId: event.activationId, loopPath: event.loopPath ?? [], subgraphId: scopeId };
      let record = tab.nodeRuns.get(key);
      if (!record) {
        record = { latest: entry, history: [entry], selectedActivation: null };
        tab.nodeRuns.set(key, record);
      } else {
        const existingIndex = record.history.findIndex((item) => item.activationId === event.activationId);
        if (existingIndex >= 0) record.history[existingIndex] = entry;
        else {
          record.history.push(entry);
          if (record.history.length > MAX_ACTIVATIONS) record.history.shift();
        }
        record.latest = entry;
      }
    }
    function recordEdgeEvent(tab, event) {
      const scopeId = event.subgraphId ?? "";
      const key = store.edgeFlowKey(event.from, event.to, scopeId);
      const previous = tab.edgeFlows.get(key);
      tab.edgeFlows.set(key, {
        kind: event.kind,
        count: (previous?.count ?? 0) + 1,
        preview: event.preview ?? previous?.preview,
        activeUntil: Date.now() + PULSE_MS,
        loopPath: event.loopPath ?? []
      });
    }
    function renderRunHistory() {
      const el = $("run-history");
      if (!el) return;
      const items = store.runHistory ?? [];
      el.innerHTML = items.length ? items.map((item) => {
        const time = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(new Date(item.startedAt || Date.now()));
        const cls = item.phase === "completed" ? "good" : item.phase === "failed" ? "error" : "warn";
        const label = item.phase === "completed" ? "\u5B8C\u6210" : item.phase === "failed" ? "\u5931\u8D25" : "\u505C\u6B62";
        return '<div class="history-row"><span class="log-time">' + escapeHtml(time) + '</span><span class="diag-tag ' + cls + '">' + label + "</span><strong>" + escapeHtml(item.name || "\u672A\u547D\u540D\u84DD\u56FE") + '</strong><span class="muted">' + escapeHtml(item.message || "") + (item.elapsedMs ? " \xB7 " + item.elapsedMs + " ms" : "") + "</span></div>";
      }).join("") : '<p class="empty" style="padding:8px 4px">\u8FD8\u6CA1\u6709\u5386\u53F2\u8FD0\u884C\u8BB0\u5F55\u3002</p>';
    }
    function renderReviewBar() {
      const bar = $("review-bar");
      const pause = store.activePause;
      if (!pause || !store.runsByTab.has(store.activeTab.id)) {
        bar.hidden = true;
        bar.innerHTML = "";
        return;
      }
      const reasonBadge = pause.reason === "breakpoint" ? "\u8282\u70B9\u65AD\u70B9" : pause.reason === "step" ? "\u5355\u6B65\u4E2D\u65AD" : "\u4EBA\u5DE5\u6838\u67E5\u8282\u70B9";
      const upstreamItems = pause.snapshot?.upstream ?? [];
      const recentItems = pause.snapshot?.recent ?? [];
      const variables = pause.snapshot?.variables ?? [];
      let dataCard = "";
      if (pause.data !== void 0) {
        let editorHtml;
        if (pause.editable) {
          if (pause.dataType === "Boolean") {
            editorHtml = '<select id="review-override"><option value="true"' + (pause.data ? " selected" : "") + '>true</option><option value="false"' + (!pause.data ? " selected" : "") + ">false</option></select>";
          } else if (pause.dataType === "Number") {
            editorHtml = '<input id="review-override" type="number" step="any" value="' + escapeHtml(pause.data) + '">';
          } else {
            editorHtml = '<textarea id="review-override" aria-label="\u4FEE\u8BA2\u6838\u67E5\u6570\u636E">' + escapeHtml(formatInspectValue(pause.data)) + "</textarea>";
          }
        } else {
          editorHtml = '<pre class="review-pre">' + escapeHtml(formatInspectValue(pause.data)) + "</pre>";
        }
        dataCard = '<div class="review-card"><h4><span>\u6838\u67E5\u6570\u636E' + (pause.editable ? "\uFF08\u53EF\u76F4\u63A5\u4FEE\u8BA2\u540E\u7EE7\u7EED\uFF09" : "") + "</span>" + (pause.dataType ? store.tag(pause.dataType) : "") + "</h4>" + editorHtml + "</div>";
      } else if (upstreamItems.length) {
        dataCard = '<div class="review-card"><h4><span>\u5373\u5C06\u6D41\u5165\u6B64\u8282\u70B9\u7684\u4E0A\u6E38\u6570\u636E</span><span>' + upstreamItems.length + " \u9879</span></h4>" + upstreamItems.map(
          (item) => '<div><div class="review-kv"><span>' + escapeHtml(item.nodeLabel) + "." + escapeHtml(item.pinId) + " \u2192 " + escapeHtml(item.toPinLabel) + "</span>" + store.tag(item.type) + '</div><pre class="review-pre">' + escapeHtml(formatInspectValue(item.value)) + "</pre></div>"
        ).join("") + "</div>";
      } else if (recentItems.length) {
        dataCard = '<div class="review-card"><h4><span>\u6700\u8FD1\u4E0A\u6E38\u8282\u70B9\u4EA7\u51FA</span><span>' + recentItems.length + " \u4E2A\u8282\u70B9</span></h4>" + recentItems.map(
          (item) => Object.entries(item.outputs).map(
            ([pinId, info]) => '<div><div class="review-kv"><span>' + escapeHtml(item.nodeLabel) + "." + escapeHtml(pinId) + '</span></div><pre class="review-pre">' + escapeHtml(formatInspectValue(info.value)) + "</pre></div>"
          ).join("")
        ).join("") + "</div>";
      } else {
        dataCard = '<div class="review-card"><h4><span>\u4E0A\u6E38\u6570\u636E</span></h4><p class="hint">\u5F53\u524D\u8282\u70B9\u524D\u6CA1\u6709\u5F85\u5C55\u793A\u7684\u6570\u636E\u8F93\u51FA\u3002</p></div>';
      }
      const sideSections = [];
      if (pause.reason === "gate") {
        sideSections.push(
          '<div class="review-card"><h4><span>\u6838\u67E5\u5907\u6CE8\uFF08\u53EF\u9009\uFF09</span></h4><input id="review-comment" placeholder="\u8BB0\u5F55\u6838\u67E5\u610F\u89C1\uFF0C\u5C06\u8F93\u51FA\u5230\u300C\u6838\u67E5\u5907\u6CE8\u300D\u5F15\u811A\u2026"></div>'
        );
      }
      if (variables.length) {
        sideSections.push(
          '<div class="review-card"><h4><span>\u5F53\u524D\u84DD\u56FE\u53D8\u91CF</span><span>' + variables.length + " \u4E2A</span></h4>" + variables.map((v) => '<div class="review-kv"><span>' + escapeHtml(v.name) + '</span><code title="' + escapeHtml(formatInspectValue(v.value)) + '">' + escapeHtml(v.preview) + "</code></div>").join("") + "</div>"
        );
      }
      const rightCol = sideSections.length ? '<div style="display:grid;gap:8px">' + sideSections.join("") + "</div>" : '<div class="review-card"><h4><span>\u6838\u67E5\u63D0\u793A</span></h4><p class="hint">\u6682\u505C\u671F\u95F4\u4F60\u4ECD\u53EF\u81EA\u7531\u7F29\u653E/\u62D6\u52A8\u753B\u5E03\u3001\u70B9\u51FB\u4E0A\u6E38\u8282\u70B9\u67E5\u770B\u6BCF\u4E00\u6B65\u65E5\u5FD7\u4E0E\u8F93\u51FA\uFF0C\u786E\u8BA4\u65E0\u8BEF\u540E\u518D\u6062\u590D\u6267\u884C\u3002</p></div>';
      const images = extractImageRefs(pause);
      const mediaHtml = images.length ? '<div id="review-media" class="review-media">' + images.map((imgPath) => {
        const name = imgPath.split(/[\\/]/).pop() || imgPath;
        return '<div class="review-thumb-card" data-media-path="' + escapeHtml(imgPath) + '"><span title="' + escapeHtml(imgPath) + '">\u{1F5BC} ' + escapeHtml(name) + "</span></div>";
      }).join("") + "</div>" : "";
      bar.innerHTML = '<div class="review-head"><div class="review-title-group"><span class="review-badge">' + escapeHtml(reasonBadge) + "</span><strong>" + escapeHtml(pause.title) + '</strong></div><div class="review-actions"><button type="button" id="review-resume" class="button approve small" data-review-action="resume">' + icon("play") + '\u901A\u8FC7\u5E76\u7EE7\u7EED</button><button type="button" id="review-step" class="button secondary small" data-review-action="step">' + icon("step") + "\u5355\u6B65\u5230\u4E0B\u4E00\u8282\u70B9</button>" + (pause.reason === "gate" ? '<button type="button" id="review-reject" class="button danger small" data-review-action="reject">' + icon("close") + (pause.hasRejectBranch ? "\u9A73\u56DE\uFF08\u8D70\u9A73\u56DE\u5206\u652F\uFF09" : "\u9A73\u56DE\u5E76\u7EC8\u6B62") + "</button>" : "") + '<button type="button" id="review-stop" class="button secondary small" data-review-action="stop">' + icon("stop") + "\u505C\u6B62\u8FD0\u884C</button></div></div>" + (pause.note ? '<p class="review-note">' + escapeHtml(pause.note) + "</p>" : "") + mediaHtml + '<div class="review-grid">' + dataCard + rightCol + "</div>";
      bar.hidden = false;
      if (images.length && store.bridge.readMediaPreview) {
        const tabId = store.activeTab.id;
        const pauseId = pause.pauseId;
        for (const imgPath of images) {
          store.bridge.readMediaPreview(tabId, imgPath).then((url) => {
            if (!url || store.activePause?.pauseId !== pauseId) return;
            const card = bar.querySelector('[data-media-path="' + CSS.escape(imgPath) + '"]');
            if (card && !card.querySelector("img")) {
              const img = document.createElement("img");
              img.src = url;
              img.alt = imgPath.split(/[\\/]/).pop() || "preview";
              card.prepend(img);
            }
          }).catch(() => {
          });
        }
      }
    }
    function finishRun(runEntry, phase, message) {
      if (!runEntry) return;
      const tab = runEntry.tab;
      const level = phase === "completed" ? "good" : phase === "failed" ? "error" : "info";
      tab.activePause = null;
      if (tab === store.activeTab) store.activePause = null;
      store.status(phase === "completed" ? "\u6267\u884C\u5B8C\u6210" : phase === "failed" ? "\u6267\u884C\u51FA\u9519" : "\u5DF2\u505C\u6B62", level === "info" ? "" : level, tab);
      store.log(message, level, tab);
      if (store.runsByTab.get(tab.id) === runEntry) store.runsByTab.delete(tab.id);
      if (store.runsById.get(runEntry.id) === runEntry) store.runsById.delete(runEntry.id);
      const record = {
        runId: runEntry.id,
        tabId: tab.id,
        name: tab.graph.name || store.tabName(tab),
        phase,
        message,
        startedAt: runEntry.startedAt,
        elapsedMs: Math.round(performance.now() - runEntry.startedPerf)
      };
      Promise.resolve(store.bridge.recordRun?.(record)).then((list) => {
        if (Array.isArray(list)) {
          store.runHistory = list;
          renderRunHistory();
        }
      }).catch(() => {
      });
      renderReviewBar();
      callbacks.updateHeader();
      callbacks.renderTabs();
    }
    $("review-bar").addEventListener("click", (event) => {
      const button = event.target.closest("[data-review-action]");
      const currentRun = store.runsByTab.get(store.activeTab.id);
      if (!button || !currentRun || !store.activePause) return;
      const mode = button.dataset.reviewAction;
      const runId = currentRun.id;
      const pause = store.activePause;
      if (mode === "stop") {
        store.safe(() => store.bridge.stop(runId))();
        return;
      }
      const comment = $("review-comment")?.value?.trim() ?? "";
      const decision = {
        pauseId: pause.pauseId,
        action: mode === "reject" ? "reject" : "resume",
        stepOver: mode === "step",
        comment
      };
      if (decision.action === "resume" && pause.editable) {
        const overrideEl = $("review-override");
        if (overrideEl) {
          try {
            decision.overrideValue = parseOverrideValue(pause, overrideEl.value);
          } catch (error) {
            store.toast(error.message);
            return;
          }
        }
      }
      store.safe(() => store.bridge.resume(runId, decision))();
    });
    store.bridge.onEvent((event) => {
      const runEntry = store.runsById.get(event.runId);
      if (!runEntry) return;
      const tab = runEntry.tab;
      if (event.type === "node") {
        const scopeId = event.subgraphId ?? "";
        const scopeGraph = scopeId ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId) : tab.graph;
        const node = scopeGraph?.nodes?.find(({ id }) => id === event.nodeId);
        if (!node) return;
        recordNodeEvent(tab, event);
        if (tab === store.activeTab && scopeId === store.scopeKey()) canvas.refreshNodeProgress(node);
      } else if (event.type === "edge") {
        const scopeId = event.subgraphId ?? "";
        recordEdgeEvent(tab, event);
        if (tab === store.activeTab && scopeId === store.scopeKey()) {
          canvas.drawWires();
          schedulePulseRefresh();
        }
      } else if (event.type === "paused") {
        tab.activePause = event;
        store.status("\u7B49\u5F85\u4EBA\u5DE5\u6838\u67E5", "paused", tab);
        if (tab === store.activeTab) {
          store.activePause = event;
          if (event.subgraphId && store.scopeKey() !== event.subgraphId) {
            callbacks.onNavigateSubgraph?.(event.subgraphId);
          } else if (!event.subgraphId && store.subgraphStack.length) {
            callbacks.onExitSubgraph?.(0);
          }
          store.setSelection([event.nodeId]);
          store.selectedVariable = null;
          store.selectedSubgraph = null;
          store.inspectorTab = "progress";
          callbacks.render();
          renderReviewBar();
        } else {
          callbacks.renderTabs();
        }
      } else if (event.type === "resumed") {
        tab.activePause = null;
        store.status(tab.graph.demo ? "\u6F14\u793A\u8FD0\u884C\u4E2D" : "\u8FD0\u884C\u4E2D", "active", tab);
        if (tab === store.activeTab) {
          store.activePause = null;
          renderReviewBar();
        }
        callbacks.renderTabs();
      } else if (event.type === "log") {
        store.log(event.message, event.level, tab);
      } else if (event.type === "finished") {
        finishRun(runEntry, event.phase, event.message);
      }
    });
    $("run").onclick = async () => {
      const existing = store.runsByTab.get(store.activeTab.id);
      if (existing) {
        await store.bridge.stop(existing.id);
        return;
      }
      const runEntry = { id: crypto.randomUUID(), tab: store.activeTab, startedAt: Date.now(), startedPerf: performance.now() };
      store.runsByTab.set(store.activeTab.id, runEntry);
      store.runsById.set(runEntry.id, runEntry);
      store.activeTab.activePause = null;
      store.activePause = null;
      renderReviewBar();
      store.showConsole(true, "log");
      $("log").textContent = "";
      store.status(store.doc.demo ? "\u6F14\u793A\u8FD0\u884C\u4E2D" : "\u8FD0\u884C\u4E2D", "active");
      store.nodeRuns.clear();
      store.edgeFlows.clear();
      if (!store.getNode(store.selected)) store.setSelection([store.defaultSelectedNode(store.graph)]);
      store.selectedVariable = null;
      store.selectedSubgraph = null;
      store.inspectorTab = "progress";
      callbacks.render();
      try {
        await store.bridge.run(runEntry.tab.id, store.doc, runEntry.id);
      } catch (error) {
        if (store.runsById.has(runEntry.id)) finishRun(runEntry, "failed", error.message);
      }
    };
    Promise.resolve(store.bridge.runHistory?.()).then((list) => {
      if (Array.isArray(list)) {
        store.runHistory = list;
        renderRunHistory();
      }
    }).catch(() => {
    });
    return { finishRun, renderReviewBar, refreshDiagnostics, renderRunHistory };
  }

  // renderer/src/docks.js
  var STORAGE_KEY = "bpstudio.dockSizes";
  function readSavedSizes() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  function writeSavedSizes(sizes) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(sizes));
    } catch {
    }
  }
  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, Math.round(value)));
  }
  async function copyPlainText(text) {
    const value = String(text ?? "");
    if (!value) return false;
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch {
      }
    }
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.append(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
    }
    area.remove();
    return copied;
  }
  function extractConsoleText(store) {
    if (store.consoleTab === "diag") {
      const rows2 = [...document.querySelectorAll("#diagnostics .diag-row")];
      if (rows2.length) {
        return rows2.map((row) => [...row.querySelectorAll("span")].map((el) => el.textContent.trim()).filter(Boolean).join(" ")).join("\n");
      }
      return $("diagnostics")?.innerText?.trim() ?? "";
    }
    if (store.consoleTab === "history") {
      const rows2 = [...document.querySelectorAll("#run-history .history-row")];
      if (rows2.length) {
        return rows2.map((row) => [...row.children].map((el) => el.textContent.trim()).filter(Boolean).join(" \xB7 ")).join("\n");
      }
      return $("run-history")?.innerText?.trim() ?? "";
    }
    const rows = [...document.querySelectorAll("#log .log-row")];
    if (rows.length) {
      return rows.map((row) => [...row.children].map((el) => el.textContent.trim()).filter(Boolean).join(" ")).join("\n");
    }
    return $("log")?.innerText?.trim() ?? "";
  }
  function initDocks(store) {
    const rootStyle = document.documentElement.style;
    const saved = readSavedSizes();
    const applyVar = (name, px) => {
      if (typeof px === "number" && Number.isFinite(px) && px > 0) rootStyle.setProperty(name, px + "px");
      else rootStyle.removeProperty(name);
    };
    applyVar("--library-width", saved.library);
    applyVar("--inspector-width", saved.inspector);
    applyVar("--console-height", saved.console);
    applyVar("--subgraph-sidebar-width", saved.subgraph);
    function bindSplitter(id, options) {
      const handle = $(id);
      if (!handle) return;
      let dragState = null;
      handle.addEventListener("dblclick", () => {
        delete saved[options.key];
        writeSavedSizes(saved);
        applyVar(options.cssVar, null);
        store.toast(options.resetLabel);
      });
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragState = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startSize: options.measure()
        };
        handle.classList.add("dragging");
        document.body.classList.add("dock-resizing");
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener("pointermove", (event) => {
        if (!dragState || event.pointerId !== dragState.pointerId) return;
        const next = options.compute(dragState, event);
        saved[options.key] = next;
        applyVar(options.cssVar, next);
      });
      const stopDrag = (event) => {
        if (!dragState || event.pointerId !== dragState.pointerId) return;
        if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
        dragState = null;
        handle.classList.remove("dragging");
        document.body.classList.remove("dock-resizing");
        writeSavedSizes(saved);
      };
      handle.addEventListener("pointerup", stopDrag);
      handle.addEventListener("pointercancel", stopDrag);
    }
    bindSplitter("resize-library", {
      key: "library",
      cssVar: "--library-width",
      resetLabel: "\u5DF2\u6062\u590D\u8282\u70B9\u5E93\u9ED8\u8BA4\u5BBD\u5EA6",
      measure: () => document.querySelector(".library")?.getBoundingClientRect().width || 216,
      compute: (state, event) => {
        const wsWidth = document.querySelector(".workspace")?.getBoundingClientRect().width || window.innerWidth;
        const inspectorWidth = document.querySelector(".inspector")?.getBoundingClientRect().width || 293;
        const maxWidth = Math.max(200, Math.min(480, wsWidth - inspectorWidth - 260));
        return clamp(state.startSize + (event.clientX - state.startX), 156, maxWidth);
      }
    });
    bindSplitter("resize-inspector", {
      key: "inspector",
      cssVar: "--inspector-width",
      resetLabel: "\u5DF2\u6062\u590D\u5C5E\u6027\u9762\u677F\u9ED8\u8BA4\u5BBD\u5EA6",
      measure: () => document.querySelector(".inspector")?.getBoundingClientRect().width || 293,
      compute: (state, event) => {
        const wsWidth = document.querySelector(".workspace")?.getBoundingClientRect().width || window.innerWidth;
        const libraryWidth = document.querySelector(".library")?.getBoundingClientRect().width || 216;
        const maxWidth = Math.max(240, Math.min(560, wsWidth - libraryWidth - 260));
        return clamp(state.startSize - (event.clientX - state.startX), 210, maxWidth);
      }
    });
    bindSplitter("resize-console", {
      key: "console",
      cssVar: "--console-height",
      resetLabel: "\u5DF2\u6062\u590D\u8F93\u51FA\u9762\u677F\u9ED8\u8BA4\u9AD8\u5EA6",
      measure: () => {
        const el = document.querySelector(".console");
        return el?.classList.contains("collapsed") ? 42 : el?.getBoundingClientRect().height || 158;
      },
      compute: (state, event) => {
        const editorHeight = document.querySelector(".editor")?.getBoundingClientRect().height || window.innerHeight;
        const maxHeight = Math.max(120, editorHeight - 150);
        const next = clamp(state.startSize - (event.clientY - state.startY), 84, maxHeight);
        if (!store.consoleOpen && next > 64) store.showConsole(true);
        return next;
      }
    });
    bindSplitter("resize-subgraph", {
      key: "subgraph",
      cssVar: "--subgraph-sidebar-width",
      resetLabel: "\u5DF2\u6062\u590D\u5B50\u56FE\u53C2\u6570\u680F\u9ED8\u8BA4\u5BBD\u5EA6",
      measure: () => $("subgraph-inspector")?.getBoundingClientRect().width || 290,
      compute: (state, event) => {
        const layoutWidth = document.querySelector(".subgraph-layout")?.getBoundingClientRect().width || 900;
        const maxWidth = Math.max(240, Math.min(540, layoutWidth - 280));
        return clamp(state.startSize - (event.clientX - state.startX), 200, maxWidth);
      }
    });
  }

  // renderer/src/tabs.js
  function createTabs(store, canvas, dialogs, callbacks) {
    function updateSaveState() {
      const changed = store.dirty(store.activeTab);
      $("saved").classList.toggle("dirty", changed);
      $("saved").textContent = changed ? store.draftStored ? "\u8349\u7A3F\u5DF2\u7F13\u5B58" : "\u6709\u4FEE\u6539\uFF0C\u5F85\u4FDD\u5B58" : store.activeTab.file ? "\u6587\u4EF6\u5DF2\u4FDD\u5B58" : "\u672A\u4FDD\u5B58\u4E3A\u6587\u4EF6";
      $("saved").title = store.activeTab.file ?? "";
    }
    function updateHeader() {
      $("project-name").textContent = store.doc.name ?? "\u672A\u547D\u540D\u84DD\u56FE";
      $("workspace-button").title = store.activeTab.workspace ?? "\u9009\u62E9\u5DE5\u4F5C\u76EE\u5F55";
      const runningHere = store.runsByTab.has(store.activeTab.id);
      const runLabel = runningHere ? "\u505C\u6B62\u8FD0\u884C" : store.doc.demo ? "\u6F14\u793A\u8FD0\u884C" : "\u8FD0\u884C\u84DD\u56FE";
      $("run").innerHTML = icon(runningHere ? "stop" : "play") + runLabel;
      $("run-menu-action").textContent = runLabel;
      $("run").disabled = false;
      $("run").title = "";
      updateSaveState();
    }
    function renderTabs() {
      $("document-tabs").innerHTML = store.tabs.map((tab) => {
        const label = escapeHtml(store.tabName(tab));
        const running = store.runsByTab.has(tab.id);
        const paused = running && Boolean(tab.activePause);
        return '<div class="document-tab' + (tab === store.activeTab ? " active" : "") + '"><button type="button" class="document-select" role="tab" aria-selected="' + (tab === store.activeTab) + '" data-tab-id="' + escapeHtml(tab.id) + '" title="' + escapeHtml(tab.file ?? store.tabName(tab)) + '">' + icon("file") + '<span class="document-tab-label">' + label + "</span>" + (store.dirty(tab) ? '<i class="document-marker" title="\u672A\u4FDD\u5B58\u4FEE\u6539"></i>' : "") + (paused ? '<i class="document-marker paused" title="\u7B49\u5F85\u4EBA\u5DE5\u6838\u67E5"></i>' : running ? '<i class="document-marker running" title="\u6B63\u5728\u8FD0\u884C"></i>' : "") + '</button><button type="button" class="icon-btn" data-close-tab="' + escapeHtml(tab.id) + '" aria-label="\u5173\u95ED ' + label + '" title="\u5173\u95ED\u6807\u7B7E">' + icon("close") + "</button></div>";
      }).join("");
    }
    function captureTab(tab) {
      tab.viewsByScope ??= /* @__PURE__ */ new Map();
      tab.viewsByScope.set(store.scopeKey(), { ...store.view });
      Object.assign(tab, {
        graph: store.doc,
        subgraphStack: [...store.subgraphStack],
        selected: store.selected,
        selectedVariable: store.selectedVariable,
        selectedSubgraph: store.selectedSubgraph,
        selectedEdge: store.selectedEdge,
        inspectorTab: store.inspectorTab,
        view: store.view,
        logHtml: $("log").innerHTML,
        logOpen: !$("log").hidden
      });
    }
    function selectTab(tab) {
      if (tab === store.activeTab) return;
      captureTab(store.activeTab);
      store.activeTab = tab;
      store.doc = tab.graph;
      store.subgraphStack = [...tab.subgraphStack ?? []];
      store.syncScope();
      store.setSelection(tab.selected ? [tab.selected] : []);
      store.selectedVariable = tab.selectedVariable;
      store.selectedSubgraph = tab.selectedSubgraph ?? null;
      store.selectedEdge = tab.selectedEdge;
      store.inspectorTab = tab.inspectorTab;
      store.nodeRuns = tab.nodeRuns;
      store.edgeFlows = tab.edgeFlows;
      store.activePause = tab.activePause;
      store.history = tab.history;
      store.redoHistory = tab.redoHistory;
      const savedScopeView = tab.viewsByScope?.get(store.scopeKey());
      store.view = savedScopeView ? { ...savedScopeView } : tab.view ? { ...tab.view } : { x: 0, y: 0, scale: 1 };
      canvas.resetConnection();
      $("log").innerHTML = tab.logHtml;
      $("log").scrollTop = $("log").scrollHeight;
      store.showConsole(tab.logOpen);
      store.paintStatus(...tab.status);
      canvas.setView();
      callbacks.render();
      callbacks.renderReviewBar?.();
      if (!savedScopeView && !tab.view) canvas.fit();
      store.saveGraph();
      $("document-tabs").querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    function newTab() {
      let name = "\u672A\u547D\u540D\u84DD\u56FE";
      let index = 1;
      while (store.tabs.some((tab2) => tab2.graph.name === name)) name = "\u672A\u547D\u540D\u84DD\u56FE " + ++index;
      const tab = store.makeTab({ formatVersion: 1, name, variables: [], nodes: [store.graphNode("start", "flow.start", 0, 0)], edges: [] });
      store.tabs.push(tab);
      selectTab(tab);
    }
    function tabForProject(project) {
      const existing = store.tabs.find((tab2) => tab2.id === project.tabId);
      if (existing) return existing;
      const tab = store.makeTab(project.doc, { id: project.tabId, file: project.file, workspace: project.workspace });
      store.tabs.push(tab);
      return tab;
    }
    let recentRequest = 0;
    async function refreshRecentFiles() {
      const request = ++recentRequest;
      const list = $("recent-files");
      const empty = document.createElement("div");
      empty.className = "app-menu-empty";
      empty.textContent = "\u6B63\u5728\u68C0\u67E5\u2026";
      list.replaceChildren(empty);
      const entries = await Promise.resolve(store.bridge.recentFiles()).catch(() => null);
      if (request !== recentRequest) return;
      if (!entries?.length) {
        empty.textContent = entries ? "\u6682\u65E0\u8BB0\u5F55" : "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\u6700\u8FD1\u6587\u4EF6";
        return;
      }
      const rows = entries.map(({ id, name, detail }) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "menuitem");
        button.tabIndex = -1;
        button.title = detail;
        button.innerHTML = icon("file");
        const label = document.createElement("span");
        label.className = "recent-file-name";
        label.textContent = name;
        button.append(label);
        button.onclick = store.safe(() => openTab(id));
        return button;
      });
      list.replaceChildren(...rows);
    }
    async function openTab(recentId) {
      const id = crypto.randomUUID();
      const project = recentId ? await store.bridge.openRecent(id, recentId) : await store.bridge.open(id);
      if (project) selectTab(tabForProject(project));
    }
    function applyFileImport(tab, point, result) {
      if (!result) return;
      const { projects, nodes, errors } = result;
      const isOpen = store.tabs.includes(tab);
      if (nodes.length && isOpen) {
        const targetDoc = tab === store.activeTab ? store.doc : tab.graph;
        const targetScope = tab === store.activeTab ? store.graph : tab.graph;
        const before = JSON.stringify(targetDoc);
        const imported = nodes.map(({ typeId, config, name }, index) => store.graphNode(
          crypto.randomUUID(),
          typeId,
          Math.round(point.x + Math.floor(index / 3) * 250),
          Math.round(point.y + index % 3 * 244),
          config,
          name
        ));
        targetScope.nodes.push(...imported);
        store.checkpoint(before, tab);
        const selection = { selected: imported[0].id, selectedVariable: null, selectedSubgraph: null, selectedEdge: -1, inspectorTab: "properties" };
        if (tab === store.activeTab) {
          store.setSelection([imported[0].id]);
          store.selectedVariable = null;
          store.selectedSubgraph = null;
          store.selectedEdge = -1;
          store.inspectorTab = "properties";
          callbacks.render();
        } else Object.assign(tab, selection);
      }
      if (errors.length) {
        const logTab = isOpen ? tab : store.activeTab;
        for (const { name, message } of errors) store.log(name + " \xB7 " + message, "error", logTab);
        if (logTab === store.activeTab) store.showConsole(true);
        else logTab.logOpen = true;
      }
      const opened = projects.map(tabForProject);
      if (opened.length && !nodes.length && store.activeTab === tab) selectTab(opened.at(-1));
      store.saveGraph(true);
      const summary = [
        opened.length ? "\u5DF2\u6253\u5F00 " + new Set(opened).size + " \u4E2A\u84DD\u56FE" : "",
        nodes.length ? isOpen ? "\u5DF2\u6DFB\u52A0 " + nodes.length + " \u4E2A\u8282\u70B9" : "\u76EE\u6807\u84DD\u56FE\u5DF2\u5173\u95ED" : "",
        errors.length ? errors.length + " \u4E2A\u6587\u4EF6\u5BFC\u5165\u5931\u8D25" : ""
      ].filter(Boolean);
      if (summary.length) store.toast(summary.join(" \xB7 "));
    }
    async function saveTab(tab, saveAs = false) {
      if (tab.saving) return false;
      const snapshot = structuredClone(tab.graph);
      tab.saving = true;
      try {
        const project = await store.bridge.save(tab.id, snapshot, saveAs);
        if (!project) return false;
        tab.file = project.file;
        tab.workspace = project.workspace;
        tab.savedText = JSON.stringify(snapshot);
        store.saveGraph(true);
        updateHeader();
        renderTabs();
        store.toast("\u5DF2\u4FDD\u5B58 " + store.tabName(tab));
        return true;
      } finally {
        tab.saving = false;
      }
    }
    function duplicateTab(sourceTab) {
      if (!sourceTab) return;
      if (sourceTab === store.activeTab) captureTab(sourceTab);
      const copy = structuredClone(sourceTab.graph);
      const baseName = store.tabName(sourceTab) + " \u526F\u672C";
      let name = baseName;
      let index = 2;
      while (store.tabs.some((tab) => store.tabName(tab) === name || tab.graph?.name === name)) {
        name = baseName + " " + index++;
      }
      copy.name = name;
      const created = store.makeTab(copy, { dirty: true, workspace: sourceTab.workspace });
      const insertAt = store.tabs.indexOf(sourceTab);
      if (insertAt >= 0) store.tabs.splice(insertAt + 1, 0, created);
      else store.tabs.push(created);
      selectTab(created);
      store.toast("\u5DF2\u521B\u5EFA\u526F\u672C\u6807\u7B7E\u300C" + name + "\u300D");
    }
    async function closeTabsBatch(targets) {
      let skippedRunning = 0;
      for (const tab of [...targets]) {
        if (!store.tabs.includes(tab)) continue;
        if (store.runsByTab.has(tab.id)) {
          skippedRunning++;
          continue;
        }
        await closeTab(tab);
        if (store.tabs.includes(tab)) break;
      }
      if (skippedRunning > 0) {
        store.toast("\u5DF2\u8DF3\u8FC7 " + skippedRunning + " \u4E2A\u6B63\u5728\u8FD0\u884C\u7684\u6807\u7B7E");
      }
    }
    let tabMenuTargetId = null;
    function closeTabMenu() {
      const menu = $("tab-context-menu");
      if (menu) menu.hidden = true;
      tabMenuTargetId = null;
      for (const el of $("document-tabs").querySelectorAll(".document-tab.context-target")) {
        el.classList.remove("context-target");
      }
    }
    function openTabMenu(tab, clientX, clientY) {
      const menu = $("tab-context-menu");
      if (!menu || !tab) return;
      closeTabMenu();
      tabMenuTargetId = tab.id;
      const tabEl = $("document-tabs").querySelector('[data-tab-id="' + CSS.escape(tab.id) + '"]')?.closest(".document-tab");
      tabEl?.classList.add("context-target");
      const index = store.tabs.indexOf(tab);
      const isDesktop = store.bridge.platform === "desktop";
      const hasPath = Boolean(tab.file || tab.workspace);
      const canReveal = isDesktop && hasPath;
      const revealDisabledReason = !isDesktop ? "Web \u6D4F\u89C8\u5668\u65E0\u6CD5\u76F4\u63A5\u6253\u5F00\u7CFB\u7EDF\u6587\u4EF6\u7BA1\u7406\u5668\uFF0C\u8BF7\u4F7F\u7528\u684C\u9762\u7248" : "\u8BE5\u84DD\u56FE\u5C1A\u672A\u4FDD\u5B58\u4E3A\u672C\u5730\u6587\u4EF6\uFF0C\u8BF7\u5148\u4FDD\u5B58\u540E\u518D\u6253\u5F00";
      const running = store.runsByTab.has(tab.id);
      const hasOthers = store.tabs.length > 1;
      const hasRight = index >= 0 && index < store.tabs.length - 1;
      const hasSavedClean = store.tabs.some((t) => !store.dirty(t) && !store.runsByTab.has(t.id));
      const item = (op, label, { glyph = "", disabled = false, reason = "", kbd = "" } = {}) => '<button type="button" role="menuitem" tabindex="-1" data-tab-op="' + op + '"' + (disabled ? ' aria-disabled="true"' : "") + (reason ? ' data-disabled-reason="' + escapeHtml(reason) + '" title="' + escapeHtml(reason) + '"' : "") + ">" + (glyph ? icon(glyph) : '<span class="menu-item-spacer" aria-hidden="true"></span>') + "<span>" + escapeHtml(label) + "</span>" + (kbd ? '<kbd aria-hidden="true">' + escapeHtml(kbd) + "</kbd>" : "") + "</button>";
      menu.innerHTML = [
        item("reveal-file", "\u5728\u9ED8\u8BA4\u6587\u4EF6\u7BA1\u7406\u5668\u4E2D\u6253\u5F00", {
          glyph: "folder",
          disabled: !canReveal,
          reason: canReveal ? tab.file || tab.workspace : revealDisabledReason
        }),
        item("copy-path", "\u590D\u5236\u6587\u4EF6\u8DEF\u5F84", {
          glyph: "copy",
          disabled: !hasPath,
          reason: hasPath ? tab.file || tab.workspace : "\u8BE5\u84DD\u56FE\u5C1A\u672A\u4FDD\u5B58\uFF0C\u6682\u65E0\u6587\u4EF6\u8DEF\u5F84"
        }),
        '<div role="separator"></div>',
        item("save", "\u4FDD\u5B58", { glyph: "save", kbd: tab === store.activeTab ? "Ctrl+S" : "" }),
        item("save-as", "\u53E6\u5B58\u4E3A\u2026", { glyph: "file", kbd: tab === store.activeTab ? "Ctrl+Shift+S" : "" }),
        item("duplicate", "\u590D\u5236\u526F\u672C\u6807\u7B7E", { glyph: "plus" }),
        '<div role="separator"></div>',
        item("close", "\u5173\u95ED", {
          glyph: "close",
          disabled: running,
          reason: running ? "\u8BF7\u5148\u505C\u6B62\u6B64\u84DD\u56FE\u7684\u8FD0\u884C" : "",
          kbd: tab === store.activeTab ? "Ctrl+W" : ""
        }),
        item("close-others", "\u5173\u95ED\u5176\u4ED6\u6807\u7B7E", { disabled: !hasOthers }),
        item("close-right", "\u5173\u95ED\u53F3\u4FA7\u6807\u7B7E", { disabled: !hasRight }),
        item("close-saved", "\u5173\u95ED\u5DF2\u4FDD\u5B58\u7684\u6807\u7B7E", { disabled: !hasSavedClean })
      ].join("");
      menu.hidden = false;
      const rect = menu.getBoundingClientRect();
      const pad = 8;
      const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad));
      const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad));
      menu.style.left = left + "px";
      menu.style.top = top + "px";
      menu.focus({ preventScroll: true });
    }
    async function closeTab(tab) {
      if (!tab || tab.saving) return;
      if (store.runsByTab.has(tab.id)) throw new Error("\u8BF7\u5148\u505C\u6B62\u6B64\u84DD\u56FE\u7684\u8FD0\u884C");
      if (store.dirty(tab)) {
        const choice = await dialogs.confirmUnsavedTab(store.tabName(tab));
        if (choice === "cancel") return;
        if (choice === "save" && (!await saveTab(tab) || store.dirty(tab))) return;
      }
      await store.bridge.forget(tab.id);
      const index = store.tabs.indexOf(tab);
      if (index < 0) return;
      store.tabs.splice(index, 1);
      if (tab === store.activeTab) {
        if (store.tabs.length) selectTab(store.tabs[Math.min(index, store.tabs.length - 1)]);
        else newTab();
      } else store.saveGraph(true);
    }
    async function handleWindowBeforeClose() {
      const dirtyTabs = store.tabs.filter(store.dirty);
      if (!dirtyTabs.length) {
        await store.flushDraftSave();
        await store.bridge.allowClose?.();
        return;
      }
      const choice = await dialogs.confirmWindowClose(dirtyTabs.length);
      if (choice === "cancel") return;
      if (choice === "save") {
        for (const tab of dirtyTabs) {
          selectTab(tab);
          if (!await saveTab(tab) || store.dirty(tab)) return;
        }
      }
      await store.flushDraftSave();
      await store.bridge.allowClose?.();
    }
    $("document-tabs").addEventListener("click", (event) => {
      closeTabMenu();
      const close = event.target.closest("[data-close-tab]");
      const select = event.target.closest("[data-tab-id]");
      if (close) store.safe(() => closeTab(store.tabs.find((tab) => tab.id === close.dataset.closeTab)))();
      else if (select) selectTab(store.tabs.find((tab) => tab.id === select.dataset.tabId));
    });
    $("document-tabs").addEventListener("contextmenu", (event) => {
      const tabEl = event.target.closest(".document-tab");
      const tabId = tabEl?.querySelector("[data-tab-id]")?.dataset.tabId;
      const tab = tabId && store.tabs.find((item) => item.id === tabId);
      if (!tab) return;
      event.preventDefault();
      openTabMenu(tab, event.clientX, event.clientY);
    });
    $("document-tabs").addEventListener("scroll", closeTabMenu);
    $("tab-context-menu")?.addEventListener("click", store.safe(async (event) => {
      const btn = event.target.closest("[data-tab-op]");
      if (!btn) return;
      const tab = store.tabs.find((item) => item.id === tabMenuTargetId);
      const op = btn.dataset.tabOp;
      const disabled = btn.getAttribute("aria-disabled") === "true";
      const reason = btn.dataset.disabledReason || "";
      closeTabMenu();
      if (!tab) return;
      if (disabled) {
        if (reason) store.toast(reason);
        return;
      }
      if (op === "reveal-file") {
        const res = await store.bridge.revealTabFile?.(tab.id);
        if (res && !res.ok) store.toast(res.message || "\u65E0\u6CD5\u5728\u6587\u4EF6\u7BA1\u7406\u5668\u4E2D\u6253\u5F00");
      } else if (op === "copy-path") {
        const target = tab.file || tab.workspace;
        if (target && await copyPlainText(target)) store.toast("\u5DF2\u590D\u5236\u8DEF\u5F84\uFF1A" + target);
        else store.toast("\u590D\u5236\u8DEF\u5F84\u5931\u8D25");
      } else if (op === "save") {
        await saveTab(tab, false);
      } else if (op === "save-as") {
        await saveTab(tab, true);
      } else if (op === "duplicate") {
        duplicateTab(tab);
      } else if (op === "close") {
        await closeTab(tab);
      } else if (op === "close-others") {
        await closeTabsBatch(store.tabs.filter((item) => item !== tab));
      } else if (op === "close-right") {
        const idx = store.tabs.indexOf(tab);
        if (idx >= 0) await closeTabsBatch(store.tabs.slice(idx + 1));
      } else if (op === "close-saved") {
        await closeTabsBatch(store.tabs.filter((item) => !store.dirty(item)));
      }
    }));
    $("tab-context-menu")?.addEventListener("keydown", (event) => {
      const menu = $("tab-context-menu");
      if (!menu || menu.hidden) return;
      const items = [...menu.querySelectorAll('button[role="menuitem"]')];
      const current = items.indexOf(document.activeElement);
      if (event.key === "Escape") {
        event.preventDefault();
        closeTabMenu();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = (current + delta + items.length) % items.length;
        items[next]?.focus();
      }
    });
    document.addEventListener("pointerdown", (event) => {
      const menu = $("tab-context-menu");
      if (menu && !menu.hidden && !menu.contains(event.target)) closeTabMenu();
    });
    window.addEventListener("blur", closeTabMenu);
    window.addEventListener("resize", closeTabMenu);
    $("new").onclick = $("new-tab").onclick = newTab;
    $("open").onclick = store.safe(() => openTab());
    $("import-files").onclick = store.safe(async () => {
      const tab = store.activeTab;
      const point = canvas.centerPoint();
      applyFileImport(tab, point, await store.bridge.pickImportFiles(tab.id));
    });
    $("export").onclick = store.safe(() => saveTab(store.activeTab));
    $("save-as").onclick = store.safe(() => saveTab(store.activeTab, true));
    $("workspace-button").onclick = store.safe(async () => {
      const tab = store.activeTab;
      const result = await store.bridge.workspace(tab.id);
      if (result) {
        tab.workspace = result;
        if (tab === store.activeTab) {
          canvas.clearMediaCache();
          canvas.renderNodes();
        }
        updateHeader();
        store.toast("\u5DF2\u8BBE\u5B9A\u5DE5\u4F5C\u76EE\u5F55");
      }
    });
    return {
      updateHeader,
      updateSaveState,
      renderTabs,
      selectTab,
      newTab,
      openTab,
      refreshRecentFiles,
      saveTab,
      closeTab,
      applyFileImport,
      handleWindowBeforeClose
    };
  }

  // renderer/src/app-menu.js
  function nextIndex(key, index, length) {
    if (key === "Home") return 0;
    if (key === "End") return length - 1;
    const offset = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
    return (index + offset + length) % length;
  }
  function initAppMenu(menuBar, onOpen) {
    const triggers = [...menuBar.querySelectorAll("[aria-haspopup='menu']")];
    const popups = new Map(triggers.map((trigger) => [trigger, document.getElementById(trigger.getAttribute("aria-controls"))]));
    const commands = new Map([...menuBar.querySelectorAll("[data-menu-action]")].map((item) => [item, document.getElementById(item.dataset.menuAction)]));
    let openTrigger = null;
    function items(trigger) {
      return [...popups.get(trigger).querySelectorAll("button")];
    }
    function syncItems() {
      if (!openTrigger) return;
      for (const item of items(openTrigger)) {
        const command = commands.get(item);
        if (!command) continue;
        item.setAttribute("aria-disabled", String(command.disabled));
        if (item.dataset.menuState) {
          item.setAttribute("aria-checked", command.getAttribute(item.dataset.menuState));
        }
      }
    }
    function setTabStop(trigger) {
      for (const button of triggers) button.tabIndex = button === trigger ? 0 : -1;
    }
    function close(restoreFocus = false) {
      if (!openTrigger) return;
      const trigger = openTrigger;
      openTrigger = null;
      trigger.setAttribute("aria-expanded", "false");
      popups.get(trigger).hidden = true;
      if (restoreFocus) trigger.focus();
    }
    function open(trigger, index = 0) {
      close();
      openTrigger = trigger;
      setTabStop(trigger);
      trigger.setAttribute("aria-expanded", "true");
      const popup = popups.get(trigger);
      onOpen?.(popup);
      popup.hidden = false;
      syncItems();
      items(trigger).at(index).focus();
    }
    menuBar.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      if (popups.has(button)) {
        if (openTrigger === button) close(true);
        else open(button);
        return;
      }
      syncItems();
      if (button.getAttribute("aria-disabled") === "true") {
        event.stopPropagation();
        return;
      }
      close(menuBar.contains(document.activeElement));
      commands.get(button)?.click();
    }, { capture: true });
    menuBar.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key;
      const trigger = openTrigger ?? event.target;
      if (!popups.has(trigger)) return;
      const popupFocused = popups.get(trigger).contains(event.target);
      if (key === "Tab") {
        if (openTrigger) close(popupFocused);
        return;
      }
      if (key === "Escape" && openTrigger) {
        event.stopPropagation();
        close(true);
        return;
      }
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
      event.preventDefault();
      if (popupFocused && !["ArrowLeft", "ArrowRight"].includes(key)) {
        const entries = items(trigger);
        entries[nextIndex(key, entries.indexOf(event.target), entries.length)].focus();
        return;
      }
      if (key === "ArrowDown" || key === "ArrowUp") {
        open(trigger, key === "ArrowDown" ? 0 : -1);
        return;
      }
      const next = triggers[nextIndex(key, triggers.indexOf(trigger), triggers.length)];
      if (openTrigger) open(next);
      else next.focus();
    });
    document.addEventListener("focusin", (event) => {
      if (popups.has(event.target)) setTabStop(event.target);
      if (!menuBar.contains(event.target)) close();
    });
    document.addEventListener("pointerdown", (event) => {
      if (!menuBar.contains(event.target)) close();
    });
    window.addEventListener("blur", () => close());
    const observer = new MutationObserver(syncItems);
    for (const command of commands.values()) {
      observer.observe(command, { attributeFilter: ["disabled", "aria-pressed", "aria-expanded"] });
    }
  }

  // renderer/src/main.js
  async function mount() {
    const bridge = window.blueprint;
    if (!bridge) throw new Error("\u8BF7\u4ECE\u684C\u9762\u5E94\u7528\u6216\u53D7\u652F\u6301\u7684\u6D4F\u89C8\u5668\u542F\u52A8 BP Studio");
    const catalogData = await bridge.catalog();
    const portsSdk = window.blueprintPorts;
    const store = createStore(bridge, catalogData, portsSdk);
    try {
      store.settingsSnapshot = await bridge.settings();
    } catch {
    }
    const staticIcons = {
      "search-icon": "search",
      "library-hint-icon": "cursor",
      "canvas-icon": "grid",
      "console-icon": "console",
      "console-chevron": "chevron",
      undo: "undo",
      redo: "redo",
      fit: "fit",
      "copy-console": "copy",
      clear: "clear",
      "auto-layout": "layout",
      "add-comment": "comment",
      "toggle-snap": "snap",
      "zoom-in": "plus",
      "zoom-out": "minus",
      "toggle-library": "list",
      "toggle-inspector": "grid",
      "close-library": "close",
      "close-inspector": "close",
      "new-tab": "plus",
      "add-variable": "plus",
      "add-subgraph": "plus"
    };
    for (const [id, glyph] of Object.entries(staticIcons)) {
      if ($(id)) $(id).innerHTML = icon(glyph);
    }
    const paletteStyle = document.createElement("style");
    function syncWirePalette() {
      paletteStyle.textContent = Object.values(store.wireTypes).filter(([slug, , color]) => /^[a-z0-9-]+$/.test(slug) && /^#[a-f0-9]{6}$/i.test(color)).map(([slug, , color]) => ".wire-type-" + slug + "{--wire-color:" + color + "}").join("");
    }
    syncWirePalette();
    document.head.append(paletteStyle);
    const session = await store.readSession();
    store.tabs = session.tabs;
    store.activeTab = store.tabs.find(({ id }) => id === session.activeId) ?? store.tabs[0];
    store.doc = store.activeTab.graph;
    store.subgraphStack = [...store.activeTab.subgraphStack ?? []];
    store.syncScope();
    store.setSelection(store.activeTab.selected ? [store.activeTab.selected] : []);
    store.nodeRuns = store.activeTab.nodeRuns;
    store.edgeFlows = store.activeTab.edgeFlows;
    store.history = store.activeTab.history;
    store.redoHistory = store.activeTab.redoHistory;
    let canvas;
    let dialogs;
    let inspector;
    let tabsApi;
    let runtimeApi;
    function render() {
      tabsApi.updateHeader();
      tabsApi.renderTabs();
      inspector.renderVariableList();
      inspector.renderSubgraphList();
      canvas.renderNodes();
      inspector.renderInspector();
      store.syncHistory();
    }
    function enterSubgraphScope(sgId) {
      const res = store.enterSubgraph(sgId);
      if (!res) {
        store.toast("\u627E\u4E0D\u5230\u5BF9\u5E94\u7684\u5B50\u84DD\u56FE\u5B9A\u4E49");
        return;
      }
      canvas.resetConnection();
      canvas.setView();
      render();
      if (!res.restored) canvas.fit();
    }
    function exitSubgraphScope(depth) {
      const res = store.exitToDepth(depth);
      if (res.unchanged) return;
      canvas.resetConnection();
      canvas.setView();
      render();
      if (!res.restored) canvas.fit();
    }
    canvas = createCanvas(store, {
      render,
      onSelectChange: () => {
        inspector.renderVariableList();
        inspector.renderSubgraphList();
        inspector.renderInspector();
      },
      onProgressRefresh: (node) => inspector.refreshProgressPanel(node),
      onConfigChange: (node, id) => inspector.syncConfigControl(node, id),
      onOpenSubgraph: (node) => {
        const id = node?.config?.subgraphId;
        if (!id || !store.getSubgraph(id)) {
          store.toast("\u8BF7\u5148\u5728\u53F3\u4FA7\u5C5E\u6027\u9762\u677F\u9009\u62E9\u8981\u8C03\u7528\u7684\u5B50\u84DD\u56FE");
          return;
        }
        enterSubgraphScope(id);
      },
      onExitSubgraph: exitSubgraphScope
    });
    dialogs = createDialogs(store, {
      render,
      onCatalogChange: () => {
        syncWirePalette();
        inspector.renderCatalog();
        render();
        runtimeApi?.refreshDiagnostics();
      }
    });
    inspector = createInspector(store, canvas, dialogs, { render, onEnterSubgraph: enterSubgraphScope });
    tabsApi = createTabs(store, canvas, dialogs, {
      render,
      renderReviewBar: () => runtimeApi?.renderReviewBar()
    });
    runtimeApi = createRuntime(store, canvas, {
      render,
      updateHeader: () => tabsApi.updateHeader(),
      renderTabs: () => tabsApi.renderTabs(),
      onNavigateSubgraph: enterSubgraphScope,
      onExitSubgraph: exitSubgraphScope
    });
    store.onSaveStateChange = () => {
      tabsApi.updateSaveState();
      tabsApi.renderTabs();
      runtimeApi?.refreshDiagnostics();
    };
    function recall(from, to) {
      if (!from.length) return;
      to.push(store.snapshotDoc());
      store.doc = JSON.parse(from.pop());
      store.syncScope();
      store.setSelection([...store.selectedNodes]);
      if (!store.getVariable(store.selectedVariable)) store.selectedVariable = null;
      if (!store.getSubgraph(store.selectedSubgraph)) store.selectedSubgraph = null;
      store.selectedEdge = -1;
      canvas.resetConnection();
      store.saveGraph();
      render();
    }
    $("undo").onclick = () => recall(store.history, store.redoHistory);
    $("redo").onclick = () => recall(store.redoHistory, store.history);
    if ($("menu-select-all")) $("menu-select-all").onclick = () => canvas.selectAll();
    if ($("menu-copy")) $("menu-copy").onclick = () => canvas.copySelected();
    if ($("menu-cut")) $("menu-cut").onclick = () => canvas.cutSelected();
    if ($("menu-paste")) $("menu-paste").onclick = () => canvas.pasteClipboard();
    if ($("menu-duplicate")) $("menu-duplicate").onclick = () => canvas.duplicateSelected();
    if ($("menu-delete")) $("menu-delete").onclick = () => canvas.deleteSelection();
    if ($("menu-collapse-subgraph")) $("menu-collapse-subgraph").onclick = () => canvas.collapseSelection();
    $("auto-layout").onclick = () => canvas.runAutoLayout();
    $("add-comment").onclick = () => canvas.addCommentBox();
    $("toggle-snap").onclick = () => {
      store.snapGrid = !store.snapGrid;
      $("toggle-snap").setAttribute("aria-pressed", String(store.snapGrid));
      store.toast(store.snapGrid ? "\u5DF2\u5F00\u542F 10px \u7F51\u683C\u5438\u9644" : "\u5DF2\u5173\u95ED\u7F51\u683C\u5438\u9644");
    };
    $("service-settings").onclick = store.safe(() => dialogs.openSettingsDialog("agents"));
    if ($("plugin-settings")) $("plugin-settings").onclick = store.safe(() => dialogs.openSettingsDialog("plugins"));
    $("toggle-console").onclick = () => store.showConsole(!store.consoleOpen);
    $("copy-console").onclick = store.safe(async () => {
      const selection = String(window.getSelection?.() ?? "");
      const consoleRoot = $("log").closest(".console");
      const selectedInsideConsole = Boolean(selection && consoleRoot?.contains(window.getSelection()?.anchorNode));
      const text = selectedInsideConsole ? selection : extractConsoleText(store);
      if (!text) {
        store.toast("\u5F53\u524D\u8F93\u51FA\u9762\u677F\u6CA1\u6709\u53EF\u590D\u5236\u7684\u6587\u5B57");
        return;
      }
      const ok = await copyPlainText(text);
      if (!ok) throw new Error("\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u9009\u4E2D\u540E\u6309 Ctrl+C");
      const lines = text.split(/\r?\n/).length;
      store.toast(selectedInsideConsole ? "\u5DF2\u590D\u5236\u9009\u4E2D\u6587\u5B57" : "\u5DF2\u590D\u5236\u8F93\u51FA\u9762\u677F\uFF08" + lines + " \u884C\uFF09");
    });
    $("clear").onclick = () => {
      $("log").textContent = "";
    };
    $("toggle-library").onclick = () => {
      document.body.classList.remove("inspector-open");
      document.body.classList.toggle("library-open");
    };
    $("toggle-inspector").onclick = () => {
      document.body.classList.remove("library-open");
      document.body.classList.toggle("inspector-open");
    };
    $("close-library").onclick = () => document.body.classList.remove("library-open");
    $("close-inspector").onclick = () => document.body.classList.remove("inspector-open");
    const viewport = canvas.viewport;
    viewport.addEventListener("dragover", (event) => {
      if (event.dataTransfer.types.includes("text/blueprint-node") || event.dataTransfer.types.includes("text/blueprint-variable") || event.dataTransfer.types.includes("text/blueprint-subgraph")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }
    });
    viewport.addEventListener("drop", (event) => {
      const sgId = event.dataTransfer.getData("text/blueprint-subgraph");
      if (sgId) {
        event.preventDefault();
        canvas.addSubgraphCall(sgId, canvas.screenToWorld(...canvas.viewportPoint(event)));
        return;
      }
      const variable = store.getVariable(event.dataTransfer.getData("text/blueprint-variable"));
      if (variable) {
        event.preventDefault();
        const point = canvas.viewportPoint(event);
        if (event.ctrlKey || event.metaKey || event.altKey) canvas.addVariableNode(variable, event.altKey ? "set" : "get", canvas.screenToWorld(...point));
        else canvas.openVariableMenu(variable, ...point);
        return;
      }
      const typeId = event.dataTransfer.getData("text/blueprint-node");
      if (!store.registry[typeId] || store.registry[typeId].variableAccess) return;
      event.preventDefault();
      canvas.addNode(typeId, canvas.screenToWorld(...canvas.viewportPoint(event)));
    });
    const fileDropHint = $("file-drop-hint");
    const hideFileDropHint = () => {
      fileDropHint.hidden = true;
    };
    document.addEventListener("dragover", (event) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      fileDropHint.hidden = false;
    });
    document.addEventListener("dragleave", (event) => {
      if (!event.relatedTarget) hideFileDropHint();
    });
    document.addEventListener("drop", (event) => {
      hideFileDropHint();
      const files = [...event.dataTransfer.files];
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      const tab = store.activeTab;
      const point = viewport.contains(event.target) ? canvas.screenToWorld(...canvas.viewportPoint(event)) : canvas.centerPoint();
      store.safe(async () => tabsApi.applyFileImport(tab, point, await bridge.dropFiles(tab.id, files)))();
    }, { capture: true });
    window.addEventListener("blur", hideFileDropHint);
    window.addEventListener("pagehide", () => {
      store.flushDraftSave();
    });
    document.addEventListener("keydown", (event) => {
      if (event.target.closest?.("dialog[open]")) return;
      if ((event.ctrlKey || event.metaKey) && !store.drag) {
        const key = event.key.toLowerCase();
        const operation = { t: "new", o: "open", s: event.shiftKey ? "save-as" : "export" }[key];
        if (operation || key === "w") {
          event.preventDefault();
          if (event.repeat) return;
          if (operation) $(operation).click();
          else store.safe(() => tabsApi.closeTab(store.activeTab))();
          return;
        }
      }
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "g" && !event.target.closest?.(".inspector, .library, .console, .review-bar") && !event.target.matches?.("input,textarea,[contenteditable]")) {
        event.preventDefault();
        canvas.collapseSelection();
        return;
      }
      if (event.target.matches("input,textarea,select,[contenteditable]")) return;
      if (event.key === "Escape") {
        if (canvas.cancelActiveMarquee()) {
          event.preventDefault();
          return;
        }
        store.selectedEdge = -1;
        if (store.drag?.kind === "wire") {
          const pointer = store.drag.pointer;
          store.drag = null;
          viewport.classList.remove("wiring");
          if (viewport.hasPointerCapture(pointer)) viewport.releasePointerCapture(pointer);
        }
        canvas.resetConnection();
        canvas.renderNodes();
        document.body.classList.remove("library-open", "inspector-open");
      }
      if (store.drag?.kind === "wire" || store.drag?.kind === "marquee") return;
      if (event.key === "/") {
        event.preventDefault();
        if (store.libraryTab !== "nodes") inspector.showLibrary("nodes");
        document.body.classList.remove("inspector-open");
        document.body.classList.add("library-open");
        $("search").focus();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) recall(store.redoHistory, store.history);
        else recall(store.history, store.redoHistory);
      }
      if (event.key === "Enter" && event.target.closest(".node-head")) {
        store.selected = event.target.closest("[data-card]").dataset.card;
        store.selectedVariable = null;
        store.selectedEdge = -1;
        if (store.inspectorTab !== "progress") store.inspectorTab = "properties";
        render();
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        canvas.runAutoLayout();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
        const k = event.key.toLowerCase();
        const hasTextSelection = String(window.getSelection?.() ?? "").length > 0;
        const insidePanel = Boolean(event.target.closest?.(".console, .inspector, .review-bar"));
        if (k === "a") {
          if (insidePanel) return;
          event.preventDefault();
          canvas.selectAll();
          return;
        }
        if ((k === "c" || k === "x") && (hasTextSelection || insidePanel)) return;
        if (k === "c" && canvas.copySelected()) {
          event.preventDefault();
          return;
        }
        if (k === "x" && canvas.cutSelected()) {
          event.preventDefault();
          return;
        }
        if (k === "v" && canvas.pasteClipboard()) {
          event.preventDefault();
          return;
        }
        if (k === "d" && canvas.duplicateSelected()) {
          event.preventDefault();
          return;
        }
        if (k === "g") {
          event.preventDefault();
          canvas.collapseSelection();
          return;
        }
      }
      if (event.altKey && event.key === "ArrowLeft" && store.subgraphStack.length > 0) {
        event.preventDefault();
        exitSubgraphScope(store.subgraphStack.length - 1);
        return;
      }
      if (event.key.toLowerCase() === "c" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        canvas.addCommentBox();
        return;
      }
      if (event.key === "F9" && store.getNode(store.selected)) {
        event.preventDefault();
        canvas.toggleBreakpoint(store.selected);
        return;
      }
      if (event.key !== "Delete") return;
      canvas.deleteSelection();
    });
    bridge.onBeforeClose?.(() => {
      store.safe(() => tabsApi.handleWindowBeforeClose())();
    });
    initAppMenu($("app-menu"), (popup) => {
      if (popup.id === "file-menu") void tabsApi.refreshRecentFiles();
      if (popup.id === "edit-menu") {
        const hasNodes = store.graph.nodes.length > 0;
        const hasSel = store.selectedNodes.size > 0 || Boolean(store.selected);
        const hasDeletable = hasSel || store.selectedEdge >= 0;
        const hasClip = Boolean(store.clipboard?.nodes?.length);
        $("menu-select-all")?.setAttribute("aria-disabled", String(!hasNodes));
        $("menu-copy")?.setAttribute("aria-disabled", String(!hasSel));
        $("menu-cut")?.setAttribute("aria-disabled", String(!hasSel));
        $("menu-paste")?.setAttribute("aria-disabled", String(!hasClip));
        $("menu-duplicate")?.setAttribute("aria-disabled", String(!hasSel));
        $("menu-delete")?.setAttribute("aria-disabled", String(!hasDeletable));
        $("menu-collapse-subgraph")?.setAttribute("aria-disabled", String(!hasSel));
      }
    });
    initDocks(store);
    inspector.renderCatalog();
    render();
    canvas.fit();
    store.saveGraph(true);
  }
  mount().catch((error) => {
    const message = document.getElementById("toast");
    message.textContent = error.message;
    message.hidden = false;
  });
})();

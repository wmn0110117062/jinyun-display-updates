"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DEBUG_PORT = Number(process.env.JINYUN_DEBUG_PORT || 9222);
const HOME_URL = "https://xinyun.5899.ws/";
const PRIMARY_GAME = "戰神賽特2覺醒之力";
// 大廳實際顯示名稱；使用完整名稱可避免誤點清單中的舊版「雷神之錘」。
const TUESDAY_MAINTENANCE_GAME = "雷神之錘 II：雷霆風暴";
const IDLE_THRESHOLD_MS = 30 * 60 * 1000;
const POLL_INTERVAL_MS = 5000;
const MIN_DEMO_BALANCE = 10;
const RELLOGIN_HELPER = path.join(__dirname, "invoke_relogin.ps1");
const IDLE_HELPER = path.join(__dirname, "get_idle_ms.ps1");
const PORTABLE_ROOT = path.resolve(__dirname, "..");
const DISPLAY_REQUEST_PATH = path.join(PORTABLE_ROOT, "display.request");
const LOG_PATH = path.join(__dirname, "display_automation.log");
const RUN_NOW = process.argv.includes("--run-now");
const ONCE = process.argv.includes("--once");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => {
  const time = new Date().toLocaleTimeString("zh-TW", { hour12: false });
  const line = `[${time}] ${message}\n`;
  process.stdout.write(line);
  try { fs.appendFileSync(LOG_PATH, line, "utf8"); } catch { /* best effort */ }
};

function getScheduledGame(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  const hour = Number(parts.hour);
  const inTuesdayMaintenance = parts.weekday === "Tue" && hour >= 10 && hour < 12;
  return inTuesdayMaintenance ? TUESDAY_MAINTENANCE_GAME : PRIMARY_GAME;
}

function runPowerShell(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `PowerShell 結束碼：${code}`));
    });
  });
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.contexts = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Runtime.executionContextCreated") {
        this.contexts.set(message.params.context.id, message.params.context);
        return;
      }
      if (message.method === "Runtime.executionContextDestroyed") {
        this.contexts.delete(message.params.executionContextId);
        return;
      }
      if (message.method === "Runtime.executionContextsCleared") {
        this.contexts.clear();
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
    });
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    await this.send("Runtime.enable");
    await this.send("Page.enable");
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, contextId) {
    const params = { expression, awaitPromise: true, returnByValue: true };
    if (contextId !== undefined) params.contextId = contextId;
    const result = await this.send("Runtime.evaluate", params);
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || "頁面程式執行失敗");
    }
    return result.result.value;
  }

  close() {
    this.socket?.close();
  }
}

async function connectToPage() {
  const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
  const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
  if (!page) throw new Error("找不到金運登入工具的網頁除錯介面");
  const client = new CdpClient(page.webSocketDebuggerUrl);
  await client.connect();
  return client;
}

async function getIdleMs() {
  return Number(await runPowerShell(IDLE_HELPER));
}

async function invokeRelogin() {
  const output = await runPowerShell(RELLOGIN_HELPER);
  if (!output.includes("RELOGIN_INVOKED")) throw new Error("重新自動登入按鈕未成功觸發");
}

function consumeDisplayRequest() {
  try {
    if (!fs.existsSync(DISPLAY_REQUEST_PATH)) return null;
    const request = fs.readFileSync(DISPLAY_REQUEST_PATH, "utf8").trim();
    fs.unlinkSync(DISPLAY_REQUEST_PATH);
    if (request === "primary") return "primary";
    if (request === "alternate") return "alternate";
    return "scheduled";
  } catch (error) {
    log(`讀取展示按鈕請求失敗：${error.message}`);
    return null;
  }
}

async function ensureDisplayButton(client) {
  return client.evaluate(`(() => {
    document.getElementById("jinyun-display-button")?.remove();
    document.getElementById("jinyun-delete-button")?.remove();
    return 0;
  })()`);
}

async function setButtonStatus(client, text) {
  void client;
  void text;
}

async function waitForLobby(client, targetGame) {
  await client.send("Page.navigate", { url: HOME_URL });
  const deadline = Date.now() + 90000;
  let reloginInvoked = false;
  let noCloseSince = 0;
  while (Date.now() < deadline) {
    const state = await client.evaluate(`(() => {
      const visible = (element) => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
      };
      const text = document.body?.innerText || "";
      const ageGate = text.includes("未滿十八歲禁止進入");
      const closeButtons = ageGate ? [] : [...document.querySelectorAll("button, [role='button']")]
        .filter(visible)
        .filter((element) => ["✕", "×"].includes((element.textContent || "").trim()));
      return {
        loginRequired: text.includes("玩家登入"),
        ageGate,
        lobbyReady: text.includes("熱門遊戲") && text.includes(${JSON.stringify(targetGame)}),
        closeCount: closeButtons.length,
      };
    })()`);
    if (state.ageGate) throw new Error("AGE_CONFIRMATION_REQUIRED");
    if (state.loginRequired && !reloginInvoked) {
      log("Session 已失效，觸發重新自動登入");
      await invokeRelogin();
      reloginInvoked = true;
      await sleep(1500);
      continue;
    }
    if (state.closeCount > 0) {
      await client.evaluate(`(() => {
        const visible = (element) => {
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
        };
        const buttons = [...document.querySelectorAll("button, [role='button']")]
          .filter(visible)
          .filter((element) => ["✕", "×"].includes((element.textContent || "").trim()));
        buttons[buttons.length - 1]?.click();
      })()`);
      noCloseSince = 0;
      await sleep(1200);
      continue;
    }
    if (state.lobbyReady) {
      if (!noCloseSince) noCloseSince = Date.now();
      if (Date.now() - noCloseSince >= 2500) return;
    }
    await sleep(500);
  }
  throw new Error("回到主大廳逾時");
}

async function clickTargetGame(client, targetGame) {
  const result = await client.evaluate(`(() => {
    const name = ${JSON.stringify(targetGame)};
    const visible = (element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
    };
    const candidates = [...document.querySelectorAll("a, button")]
      .filter(visible)
      .filter((element) => (element.innerText || element.textContent || "").includes(name));
    const target = candidates.find((element) => element.closest(".swiper-slide")) || candidates[candidates.length - 1];
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!result) throw new Error(`熱門遊戲中找不到${targetGame}`);
}

function isGameFrameUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return /^play\.godee/i.test(url.hostname) ||
      /^ts2gamesite\.royalgaming777\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

async function getGameFrame(client) {
  const tree = await client.send("Page.getFrameTree");
  const frames = [];
  const visit = (node, depth = 0) => {
    frames.push({ ...node.frame, depth });
    for (const child of node.childFrames || []) visit(child, depth + 1);
  };
  visit(tree.frameTree);
  return frames
    .filter((frame) => frame.depth > 0 && isGameFrameUrl(frame.url))
    .sort((left, right) => right.depth - left.depth)[0];
}

async function waitForGameContext(client, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastContextRefresh = 0;
  while (Date.now() < deadline) {
    const frame = await getGameFrame(client);
    if (frame) {
      let context = [...client.contexts.values()].find((item) =>
        item.auxData?.frameId === frame.id && item.auxData?.isDefault === true);
      if (!context && Date.now() - lastContextRefresh >= 2000) {
        // Qt WebEngine 跨來源 iframe 重新導向時，偶爾不會送出新的 context 事件。
        // 重新啟用 Runtime 會重送目前所有 execution contexts。
        lastContextRefresh = Date.now();
        client.contexts.clear();
        await client.send("Runtime.disable");
        await client.send("Runtime.enable");
        await sleep(150);
        context = [...client.contexts.values()].find((item) =>
          item.auxData?.frameId === frame.id && item.auxData?.isDefault === true);
      }
      if (context) {
        const ready = await client.evaluate(`(() => ({
          readyState: document.readyState,
          cocosReady: Boolean(window.cc?.director?.getScene?.()),
          canvasCount: [...document.querySelectorAll("canvas")].filter((canvas) => {
            const box = canvas.getBoundingClientRect();
            return box.width > 0 && box.height > 0;
          }).length
        }))()`, context.id);
        // 部分 RSG 遊戲會長時間維持 interactive，但 Canvas 與 Cocos 場景已可操作。
        if (ready.canvasCount > 0 || ready.cocosReady) {
          return { frame, context };
        }
      }
    }
    await sleep(250);
  }
  throw new Error("遊戲 Canvas 載入逾時");
}

async function getFrameRect(client) {
  const rect = await client.evaluate(`(() => {
    const frames = [...document.querySelectorAll("iframe")].map((element) => {
      const box = element.getBoundingClientRect();
      let preferred = false;
      try {
        const host = new URL(element.src).hostname;
        preferred = /^play\\.godee/i.test(host) ||
          /^ts2gamesite\\.royalgaming777\\.com$/i.test(host);
      } catch {}
      return { element, box, preferred, area: box.width * box.height };
    }).filter((item) => item.box.width > 0 && item.box.height > 0);
    const selected = frames.find((item) => item.preferred) ||
      frames.sort((left, right) => right.area - left.area)[0];
    const frame = selected?.element;
    if (!frame) return null;
    const box = selected.box;
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  })()`);
  if (!rect) throw new Error("找不到遊戲 iframe 尺寸");
  return rect;
}

async function clickRelative(client, rect, xRatio, yRatio) {
  const x = rect.x + rect.width * xRatio;
  const y = rect.y + rect.height * yRatio;
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function dragRelative(client, rect, fromXRatio, fromYRatio, toXRatio, toYRatio) {
  const from = {
    x: rect.x + rect.width * fromXRatio,
    y: rect.y + rect.height * fromYRatio,
  };
  const to = {
    x: rect.x + rect.width * toXRatio,
    y: rect.y + rect.height * toYRatio,
  };
  await client.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1,
  });
  for (let step = 1; step <= 10; step += 1) {
    const progress = step / 10;
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x + (to.x - from.x) * progress,
      y: from.y + (to.y - from.y) * progress,
      button: "left",
      buttons: 1,
    });
    await sleep(25);
  }
  await client.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1,
  });
}

async function sceneSnapshot(client, contextId) {
  return client.evaluate(`(() => {
    const scene = window.cc?.director?.getScene?.();
    let stake = null;
    let balance = null;
    // RSG 試玩機不顯示 DEMO 文字，改由其試玩啟動參數辨識。
    let demo = /(?:[?&]wspath=RewardableSlotUser(?:&|$)|[?&]m=4(?:&|$))/i.test(location.search);
    let machineDialog = false;
    const machineCloseCandidates = [];
    let startGame = false;
    let startGamePoint = null;
    let spinning = false;
    let autoSpinning = false;
    let autoDialog = false;
    let infiniteOption = false;
    let infiniteOptionPoint = null;
    let autoMaxOption = null;
    let autoButton = null;
    let autoConfirm = null;
    let stakeMinus = null;
    let stakePlus = null;
    let freeGameStart = null;
    let freeGameFinish = null;
    let freeGameTimes = null;
    const nodeRatio = (node) => {
      try {
        const uiTransform = (node._components || []).find((component) =>
          component && typeof component.convertToWorldSpaceAR === "function");
        const point = uiTransform?.convertToWorldSpaceAR(window.cc.v3(0, 0, 0));
        const visible = window.cc?.view?.getVisibleSize?.();
        if (!point || !visible?.width || !visible?.height) return null;
        return { x: point.x / visible.width, y: 1 - point.y / visible.height };
      } catch { return null; }
    };
    const visit = (node, depth = 0) => {
      if (!node || depth > 25) return;
      const name = String(node.name || node._name || "");
      const active = node.active !== false && node.activeInHierarchy !== false;
      const strings = (node._components || [])
        .map((component) => typeof component?.string === "string" ? component.string : null)
        .filter(Boolean);
      const point = nodeRatio(node);
      if (active && point && point.x > 0.5 && point.y < 0.4 &&
          /(?:close|cancel|exit|btn[_-]?x|x[_-]?btn|關閉)/i.test(name)) {
        machineCloseCandidates.push(point);
      }
      if ((name === "stake" || name === "BetValue") && active && strings.length) stake = strings[0];
      if ((name === "balanceLabel" || name === "CreditValue") && active && strings.length) balance = strings[0];
      // DEMO 標籤位於可隱藏的使用者資訊父層；節點本身仍是測試機識別依據。
      if (node.active !== false && strings.some((value) => value.replace(/\\s/g, "") === "DEMO")) demo = true;
      if (name === "DemoBtn" && active) demo = true;
      if (active && strings.includes("選擇機台")) machineDialog = true;
      if (active && strings.includes("開始遊戲")) startGame = true;
      if (name === "BtnStart" && active) {
        startGame = true;
        startGamePoint = nodeRatio(node);
      }
      if (name === "QuickStopBtn" && active) spinning = true;
      if (name === "SpinAnm" && active) spinning = true;
      if (name === "stopAutoBtn" && active) autoSpinning = true;
      if (name === "AutoPlayCount" && active && strings.length) autoSpinning = true;
      if (name === "AutoSpinView" && active) autoDialog = true;
      if (name === "NumberOfSpins" && active) autoDialog = true;
      if (name === "-1" && active) infiniteOption = true;
      if (name === "minusBtn" && active) stakeMinus = nodeRatio(node);
      if (name === "plusBtn" && active) stakePlus = nodeRatio(node);
      if (name === "BetMinusBtn" && active) stakeMinus = nodeRatio(node);
      if (name === "BetPlusBtn" && active) stakePlus = nodeRatio(node);
      if (name === "AutoPlayBtn" && active) autoButton = nodeRatio(node);
      if (name === "AutoSpinsNewPC" && active) {
        const optionStrings = [];
        const collectStrings = (optionNode, optionDepth = 0) => {
          if (!optionNode || optionDepth > 4) return;
          for (const component of optionNode._components || []) {
            if (typeof component?.string === "string") optionStrings.push(component.string);
          }
          for (const child of optionNode.children || optionNode._children || []) {
            collectStrings(child, optionDepth + 1);
          }
        };
        collectStrings(node);
        const optionPoint = nodeRatio(node);
        if (optionStrings.some((value) => value.replaceAll(",", "").trim() === "500")) {
          autoMaxOption = optionPoint;
        } else if (optionPoint?.x > 0.7 && optionStrings.length === 0) {
          infiniteOption = true;
          infiniteOptionPoint = optionPoint;
        }
      }
      if (name === "ConfirmBtn" && active) {
        const parents = [];
        let parent = node.parent || node._parent;
        for (let level = 0; parent && level < 6; level += 1, parent = parent.parent || parent._parent) {
          parents.push(String(parent.name || parent._name || ""));
        }
        if (parents.some((value) => /^AutoPlayPanel/i.test(value))) autoConfirm = nodeRatio(node);
      }
      if (name === "fgTimes" && active && strings.length) freeGameTimes = strings[0];
      if (name === "startBtn" && active) {
        const parents = [];
        let parent = node.parent || node._parent;
        for (let level = 0; parent && level < 5; level += 1, parent = parent.parent || parent._parent) {
          parents.push(String(parent.name || parent._name || ""));
        }
        if (parents.includes("FGAlertView")) freeGameStart = nodeRatio(node);
      }
      if (name === "finishBtn" && active) {
        const parents = [];
        let parent = node.parent || node._parent;
        for (let level = 0; parent && level < 5; level += 1, parent = parent.parent || parent._parent) {
          parents.push(String(parent.name || parent._name || ""));
        }
        if (parents.includes("FGAlertView")) freeGameFinish = nodeRatio(node);
      }
      for (const child of node.children || node._children || []) visit(child, depth + 1);
    };
    visit(scene);
    // 雷神的 ∞ 是圖示而非文字節點；它固定排列在 500 選項右側一格。
    if (!infiniteOption && autoDialog && autoMaxOption && /royalgaming777\.com$/i.test(location.hostname)) {
      infiniteOption = true;
      infiniteOptionPoint = { x: Math.min(0.98, autoMaxOption.x + 0.0742), y: autoMaxOption.y };
    }
    machineCloseCandidates.sort((left, right) => right.x - left.x || left.y - right.y);
    const machineClose = machineCloseCandidates[0] || null;
    return {
      stake, balance, demo, machineDialog, machineClose, startGame, startGamePoint, spinning, autoSpinning,
      autoDialog, infiniteOption, infiniteOptionPoint, autoMaxOption, autoButton, autoConfirm,
      stakeMinus, stakePlus,
      freeGameStart, freeGameFinish, freeGameTimes,
    };
  })()`, contextId);
}

async function closeMachineSelection(client, contextId) {
  const fallbackPoints = [
    { x: 0.852, y: 0.125 },
    { x: 0.965, y: 0.095 },
    { x: 0.98, y: 0.075 },
    { x: 0.925, y: 0.11 },
  ];
  await sleep(1500);
  for (let attempt = 1; attempt <= 14; attempt += 1) {
    const before = await sceneSnapshot(client, contextId);
    if (!before.machineDialog && before.stake !== null) return before;

    const rect = await getFrameRect(client);
    const points = before.machineClose
      ? [before.machineClose, ...fallbackPoints]
      : fallbackPoints;
    const point = points[(attempt - 1) % points.length];
    log(`關閉選擇機台嘗試 ${attempt}/14（${point.x.toFixed(3)}, ${point.y.toFixed(3)}）`);
    await clickRelative(client, rect, point.x, point.y);

    if (attempt === 5 || attempt === 10) {
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
    }

    const result = await waitForSceneCondition(
      client,
      contextId,
      (state) => !state.machineDialog && state.stake !== null,
      3000,
    );
    if (result && !result.machineDialog && result.stake !== null) {
      await sleep(900);
      const confirmed = await sceneSnapshot(client, contextId);
      if (!confirmed.machineDialog && confirmed.stake !== null) return confirmed;
    }
    await sleep(600);
  }
  throw new Error("選擇機台視窗無法關閉");
}

async function waitForSceneCondition(client, contextId, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let snapshot = null;
  while (Date.now() < deadline) {
    snapshot = await sceneSnapshot(client, contextId);
    if (predicate(snapshot)) return snapshot;
    await sleep(250);
  }
  return snapshot;
}

async function setStakeToOne(client, rect, contextId) {
  let snapshot = await sceneSnapshot(client, contextId);
  if (!snapshot.demo) throw new Error("未偵測到 DEMO 標記，拒絕執行旋轉");
  log(`目前押注：${snapshot.stake}`);
  if (Number(snapshot.stake) > 20) {
    log("高押注先以拖拉加速降至低檔");
    await dragRelative(client, rect, 0.737, 0.865, 0.815, 0.865);
    await sleep(3500);
    snapshot = await sceneSnapshot(client, contextId);
    log(`拖拉並等待慣性停止後押注：${snapshot.stake}`);
  }
  let previous = snapshot.stake;
  let unchanged = 0;
  const isOne = (value) => Math.abs(Number(value) - 1) < 0.0001;
  for (let count = 0; count < 600 && !isOne(snapshot.stake); count += 1) {
    const stakeValue = Number(snapshot.stake);
    if (!Number.isFinite(stakeValue)) throw new Error(`無法讀取押注值：${snapshot.stake}`);
    // 小於 1 時按右側「＋」，大於 1 時按左側「－」。
    const control = stakeValue < 1
      ? (snapshot.stakePlus || { x: 0.827, y: 0.893 })
      : (snapshot.stakeMinus || { x: 0.645, y: 0.893 });
    await clickRelative(client, rect, control.x, control.y);
    await sleep(120);
    snapshot = await sceneSnapshot(client, contextId);
    if (snapshot.stake === previous) unchanged += 1;
    else unchanged = 0;
    previous = snapshot.stake;
    if (unchanged >= 5 && !isOne(snapshot.stake)) {
      throw new Error(`押注值停在 ${snapshot.stake}，無法調整到1`);
    }
  }
  await sleep(800);
  snapshot = await sceneSnapshot(client, contextId);
  if (!isOne(snapshot.stake)) throw new Error(`押注驗證失敗：${snapshot.stake}`);
  log("押注已由 Cocos 節點確認為1");
}

async function startInfiniteAuto(client, rect, contextId) {
  let snapshot = await sceneSnapshot(client, contextId);
  if (snapshot.autoSpinning) {
    log("已在無限自動旋轉中，不重複啟動");
    return snapshot;
  }

  if (!snapshot.autoDialog) {
    log("開啟自動旋轉選單");
    const autoButton = snapshot.autoButton || { x: 0.829, y: 0.736 };
    await clickRelative(client, rect, autoButton.x, autoButton.y);
    snapshot = await waitForSceneCondition(
      client,
      contextId,
      (state) => state.autoDialog && (state.infiniteOption || state.autoMaxOption),
      5000,
    );
  }
  if (!snapshot?.autoDialog || (!snapshot.infiniteOption && !snapshot.autoMaxOption)) {
    throw new Error("找不到自動旋轉選項");
  }

  if (snapshot.infiniteOption) {
    log("選擇無限自動旋轉");
    const infinitePoint = snapshot.infiniteOptionPoint || { x: 0.578, y: 0.576 };
    await clickRelative(client, rect, infinitePoint.x, infinitePoint.y);
    if (snapshot.infiniteOptionPoint) {
      await sleep(300);
      const afterOption = await sceneSnapshot(client, contextId);
      const confirmPoint = afterOption.autoConfirm || snapshot.autoConfirm || { x: 0.583, y: 0.792 };
      log("確認雷神無限自動模式");
      await clickRelative(client, rect, confirmPoint.x, confirmPoint.y);
    }
  } else {
    log("雷神無無限選項，選擇500次並在結束後自動續播");
    await clickRelative(client, rect, snapshot.autoMaxOption.x, snapshot.autoMaxOption.y);
  }
  snapshot = await waitForSceneCondition(
    client,
    contextId,
    (state) => state.autoSpinning,
    8000,
  );
  if (!snapshot?.autoSpinning) throw new Error("無限自動旋轉未成功啟動");
  return snapshot;
}

async function resumeFreeGameIfNeeded(client) {
  try {
    const { context } = await waitForGameContext(client, 2500);
    const snapshot = await sceneSnapshot(client, context.id);
    const action = snapshot.freeGameFinish || snapshot.freeGameStart;
    if (!action) return false;
    const finishing = Boolean(snapshot.freeGameFinish);
    const rect = await getFrameRect(client);
    if (finishing) {
      log(`偵測到免費遊戲結束提示（獎金 ${snapshot.freeGameTimes || "未知"}），自動點擊關閉`);
    } else {
      log(`偵測到免費遊戲開始提示（${snapshot.freeGameTimes || "未知"} 次），自動點擊開始`);
    }
    await clickRelative(
      client,
      rect,
      action.x,
      action.y,
    );
    const afterAction = await waitForSceneCondition(
      client,
      context.id,
      (state) => !state.freeGameStart && !state.freeGameFinish,
      5000,
    );
    if (finishing && !afterAction?.autoSpinning && !afterAction?.spinning) {
      log("免費遊戲結束後自動旋轉已停止，重新啟動無限自動");
      const restarted = await startInfiniteAuto(client, rect, context.id);
      log(`免費遊戲結束後無限自動已恢復：${restarted.autoSpinning}`);
    }
    return true;
  } catch {
    return false;
  }
}

async function runDisplayRoutine(client, forcedGame = null) {
  log("展示流程開始");
  if (!forcedGame && await isGamePlaying(client)) {
    log("遊戲已在旋轉或無限自動中，保留目前播放，不重新進入遊戲");
    await setButtonStatus(client, "展示");
    return;
  }
  const targetGame = forcedGame || getScheduledGame();
  log(forcedGame
    ? `手動指定遊戲：${targetGame}`
    : `台北時間排程選擇遊戲：${targetGame}`);
  await setButtonStatus(client, "展示：回大廳");
  await waitForLobby(client, targetGame);
  log("主大廳確認完成");
  await setButtonStatus(client, "展示：開啟遊戲");
  await clickTargetGame(client, targetGame);
  const { frame, context } = await waitForGameContext(client);
  const rect = await getFrameRect(client);
  const isRsgGame = /royalgaming777\.com/i.test(frame.url || "");

  const intro = await waitForSceneCondition(
    client,
    context.id,
    (state) => state.startGame || state.stake,
    5000,
  );
  let machine = null;
  if (!intro?.stake) {
    log(isRsgGame ? "點擊遊戲介紹空白區域" :
      (intro?.startGame ? "點擊開始遊戲" : "介紹頁未提供文字節點，使用相對座標備援"));
    const introPoints = isRsgGame
      ? [{ x: 0.5, y: 0.55 }, ...(intro?.startGamePoint ? [intro.startGamePoint] : []), { x: 0.5, y: 0.8 }]
      : (intro?.startGamePoint
          ? [intro.startGamePoint]
          : [{ x: 0.5, y: 0.8 }, { x: 0.5, y: 0.92 }, { x: 0.5, y: 0.88 }]);
    for (let pointIndex = 0; pointIndex < introPoints.length; pointIndex += 1) {
      const point = introPoints[pointIndex];
      await clickRelative(client, rect, point.x, point.y);
      machine = await waitForSceneCondition(
        client,
        context.id,
        (state) => state.machineDialog || state.stake,
        7000,
      );
      if (machine?.machineDialog || machine?.stake) break;
      log(`開始遊戲尚未進入，備援位置 ${pointIndex + 1}/${introPoints.length}`);
    }
  }

  if (!machine) {
    machine = await waitForSceneCondition(
      client,
      context.id,
      (state) => state.machineDialog || state.stake,
      15000,
    );
  }
  if (!machine?.machineDialog && !machine?.stake) throw new Error("開始遊戲後未出現機台或押注介面");
  if (machine?.machineDialog) {
    log("關閉選擇機台");
    machine = await closeMachineSelection(client, context.id);
    log("選擇機台已確認關閉");
  }

  await setButtonStatus(client, "展示：設定押注1");
  await setStakeToOne(client, rect, context.id);
  const finalCheck = await sceneSnapshot(client, context.id);
  if (!finalCheck.demo || Math.abs(Number(finalCheck.stake) - 1) >= 0.0001) {
    throw new Error("旋轉前最終檢查失敗");
  }
  const balanceValue = Number(String(finalCheck.balance || "").replaceAll(",", ""));
  if (!Number.isFinite(balanceValue) || balanceValue < MIN_DEMO_BALANCE) {
    throw new Error(`DEMO點數不足：${finalCheck.balance}`);
  }

  log(`DEMO與押注1確認完成，啟動無限自動前餘額：${finalCheck.balance}`);
  await setButtonStatus(client, "展示：無限自動");
  const afterStart = await startInfiniteAuto(client, rect, context.id);
  log(`無限自動旋轉已啟動：${afterStart.autoSpinning}`);
  log(`自動旋轉開始後餘額：${afterStart.balance}`);
  log("展示流程完成，遊戲持續自動播放");
  await ensureDisplayButton(client);
  await setButtonStatus(client, "展示");
}

async function isGamePlaying(client) {
  try {
    const frame = await getGameFrame(client);
    if (!frame) return false;
    const context = [...client.contexts.values()].find((item) =>
      item.auxData?.frameId === frame.id && item.auxData?.isDefault === true);
    if (!context) return false;
    const state = await sceneSnapshot(client, context.id);
    return Boolean(state.spinning || state.autoSpinning);
  } catch {
    return false;
  }
}

async function main() {
  const client = await connectToPage();
  let running = false;
  let idleTriggered = false;
  let eligibleIdleSince = null;
  try {
    await ensureDisplayButton(client);
    if (RUN_NOW) {
      running = true;
      await runDisplayRoutine(client);
      running = false;
      if (ONCE) return;
    }
    log("展示自動化監控中：閒置30分鐘或點擊上方『展示』按鈕");
    while (true) {
      try {
        await ensureDisplayButton(client);
        const resumedFreeGame = await resumeFreeGameIfNeeded(client);
        const idleMs = await getIdleMs();
        const userInactive = idleMs >= 30000;
        if (!userInactive) idleTriggered = false;
        const manualRequested = consumeDisplayRequest();
        const playing = userInactive ? await isGamePlaying(client) : false;
        if (!userInactive || playing || resumedFreeGame) {
          eligibleIdleSince = null;
        } else if (eligibleIdleSince === null) {
          eligibleIdleSince = Date.now();
        }
        const eligibleIdleMs = eligibleIdleSince === null ? 0 : Date.now() - eligibleIdleSince;
        const idleRequested = eligibleIdleMs >= IDLE_THRESHOLD_MS && !idleTriggered;
        if (playing) log("遊戲正在旋轉，展示閒置計時已歸零；停止後重新計算30分鐘");
        if (!running && (manualRequested || idleRequested)) {
          running = true;
          if (idleRequested) idleTriggered = true;
          eligibleIdleSince = null;
          try {
            const forcedGame = manualRequested === "primary"
              ? PRIMARY_GAME
              : manualRequested === "alternate"
                ? TUESDAY_MAINTENANCE_GAME
                : null;
            await runDisplayRoutine(client, forcedGame);
          } catch (error) {
            log(`展示流程失敗：${error.message}`);
            await ensureDisplayButton(client);
            await setButtonStatus(client, "展示：失敗");
          } finally {
            running = false;
          }
        }
      } catch (error) {
        log(`監控暫時失敗：${error.message}`);
      }
      await sleep(POLL_INTERVAL_MS);
    }
  } finally {
    client.close();
  }
}

main().catch((error) => {
  process.stderr.write(`展示自動化失敗：${error.message}\n`);
  process.exitCode = 1;
});

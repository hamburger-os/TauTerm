import { tcpFixture, udpFixture, availableTcpPort, tcpClient, ftpDirectoryFixture } from "../helpers/loopback.mjs";
import {
  dismissStartupHealthNotifications,
  dismissTransientNotifications,
} from "../helpers/notifications.mjs";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const testId = id => $(`[data-testid="${id}"]`);
async function fill(element, value) {
  await element.waitForDisplayed();
  await element.waitForEnabled();
  await browser.releaseActions();
  if (process.platform === "linux" || await element.getTagName() === "textarea") {
    // Populate fixture data atomically: WebKitWebDriver's native typing can
    // lowercase paths or stop midway, even for entirely lowercase values.
    // Native clear can also leave stale React-controlled textarea values.
    // Use the native setter so React observes the subsequent input event.
    await browser.execute((field, text) => {
      field.focus();
      const prototype = field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, await element, value);
  } else {
    await element.setValue(value);
    await browser.releaseActions();
  }
  await expect(element).toHaveValue(value);
}

async function selectOption(element, value) {
  const target = await element;
  await target.waitForDisplayed();
  await target.waitForEnabled();
  await browser.releaseActions();
  // A select deep inside a scrollable right sidebar can start outside the viewport.
  // Reveal it first, then prove it is actually reachable before choosing an option.
  await target.scrollIntoView({ block: "center", inline: "nearest" });
  await target.waitForClickable();
  if (process.platform === "linux") {
    // WebKitWebDriver cannot reliably click a native <option> inside the scrollable
    // sidebar. Select through the native value setter and emit the same input/change
    // events as a user choice so React's controlled handler commits the value.
    await browser.execute((select, next) => {
      select.focus();
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, next);
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, await target, value);
  } else {
    await target.selectByAttribute("value", value);
  }
  await expect(target).toHaveValue(value);
}

async function closeSettings() {
  const overlay = testId("settings-overlay");
  const close = testId("settings-close");
  await close.waitForDisplayed();
  await close.waitForClickable();
  await close.click();
  try {
    await overlay.waitForExist({ reverse: true, timeout: 2_000 });
  } catch {
    // WebKitWebDriver can miss a click on a control inside the animated settings
    // overlay. Invoke the same close button's handler, then still require the
    // overlay to disappear so a real close failure cannot be masked.
    if (await close.isExisting()) {
      await browser.execute(button => button.click(), await close);
    }
    await overlay.waitForExist({ reverse: true, timeout: 5_000 });
  }
}

async function ensureCredentialStore() {
  // The isolated test app only uses fixture credentials.
  const error = await browser.executeAsync(async done => {
    try {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const status = await invoke("credential_storage_status");
      if (!status.native_available && !status.fallback_unlocked) {
        await invoke("unlock_credential_vault", { masterPassword: "tauterm-e2e-fixture-vault" });
      }
      done(null);
    } catch (error) { done(String(error)); }
  });
  expect(error).toBeNull();
}
async function withCleanup(work, cleanup) {
  let primaryFailure;
  try { await work(); }
  catch (error) {
    primaryFailure = error;
    const dialog = testId("connect-dialog-overlay");
    try {
      if (await dialog.isDisplayed()) {
        await browser.keys("Escape");
        await dialog.waitForExist({ reverse: true });
      }
    } catch (closeError) {
      console.error("Session dialog cleanup also failed:", closeError);
    }
    throw error;
  }
  finally {
    try { await cleanup(); }
    catch (error) {
      if (!primaryFailure) throw error;
      console.error("Fixture cleanup also failed:", error);
    }
  }
}
async function visibleTestId(id) {
  let visible;
  await browser.waitUntil(async () => {
    for (const element of await $$(`[data-testid="${id}"]`)) {
      if (await element.isDisplayed()) { visible = element; return true; }
    }
    return false;
  }, { timeout: 10_000, timeoutMsg: `Visible control missing: ${id}` });
  return visible;
}
async function selectSendBarAsset(picker, id) {
  const select = await visibleTestId(picker);
  await selectOption(select, id);
}
async function findSessionEntry(name) {
  const entry = $(`[data-testid="session-entry"][data-session-name=${JSON.stringify(name)}]`);
  return await entry.isExisting() ? entry : null;
}
async function findInstanceEntry(name) {
  for (const entry of await $$('[data-testid="instance-entry"]')) {
    if (await entry.getAttribute("data-session-name") === name) return entry;
  }
  return null;
}
async function sessionEntry(name) {
  let entry;
  await browser.waitUntil(async () => Boolean(entry = await findSessionEntry(name)), {
    timeout: 10_000, timeoutMsg: `Session entry missing: ${name}`,
  });
  return entry;
}
async function expectSessionCard(name, endpoint) {
  const entry = await sessionEntry(name);
  await entry.waitForDisplayed();
  const rawLines = await browser.execute(
    card => card.innerText.trim().split(/\s*\n\s*/),
    entry,
  );
  // Favorite/active-count marks are inline badges; some themes lay them out on their own flex
  // line, so strip pure badge lines before asserting the stable name + target contract.
  const lines = rawLines.filter(line => !/^(?:★|\d+)(?:\s+(?:★|\d+))*$/.test(line));
  // The asset row may carry an inline favorite marker or active-instance count. Its stable
  // contract is still: first line starts with the asset name, second line is the target.
  expect(lines[0]).toMatch(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*★)?(?:\\s+\\d+)?$`));
  expect(lines[1]).toBe(endpoint);
}
async function openRowMenu(element) {
  await browser.releaseActions();
  await element.click();
  await element.click({ button: "right" });
  try { await $('[role="menu"]').waitForDisplayed(); }
  catch (error) {
    console.error("Context menu pointer trace:", await browser.execute(() => window.__tautermE2ePointerEvents));
    throw error;
  }
}
async function clickContextAction(action) {
  const item = testId(`context-action-${action}`);
  if (!(await item.isExisting()) || !(await item.isDisplayed())) return false;
  await item.click();
  await $('[role="menu"]').waitForExist({ reverse: true });
  return true;
}
async function assetAction(name, action) {
  const entry = await sessionEntry(name);
  await openRowMenu(entry);
  if (!(await clickContextAction(action))) {
    throw new Error(`Asset action "${action}" is not available for ${name}`);
  }
}
async function assetPluginId(name) {
  const entry = await sessionEntry(name);
  const assetId = await entry.getAttribute("data-asset-id");
  return browser.executeAsync(async (id, done) => {
    try {
      const detail = await window.__TAURI_INTERNALS__.invoke("session_library_get", { savedSessionId: id });
      done(detail.pluginId);
    } catch { done(null); }
  }, assetId);
}
async function tryInstanceAction(name, actions) {
  const instance = await findInstanceEntry(name);
  if (!instance) return false;
  await openRowMenu(instance);
  for (const action of actions) {
    if (await clickContextAction(action)) return true;
  }
  await browser.keys("Escape");
  await $('[role="menu"]').waitForExist({ reverse: true });
  return false;
}
async function sessionAction(name, action) {
  if (action === "configure") return assetAction(name, "edit");
  if (["apply_latest", "reconnect_original", "reconnect_latest", "edit_asset", "delete_asset", "save_instance_as", "open_channel", "open_channel_elevated"].includes(action)) {
    const clicked = await tryInstanceAction(name, [action]);
    if (!clicked) throw new Error(`Instance action "${action}" is not available for ${name}`);
    return;
  }
  if (action === "connect") {
    const pluginId = await assetPluginId(name);
    if (!(await findInstanceEntry(name))) {
      await assetAction(name, "open");
      await browser.waitUntil(async () => Boolean(await findInstanceEntry(name)), {
        timeout: 10_000, timeoutMsg: `Instance entry missing after opening: ${name}`,
      });
    }
    // Only the FTP workspace uses plugin-owned menu connection actions. Other protocols are
    // already connected by opening them; do not open their menu merely to inspect it.
    if (pluginId === "ftp") {
      await tryInstanceAction(name, ["apply_latest", "menu_connect", "reconnect_original", "connect_restored"]);
      return;
    }
    const runtime = await runtimeSnapshot(name);
    if (runtime?.state === "connected") return;
    // A disconnected captured instance reconnects its original target (same SessionId).
    const applied = await tryInstanceAction(name, ["reconnect_original", "connect_restored"]);
    if (!applied) {
      const runtime = await runtimeSnapshot(name);
      expect(runtime?.state).toBe("connected");
    }
    return;
  }
  if (action === "disconnect") {
    const clicked = await tryInstanceAction(name, ["menu_disconnect", "disconnect", "close_channel"]);
    if (!clicked) throw new Error(`No disconnect action is available for instance ${name}`);
    return;
  }
  return assetAction(name, action);
}
async function saveNetwork(name, transport, port, role) {
  await testId("new-session-button").click();
  await testId("connection-type-network").click();
  await fill(testId("session-name"), name);
  await selectOption(testId("network-transport"), transport);
  await selectOption(testId("network-role"), role);
  await fill(testId(`network-${role === "client" ? "remote" : "local"}-host`), "127.0.0.1");
  await fill(testId(`network-${role === "client" ? "remote" : "local"}-port`), String(port));
  await testId("save-session").click();
  await testId("connect-dialog-overlay").waitForExist({ reverse: true });
}
async function createNetwork(name, transport, port, role = "client") {
  await saveNetwork(name, transport, port, role);
  await sessionAction(name, "connect");
  try { await (await visibleTestId("send-input")).waitForEnabled(); }
  catch (error) {
    console.error("Connection diagnostics:", await runtimeSnapshot(name), await browser.execute(() => ({
      inputs: [...document.querySelectorAll('[data-testid="send-input"]')].map(input => ({ disabled: input.disabled, visible: input.getBoundingClientRect().height > 0 })),
      text: document.body.innerText.slice(-4000),
    })));
    throw error;
  }
}
async function send(text) {
  // Capture/automation actions may leave a toast over the bottom-right SendBar; close it the
  // same way a user would before clicking Send (matters on smaller Linux WebView viewports).
  await dismissTransientNotifications();
  await fill(await visibleTestId("send-input"), text);
  await (await visibleTestId("send-button")).click();
}
async function received(text) {
  try {
    await browser.waitUntil(async () => (await (await visibleTestId("network-workspace")).getText()).includes(text), {
      timeout: 10_000, timeoutMsg: `RX presentation missing: ${text}`,
    });
  } catch (error) {
    throw error;
  }
}
async function runtimeSnapshot(name) {
  return browser.executeAsync(async (sessionName, done) => {
    try {
      const tabs = await window.__TAURI_INTERNALS__.invoke("get_tabs");
      const tab = tabs.find(item => item.name === sessionName);
      done(tab ? { id: tab.id, runtimeId: tab.runtimeId, state: tab.state } : null);
    } catch (error) { done({ error: String(error) }); }
  }, name);
}
async function removeSession(name) {
  const entry = await findSessionEntry(name);
  if (!entry) return;
  await sessionAction(name, "delete");
  // Both dialog variants render the keep button. Choose only after React commits the dialog.
  const keep = testId("delete-keep-config");
  await keep.waitForDisplayed();
  const disconnectAndDelete = testId("delete-disconnect-and-delete");
  if (await disconnectAndDelete.isExisting()) {
    await disconnectAndDelete.click();
  } else {
    await keep.click();
  }
  await browser.waitUntil(async () => !(await findSessionEntry(name)) && (await runtimeSnapshot(name)) === null, {
    timeout: 10_000, timeoutMsg: `Fixture asset or runtime still present: ${name}`,
  });
}

async function expectSendBarDialogLayout(dialog, { editor = false } = {}) {
  const issues = await browser.execute((modal, hasEditor) => {
    const issues = [];
    const [heading, body, footer] = modal.children;
    const root = document.documentElement;
    const previousTheme = root.getAttribute("data-theme");
    const previousPerformance = root.getAttribute("data-performance");
    const previousStyle = modal.getAttribute("style");
    const checkGeometry = context => {
      const gap = body.getBoundingClientRect().top - heading.getBoundingClientRect().bottom;
      const footerBox = footer.getBoundingClientRect();
      if (gap < -0.5 || footerBox.top < body.getBoundingClientRect().bottom - 0.5) {
        issues.push(context + " sections overlap");
      }
      for (const button of footer.querySelectorAll("button")) {
        const box = button.getBoundingClientRect();
        const label = button.firstElementChild?.getBoundingClientRect();
        if (!label || label.left - box.left < 8 || box.right - label.right < 8 || box.height < 32) {
          issues.push(context + " button lacks space around its label");
        }
        if (box.right > footerBox.right || box.bottom > modal.getBoundingClientRect().bottom) {
          issues.push(context + " footer action overflows the dialog");
        }
      }
      if (hasEditor) {
        body.scrollTop = 0;
        const textarea = body.querySelector("textarea");
        const input = textarea?.getBoundingClientRect();
        const caption = textarea?.previousElementSibling?.getBoundingClientRect();
        if (!input || !caption || input.top - caption.bottom < 2 || input.width < body.clientWidth * 0.8) {
          issues.push(context + " input and label are not stacked");
        }
      }
      for (const field of body.querySelectorAll('input:not([type="checkbox"]), select')) {
        if (field.getBoundingClientRect().height < 32) {
          issues.push(context + " field uses compact toolbar sizing");
        }
      }
    };
    try {
      for (const theme of ["spectrum-flow", "obsidian", "frosted"]) {
        for (const performance of ["quality", "performance"]) {
          root.setAttribute("data-theme", theme);
          root.setAttribute("data-performance", performance);
          modal.style.maxWidth = "";
          modal.style.maxHeight = "";
          checkGeometry(theme + "/" + performance);
          modal.style.maxWidth = "360px";
          modal.style.maxHeight = "360px";
          checkGeometry(theme + "/" + performance + " compact");
        }
      }
    } finally {
      for (const [attribute, value] of [["data-theme", previousTheme], ["data-performance", previousPerformance]]) {
        if (value === null) root.removeAttribute(attribute);
        else root.setAttribute(attribute, value);
      }
      if (previousStyle === null) modal.removeAttribute("style");
      else modal.setAttribute("style", previousStyle);
    }
    return issues;
  }, await dialog, editor);
  expect(issues).toEqual([]);
}

describe("TauTerm runtime smoke", () => {
  before(async () => {
    await browser.waitUntil(async () => browser.execute(() => Boolean(window.__TAURI_INTERNALS__)), {
      timeout: 20_000, timeoutMsg: "Tauri IPC bridge did not initialize",
    });
    const identifier = await browser.executeAsync(async done => {
      try { done(await window.__TAURI_INTERNALS__.invoke("plugin:app|identifier")); }
      catch (error) { done(String(error)); }
    });
    expect(identifier).toBe("com.tauterm.e2e");
    await browser.waitUntil(
      async () => browser.execute(() => document.readyState === "complete"),
      {
        timeout: 20_000,
        timeoutMsg: "TauTerm document did not finish loading",
      },
    );

    await browser.execute(() => {
      window.__tautermE2eErrors = [];
      window.__tautermE2ePointerEvents = [];
      for (const type of ["pointerdown", "pointerup", "click", "auxclick", "contextmenu"]) {
        document.addEventListener(type, event => {
          window.__tautermE2ePointerEvents.push({ type, button: event.button, shift: event.shiftKey,
            target: event.target.closest?.("[data-testid]")?.getAttribute("data-testid"),
            menuVisible: Boolean(document.querySelector('[role="menu"]')) });
          if (window.__tautermE2ePointerEvents.length > 30) window.__tautermE2ePointerEvents.shift();
        }, true);
      }
      window.addEventListener("error", event => {
        window.__tautermE2eErrors.push(String(event.error || event.message));
      });
      window.addEventListener("unhandledrejection", event => {
        window.__tautermE2eErrors.push(String(event.reason));
      });
    });

    try {
      await browser.waitUntil(
        async () => browser.execute(
          () => document.querySelector('[data-testid="app-root"]') !== null,
        ),
        {
          timeout: 20_000,
          timeoutMsg: "TauTerm app root was not rendered",
        },
      );
    } catch (error) {
      const diagnostics = await browser.execute(() => ({
        title: document.title,
        url: location.href,
        readyState: document.readyState,
        bodyText: document.body?.innerText?.slice(0, 2000) ?? "",
        bodyHtml: document.body?.innerHTML?.slice(0, 4000) ?? "",
      }));
      console.error("TauTerm startup diagnostics:", JSON.stringify(diagnostics, null, 2));
      throw error;
    }
    // A degraded startup item (for example missing com0com payload files in the isolated E2E
    // staging) stays closable in the bottom-right stack; close it before normal UI clicks so
    // the persistent card cannot cover Send/Start/Save controls.
    await dismissStartupHealthNotifications();
    await browser.execute(() => {
      window.__tautermE2ePointerEvents = [];
    });
    const previousFixtures = [];
    for (const entry of await $$('[data-testid="session-entry"]')) {
      const name = await entry.getAttribute("data-session-name");
      if (/^e2e (tcp|udp|server) \d+$/i.test(name)
        || /^e2e shell \d+$/i.test(name)
        || /^TFTP @ /.test(name)
        || /^FTP (?:@ |laboratory )/.test(name)) previousFixtures.push(name);
    }
    for (const name of previousFixtures) await removeSession(name);
  });

  it("renders the primary application shell without document overflow", async () => {
    await expect($('[data-testid="toolbar"]')).toBeDisplayed();
    const geometry = await browser.execute(() => ({
      bodyWidth: document.body.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      bodyHeight: document.body.scrollHeight,
      viewportHeight: document.documentElement.clientHeight,
    }));
    expect(geometry.bodyWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    expect(geometry.bodyHeight).toBeLessThanOrEqual(geometry.viewportHeight + 1);
  });

  it("suspends document-wide sampling during split resize and restores it on release or cancellation", async () => {
    const dividerSelector = "[data-testid='workspace-divider']";
    const dividerCount = async () => (await $$(dividerSelector)).length;
    const closeLastPane = async () => {
      const previousCount = await dividerCount();
      await (await $$(".liquid-pane-header button")).at(-1).click();
      await testId("context-action-close-pane").click();
      await browser.waitUntil(async () => (await dividerCount()) === previousCount - 1);
    };
    // A previous run can leave a workspace split in this isolated E2E profile.
    while (await dividerCount()) {
      await closeLastPane();
    }

    const splitRight = await browser.execute(() =>
      localStorage.getItem("tauterm-language") === "en-US" ? "Split Right" : "向右分屏"
    );
    await testId("command-palette-trigger").click();
    const commandInput = testId("command-palette-input");
    await commandInput.waitForDisplayed();
    await fill(commandInput, splitRight);
    await browser.keys("Enter");
    await testId("command-palette-overlay").waitForExist({ reverse: true });

    const divider = $(dividerSelector);
    await divider.waitForDisplayed();
    try {
      const previousPosition = await divider.getCSSProperty("left");
      const result = await browser.execute(handle => {
        const root = document.documentElement;
        const workspace = handle.closest(".liquid-glass-content");
        const float = document.createElement("div");
        float.className = "liquid-glass-float liquid-glass-sampling";
        document.body.append(float);
        const field = document.querySelector(".ambient-field");
        const snapshot = () => ({
          state: root.dataset.layoutResize ?? null,
          sampling: getComputedStyle(float).backdropFilter || getComputedStyle(float).webkitBackdropFilter || "none",
          motion: getComputedStyle(field).animationPlayState,
        });
        const mouse = (target, type, clientX = 0) => {
          target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX }));
        };
        const steps = [];
        const before = snapshot();
        try {
          for (const finish of [
            () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
            () => window.dispatchEvent(new Event("blur")),
            () => mouse(document, "mouseup"),
          ]) {
            const x = handle.getBoundingClientRect().left;
            mouse(handle, "mousedown", x);
            steps.push({ during: snapshot() });
            mouse(document, "mousemove", x + 12);
            finish();
            steps[steps.length - 1].after = snapshot();
          }
          return { before, steps, nestedSurfaces: workspace.querySelectorAll(".liquid-glass-content").length };
        } finally {
          mouse(document, "mouseup");
          float.remove();
        }
      }, await divider);
      expect(result.before.state).toBeNull();
      expect(result.nestedSurfaces).toBe(0);
      for (const { during, after } of result.steps) {
        expect(during).toEqual({ state: "col-resize", sampling: "none", motion: "paused" });
        expect(after).toEqual(result.before);
      }
      await browser.waitUntil(async () => (await divider.getCSSProperty("left")).value !== previousPosition.value, {
        timeoutMsg: "The final divider move must be committed on mouseup",
      });
    } finally {
      await closeLastPane();
    }
  });

  it("ends a sidebar resize when its handle disappears", async () => {
    const handle = testId("left-sidebar-resize");
    const panel = $(".app-body > aside.sidebar");
    const sidebarToggle = () => browser.execute(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", {
        key: "b", code: "KeyB", ctrlKey: true, shiftKey: true, bubbles: true,
      }));
    });
    const resizeState = () => browser.execute(() => document.documentElement.dataset.layoutResize ?? null);

    await handle.waitForDisplayed();
    const originalWidth = await panel.getSize("width");
    const x = await browser.execute(element => {
      const { left } = element.getBoundingClientRect();
      element.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, clientX: left }));
      return left;
    }, await handle);

    await withCleanup(async () => {
      expect(await resizeState()).toBe("col-resize");
      await sidebarToggle();
      await handle.waitForExist({ reverse: true });
      expect(await resizeState()).toBeNull();

      // Deliberately move the mouse while the original drag button is still down.
      await browser.execute(clientX => {
        document.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, bubbles: true, clientX }));
      }, x + 48);
      await sidebarToggle();
      await handle.waitForDisplayed();
      await browser.waitUntil(async () => (await panel.getSize("width")) === originalWidth);
    }, async () => {
      await browser.execute(() => document.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true })));
      if (!(await handle.isExisting())) await sidebarToggle();
    });
  });

  it("preserves the custom window close hover in the production styles", async () => {
    const close = testId("window-close");
    await close.waitForDisplayed();
    await close.moveTo();
    await browser.waitUntil(() => browser.execute(() => {
      const button = document.querySelector('[data-testid="window-close"]');
      const sample = document.createElement("span");
      sample.style.color = "var(--color-error)";
      document.body.append(sample);
      const error = getComputedStyle(sample).color;
      sample.remove();
      return button.matches(":hover") && getComputedStyle(button).backgroundColor === error;
    }));
  });

  it("exposes manual development checks while native ACL rejects download and installation", async () => {
    const result = await browser.executeAsync(async done => {
      const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
      try {
        const policy = await invoke("get_updater_policy");
        const denied = [];
        for (const command of ["download", "install", "download_and_install"]) {
          try { await invoke(`plugin:updater|${command}`, {}); denied.push({ command, error: "unexpected success" }); }
          catch (error) { denied.push({ command, error: String(error) }); }
        }
        done({ policy, denied });
      } catch (error) { done({ error: String(error) }); }
    });
    expect(result.error).toBeUndefined();
    expect(result.policy.mode).toBe("queryOnly");
    expect(result.policy.target).toBeTruthy();
    for (const denial of result.denied) expect(denial.error).toMatch(/not allowed|denied|forbidden/i);
    await testId("app-version").click();
    await testId("updater-query-only").waitForDisplayed();
    await expect(testId("updater-check")).toBeEnabled();
    await closeSettings();
  });

  it("renders all theme names in both settings languages and selects themes by keyboard", async () => {
    const originalLanguage = await browser.execute(() => localStorage.getItem("tauterm-language"));
    const overlay = testId("settings-overlay");
    const themeOption = id => overlay.$(`[data-segment-value="${id}"]`);
    const themeIds = ["spectrum-flow", "obsidian", "frosted"];
    async function selectLanguage(label) {
      await testId("settings-category-language").click();
      await overlay.$(`button=${label}`).click();
    }

    await testId("app-version").click();
    await overlay.waitForDisplayed();
    await testId("settings-category-appearance").click();
    const originalTheme = await overlay.$('[data-segment-value]:checked').getAttribute("data-segment-value");
    await withCleanup(async () => {
      const track = await browser.execute(input => {
        const style = getComputedStyle(input.closest('[role="radiogroup"]'));
        return {
          radius: parseFloat(style.borderTopLeftRadius),
          image: style.backgroundImage,
          shadow: style.boxShadow,
        };
      }, await themeOption(originalTheme));
      expect(track.radius).toBeGreaterThan(0);
      expect(track.image).toBe("none");
      expect(track.shadow).toBe("none");
      for (const [language, names] of [
        ["中文", ["炫彩流光", "黑曜石", "白霜"]],
        ["English", ["Spectrum Flow", "Obsidian", "Frosted"]],
      ]) {
        await selectLanguage(language);
        await testId("settings-category-appearance").click();
        for (const [index, id] of themeIds.entries()) {
          await browser.waitUntil(() => browser.execute((value, expected) => {
            const input = document.querySelector(`[data-testid="settings-overlay"] input[data-segment-value="${value}"]`);
            return input?.labels?.[0]?.textContent.trim() === expected;
          }, id, names[index]), { timeoutMsg: `Theme radio ${id} should have label ${names[index]}` });
        }
      }
      const nextTheme = themeIds[(themeIds.indexOf(originalTheme) + 1) % themeIds.length];
      await browser.execute(element => element.focus(), await themeOption(originalTheme));
      await browser.keys("Tab");
      expect(await browser.execute(() => document.activeElement.closest('[role="radiogroup"]') === null)).toBe(true);
      await browser.keys(["Shift", "Tab"]);
      await expect(themeOption(originalTheme)).toBeFocused();
      await browser.keys("ArrowRight");
      await expect(themeOption(nextTheme)).toBeFocused();
      await expect(themeOption(nextTheme)).toBeSelected();
      await expect(themeOption(originalTheme)).not.toBeSelected();
      await expect($("html")).toHaveAttribute("data-theme", nextTheme);

      const firstTheme = themeOption(themeIds[0]);
      await firstTheme.parentElement().click();
      await browser.execute(input => {
        const group = input.closest('[role="radiogroup"]');
        const parent = group.parentElement;
        // Model a loading dialog whose last tab stop is its selected radio.
        group.closest('[role="dialog"]').append(group);
        window.__tautermRestoreRadioGroup = () => {
          parent.append(group);
          delete window.__tautermRestoreRadioGroup;
        };
        input.focus();
      }, await firstTheme);
      try {
        await browser.keys("Tab");
        expect(await browser.execute(() => Boolean(document.activeElement.closest('[role="dialog"]')))).toBe(true);
        await expect(firstTheme).not.toBeFocused();
        await browser.keys(["Shift", "Tab"]);
        await expect(firstTheme).toBeFocused();
      } finally {
        await browser.execute(() => window.__tautermRestoreRadioGroup());
      }
    }, async () => {
      await testId("settings-category-appearance").click();
      await themeOption(originalTheme).parentElement().click();
      await selectLanguage(originalLanguage === "en-US" ? "English" : "中文");
      await closeSettings();
    });
  });

  it("keeps settings shortcuts and Escape scoped to the focused layer", async () => {
    const trigger = testId("app-version");
    await browser.execute(element => element.focus(), await trigger);
    await browser.keys("Enter");
    const dialog = $('[data-testid="settings-overlay"] [role="dialog"][aria-modal="true"]');
    await dialog.waitForDisplayed();
    await testId("settings-category-shortcuts").click();
    const row = $('button[data-shortcut-id="session.new"]');
    await browser.execute(element => element.focus(), await row);
    await browser.keys("Enter");
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await browser.keys("Escape");
    await expect(row).toHaveAttribute("aria-pressed", "false");
    await expect(dialog).toBeDisplayed();
    await browser.keys(["Control", "Shift", "n"]);
    await browser.releaseActions();
    await expect(testId("connect-dialog-overlay")).not.toExist();
    await browser.keys("Escape");
    await testId("settings-overlay").waitForExist({ reverse: true });
    await expect(trigger).toBeFocused();
  });

  it("opens and closes the command palette", async () => {
    await $('[data-testid="command-palette-trigger"]').click();
    const palette = await $('[data-testid="command-palette-overlay"]');
    await palette.waitForDisplayed();
    await expect($('[data-testid="command-palette-input"]')).toBeDisplayed();
    await browser.keys(["Escape"]);
    await palette.waitForDisplayed({ reverse: true });
  });

  it("opens and closes the new-session workflow", async () => {
    await $('[data-testid="new-session-button"]').click();
    const dialog = await $('[data-testid="connect-dialog-overlay"]');
    await dialog.waitForDisplayed();
    const focusedTestId = () => browser.execute(() => document.activeElement?.getAttribute("data-testid"));
    try {
      await browser.waitUntil(async () => await focusedTestId() === "connection-type-serial");
      await browser.keys(["Control", "Shift", "p"]);
      await expect($('[data-testid="command-palette-overlay"]')).not.toBeDisplayed();
      expect(await focusedTestId()).toBe("connection-type-serial");
      await browser.keys(["Shift", "Tab"]);
      await browser.waitUntil(() => browser.execute(() => document.activeElement ===
        Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"] button')).pop()), {
        timeout: 2000,
        timeoutMsg: "Shift+Tab did not wrap to the final action",
      });
      await browser.keys(["Tab"]);
      await browser.waitUntil(async () => await focusedTestId() === "connection-type-serial", {
        timeout: 2000,
        timeoutMsg: "Tab did not wrap to the first session type",
      });
    } finally {
      await browser.keys(["Escape"]);
      await dialog.waitForDisplayed({ reverse: true });
    }
    await browser.waitUntil(async () => await focusedTestId() === "new-session-button");
  });

  it("renders Modbus configuration with RTU client defaults", async () => {
    await $('[data-testid="new-session-button"]').click();
    const dialog = await $('[data-testid="connect-dialog-overlay"]');
    await dialog.waitForDisplayed();

    await testId("connection-type-modbus").click();

    const form = await $('[data-testid="tauterm-modbus-connect-form"]');
    await form.waitForDisplayed();
    await expect($('[data-testid="tauterm-modbus-mode"]')).toHaveValue("rtu");
    await expect($('[data-testid="tauterm-modbus-role"]')).toHaveValue("client");
    await expect($('[data-testid="tauterm-modbus-serial-port"]')).toBeDisplayed();

    await browser.keys(["Escape"]);
    await dialog.waitForDisplayed({ reverse: true });
  });

  it("focuses a session library row and opens its context menu with the keyboard", async () => {
    const stamp = Date.now();
    const name = `e2e tcp ${stamp}`;
    const other = `e2e udp ${stamp}`;
    const port = await availableTcpPort();
    const search = $('aside:has([data-testid="new-session-button"]) input');
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", port, "client");
      await saveNetwork(other, "udp", port, "client");
      const entry = await sessionEntry(name);
      await expect(entry).not.toHaveAttribute("aria-current", "true");
      await expect(entry).toHaveAttribute("title", expect.stringContaining("TCP/UDP"));
      await expect(entry.$("img")).not.toExist();

      await fill(search, name);
      await browser.keys("ArrowDown");
      await expect(entry).toBeFocused();

      await browser.keys(["Shift", "F10"]);
      await browser.releaseActions();
      const menu = $('[role="menu"]');
      await expect(menu).toBeDisplayed();
      await expect(testId("context-action-open")).toBeFocused();
      await browser.keys("Escape");
      await menu.waitForExist({ reverse: true });
      await expect(entry).toBeFocused();
    }, async () => {
      await search.click();
      await browser.keys(["Control", "a"]);
      await browser.releaseActions();
      await browser.keys("Backspace");
      try { await removeSession(other); } finally { await removeSession(name); }
    });
  });

  it("reuses the theme selector in quick tools and preserves hidden tool state", async () => {
    const name = `e2e tcp ${Date.now()}`;
    const peer = await tcpFixture();
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", peer.port, "client");
      await sessionAction(name, "connect");
      const family = await visibleTestId("quick-tool-family");
      const checksumHex = $('[data-segment-value="hex"]');
      const bitwise = $('[data-segment-value="bitwise"]');
      const sizeof = $('[data-segment-value="sizeof"]');
      await checksumHex.parentElement().click();
      await expect(checksumHex).toBeSelected();
      await browser.execute(input => input.focus(), await checksumHex);
      await browser.keys(["Control", "Shift", "p"]);
      await testId("command-palette-input").waitForDisplayed();
      await browser.keys("Escape");
      await testId("command-palette-overlay").waitForExist({ reverse: true });
      await selectOption(family, "bitops");
      await bitwise.parentElement().waitForDisplayed();
      const trackHeight = () => browser.execute(() => {
        const track = document.querySelector('[data-segment-value="bitwise"]').closest('[role="radiogroup"]');
        return track.getBoundingClientRect().height;
      });
      for (const width of [142, 235]) {
        await browser.execute(size => {
          const track = document.querySelector('[data-segment-value="bitwise"]').closest('[role="radiogroup"]');
          track.style.inlineSize = `${size}px`;
        }, width);
        await bitwise.parentElement().click();
        const height = await trackHeight();
        await sizeof.parentElement().click();
        await expect(sizeof).toBeSelected();
        expect(await trackHeight()).toBe(height);
      }
      await selectOption(family, "checksum");
      await expect(checksumHex).toBeSelected();
      const inactiveLensCount = await browser.execute(() => {
        const inactiveTool = document.querySelector('[data-segment-value="sizeof"]').closest('[role="radiogroup"]');
        return inactiveTool.querySelectorAll('[data-testid="selection-lens"]').length;
      });
      expect(inactiveLensCount).toBe(0);
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("configures FTP in the session dialog and uses the standard sidebar connection actions", async () => {
    const filename = "e2e-ftp-listing.txt";
    const peer = await ftpDirectoryFixture(filename);
    const root = await mkdtemp(join(tmpdir(), "tauterm-ftp-e2e-"));
    const defaultName = `FTP @ ${basename(root)}`;
    const customName = `FTP laboratory ${basename(root)}`;
    const listenPort = await availableTcpPort();
    const editedPort = await availableTcpPort();
    const initialAddress = `127.0.0.1:${listenPort}`;
    const editedAddress = `127.0.0.1:${editedPort}`;
    const dialog = testId("connect-dialog-overlay");
    const clientStatus = testId("ftp-client-status");
    const serverStatus = testId("ftp-server-status");
    const selectRole = role => testId("ftp-workspace").$(`input[data-segment-value="${role}"]`).click();
    const waitForListing = () => browser.waitUntil(
      () => browser.execute(file => document.body.innerText.includes(file), filename),
      { timeout: 10_000, timeoutMsg: "FTP workspace did not render the remote listing" },
    );
    await withCleanup(async () => {
      await ensureCredentialStore();

      await testId("new-session-button").click();
      await testId("connection-type-ftp").click();
      const server = testId("ftp-server-profile");
      const ip = server.$('input[name="listen_ip"]');
      const port = server.$('input[name="listen_port"]');
      await expect(ip).toHaveValue("127.0.0.1");
      await expect(port).toHaveValue("21");
      await expect(testId("save-session")).toBeDisabled();
      await fill(port, String(listenPort));
      await fill(server.$('input[name="root"]'), root);
      await expect(testId("session-name")).toHaveAttribute("placeholder", defaultName);
      await fill(server.$('input[name="username"]'), "e2e-server");
      await expect(testId("save-session")).toBeDisabled();
      await fill(server.$('input[name="password"]'), "e2e-local-ftp");
      await selectOption(server.$('select[name="security"]'), "plain");
      if ([listenPort, editedPort].some(port => port >= 50000 && port <= 50031)) {
        await server.$("summary").click();
        await fill(server.$('input[name="passive_end"]'), "51031");
        await fill(server.$('input[name="passive_start"]'), "51000");
      }
      await testId("save-session").click();
      try { await dialog.waitForExist({ reverse: true }); }
      catch (error) {
        console.error("FTP SAVE ERROR", await browser.execute(() => document.querySelector('[data-testid="connect-dialog-overlay"]')?.innerText));
        throw error;
      }
      await expectSessionCard(defaultName, initialAddress);
      await sessionAction(defaultName, "connect");
      await expect(serverStatus).toHaveAttribute("data-active", "true");
      await expect(clientStatus).toHaveAttribute("data-active", "false");

      const client = testId("ftp-client-profile");
      await selectOption(client.$('select[name="security"]'), "plain");
      await fill(client.$('input[name="host"]'), "127.0.0.1");
      await fill(client.$('input[name="port"]'), String(peer.port));
      await client.$('input[name="anonymous"] + div').click();
      await testId("ftp-save-client").click();
      await expect(clientStatus).toHaveAttribute("data-active", "false");
      await testId("ftp-toggle-client").click();
      try { await expect(clientStatus).toHaveAttribute("data-active", "true"); }
      catch (error) {
        throw error;
      }
      await waitForListing();
      const clientRuntime = await runtimeSnapshot(defaultName);

      await sessionAction(defaultName, "disconnect");
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await expect(clientStatus).toHaveAttribute("data-active", "true");
      await waitForListing();
      await sessionAction(defaultName, "configure");
      await expect(dialog).toBeDisplayed();
      await expect(server.$('input[name="password"]')).toHaveValue("");
      await fill(port, String(editedPort));
      await fill(testId("session-name"), customName);
      await testId("save-session").click();
      try { await dialog.waitForExist({ reverse: true }); }
      catch (error) {
        console.error("FTP EDIT SAVE ERROR", await browser.execute(() => document.querySelector('[data-testid="connect-dialog-overlay"]')?.innerText));
        throw error;
      }
      await expectSessionCard(customName, editedAddress);
      expect((await runtimeSnapshot(customName))?.runtimeId).toEqual(clientRuntime?.runtimeId);
      // D07: saving an edit never retargets the live instance; its captured server/client roles stay
      // as they were until the user explicitly applies the latest configuration.
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await expect(clientStatus).toHaveAttribute("data-active", "true");

      const saved = await browser.executeAsync(async (sessionName, done) => {
        try {
          const snapshot = await window.__TAURI_INTERNALS__.invoke("session_library_snapshot");
          const asset = snapshot.sessions.find(session => session.name === sessionName);
          const detail = asset
            ? await window.__TAURI_INTERNALS__.invoke("session_library_get", { savedSessionId: asset.id })
            : null;
          const config = detail?.params;
          done(config ? { host: config.client?.host, root: config.server?.root, hasPassword: "password" in config.server } : null);
        } catch { done(null); }
      }, customName);
      expect(saved).toEqual({ host: "127.0.0.1", root, hasPassword: false });

      await sessionAction(customName, "apply_latest");
      await browser.waitUntil(
        async () => {
          const current = await runtimeSnapshot(customName);
          return Boolean(current?.runtimeId && current.runtimeId !== clientRuntime?.runtimeId);
        },
        {
          timeout: 15000,
          interval: 150,
          timeoutMsg: `apply_latest did not replace runtime ${clientRuntime?.runtimeId} for ${customName}`,
        },
      );
      expect((await runtimeSnapshot(customName))?.runtimeId).not.toEqual(clientRuntime?.runtimeId);
      await expect(clientStatus).toHaveAttribute("data-active", "false");
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await sessionAction(customName, "connect");
      await expect(serverStatus).toHaveAttribute("data-active", "true");
      await selectRole("server");
      await testId("ftp-toggle-server").click();
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await selectRole("client");
      await testId("ftp-toggle-client").click();
      await expect(clientStatus).toHaveAttribute("data-active", "true");
      await waitForListing();

      await selectRole("server");
      await testId("ftp-toggle-server").click();
      await expect(serverStatus).toHaveAttribute("data-active", "true");
      await selectRole("client");
      await testId("ftp-toggle-client").click();
      await expect(clientStatus).toHaveAttribute("data-active", "false");
      await expect(serverStatus).toHaveAttribute("data-active", "true");

      await sessionAction(customName, "disconnect");
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await expect(testId("ftp-toggle-client")).toBeDisplayed();
    }, async () => {
      try {
        await removeSession(customName);
        await removeSession(defaultName);
      } finally {
        await peer.close();
        await rmdir(root);
      }
    });
  });

  it("connects to the same workspace's generated FTPS identity with the default trust configuration", async () => {
    const root = await mkdtemp(join(tmpdir(), "tauterm-ftps-loopback-"));
    const name = "FTP @ " + basename(root);
    const filename = "ftps-loopback-listing.txt";
    const file = join(root, filename);
    const port = await availableTcpPort();
    const dialog = testId("connect-dialog-overlay");
    const server = testId("ftp-server-profile");
    const client = testId("ftp-client-profile");
    const password = "e2e-ftp-fixture-password";
    await writeFile(file, "FTPS loopback");
    await withCleanup(async () => {
      await ensureCredentialStore();
      await testId("new-session-button").click();
      await testId("connection-type-ftp").click();
      await expect(server.$('select[name="security"]')).toHaveValue("explicit_tls");
      await fill(server.$('input[name="listen_port"]'), String(port));
      await fill(server.$('input[name="root"]'), root);
      await fill(server.$('input[name="username"]'), "e2e-ftps");
      await fill(server.$('input[name="password"]'), password);
      if (port >= 50000 && port <= 50031) {
        await server.$("summary").click();
        await fill(server.$('input[name="passive_end"]'), "51031");
        await fill(server.$('input[name="passive_start"]'), "51000");
      }
      await testId("save-session").click();
      await dialog.waitForExist({ reverse: true });
      await sessionAction(name, "connect");
      await expect(testId("ftp-server-status")).toHaveAttribute("data-active", "true");

      await expect(client.$('select[name="security"]')).toHaveValue("explicit_tls");
      await fill(client.$('input[name="host"]'), "127.0.0.1");
      await fill(client.$('input[name="port"]'), String(port));
      await fill(client.$('input[name="username"]'), "e2e-ftps");
      await fill(client.$('input[name="password"]'), password);
      await testId("ftp-save-client").click();
      await testId("ftp-toggle-client").click();
      await browser.waitUntil(
        () => browser.execute(file => document.body.innerText.includes(file), filename),
        { timeout: 10_000, timeoutMsg: "FTPS loopback did not render its directory listing" },
      );
      await expect(testId("ftp-client-status")).toHaveAttribute("data-active", "true");
      await testId("ftp-toggle-client").click();
      await expect(testId("ftp-client-status")).toHaveAttribute("data-active", "false");
      await sessionAction(name, "disconnect");
      await expect(testId("ftp-server-status")).toHaveAttribute("data-active", "false");
    }, async () => {
      try { await removeSession(name); } finally {
        await unlink(file);
        await rmdir(root);
      }
    });
  });

  it("uses the shared directory basename for new and previously generated TFTP card titles", async () => {
    const root = await mkdtemp(join(tmpdir(), "tauterm-tftp-card-"));
    const name = "TFTP @ " + basename(root);
    await withCleanup(async () => {
      await testId("new-session-button").click();
      await testId("connection-type-tftp").click();
      const dialog = testId("connect-dialog-overlay");
      const rootInput = dialog.$('input[name="file_root"]');
      const lowercasePath = join(root, "lowercase-fixture-path").toLowerCase();
      await fill(rootInput, lowercasePath);
      await expect(testId("session-name")).toHaveAttribute("placeholder", "TFTP @ lowercase-fixture-path");
      await fill(rootInput, root);
      await expect(testId("session-name")).toHaveAttribute("placeholder", name);
      await testId("save-session").click();
      await dialog.waitForExist({ reverse: true });
      await expectSessionCard(name, "0.0.0.0:69");
    }, async () => {
      try { await removeSession(name); } finally { await rmdir(root); }
    });
  });

  it("shows built-in SendBar examples directly in all three modes while disconnected", async () => {
    const name = "e2e tcp " + Date.now();
    const peer = await tcpFixture();
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", peer.port, "client");
      await sessionAction(name, "connect");
      await sessionAction(name, "disconnect");
      await (await visibleTestId("send-input")).waitForEnabled({ reverse: true });
      for (const [mode, picker, example] of [
        ["command", "automation-command-selection", "builtin:linux"],
        ["auto-reply", "automation-reply-selection", "builtin:atReply"],
        ["script", "automation-script-selection", "builtin:linuxClock"],
      ]) {
        await (await visibleTestId("sendbar-mode-" + mode)).click();
        const select = await visibleTestId(picker);
        await select.waitForEnabled();
        await browser.waitUntil(() => select.getValue().then(Boolean));
        const initial = await browser.execute(picker => ({
          value: picker.value,
          hasPersonal: [...picker.options].some(option => !option.value.startsWith("builtin:")),
        }), await select);
        if (!initial.hasPersonal) expect(initial.value).toMatch(/^builtin:/);
        await selectOption(select, example);
        await expect($('[data-testid^="automation-"][data-testid$="-examples"]')).not.toExist();
        if (mode === "script") {
          const editor = await visibleTestId("automation-script-editor");
          expect(await editor.getValue()).toContain("local APPLY = false");
          expect(await editor.getProperty("readOnly")).toBe(true);
          await expect(await visibleTestId("automation-script-start")).toBeDisabled();
        } else {
          const content = mode === "command" ? "uname -a" : "AT+GMR";
          const items = testId(`automation-${mode}-list`);
          await browser.waitUntil(async () => (await items.getProperty("textContent")).includes(content), {
            timeoutMsg: `Missing ${content} in the selected ${mode} example`,
          });
        }
      }
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("lays out the SendBar command editor with readable actions", async () => {
    const name = "e2e tcp " + Date.now();
    const peer = await tcpFixture();
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", peer.port, "client");
      await sessionAction(name, "connect");
      await sessionAction(name, "disconnect");
      await (await visibleTestId("send-input")).waitForEnabled({ reverse: true });

      await (await visibleTestId("sendbar-mode-command")).click();
      await selectSendBarAsset("automation-command-selection", "builtin:linux");
      await (await visibleTestId("automation-command-copy-example")).click();
      const add = await visibleTestId("automation-command-add");
      await add.waitForEnabled();
      await add.click();
      const modal = $('[role="dialog"]');
      await modal.waitForDisplayed();
      await expectSendBarDialogLayout(modal, { editor: true });
      await browser.keys("Escape");
      await modal.waitForExist({ reverse: true });

      await browser.waitUntil(() => browser.execute(
        () => document.activeElement?.getAttribute("data-testid") === "automation-command-add",
      ));
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("runs the built-in SendBar Linux clock comparison without writing", async () => {
    const peer = await tcpFixture();
    const name = "e2e tcp " + Date.now();
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port);
      await (await visibleTestId("sendbar-mode-script")).click();
      await selectSendBarAsset("automation-script-selection", "builtin:linuxClock");
      await (await visibleTestId("automation-script-start")).click();

      let request;
      await browser.waitUntil(() => Boolean(request = peer.clients[0]?.received.match(
        /date -u \+%s[^\r\n]*'(__TAUTERM_CLOCK_\w+)'[^\r\n]*\r/,
      )));
      // Simulate the tagged POSIX shell output without executing a date command.
      peer.clients[0].socket.write(`\n${request[1]} 1700000000\r`);
      peer.clients[0].socket.write("\n");
      const output = await visibleTestId("automation-script-output");
      // The output panel is a 120px scroll box that auto-scrolls to the newest line.
      // WebDriver's getText() only reports the lines currently visible in that viewport (the
      // long comparison line wraps and pushes the header line out of view), so read the full
      // innerText and require both lines to be present rather than weakening the assertion.
      await browser.waitUntil(async () => {
        const text = await browser.execute(el => el.innerText, output);
        return text.includes("device minus computer") && text.includes("Compare only.");
      }, {
        timeout: 10_000,
        timeoutMsg: "Script output did not contain both the comparison result and the compare-only line",
      });
      await (await visibleTestId("sendbar-mode-basic")).waitForEnabled();
      expect(peer.clients[0].received).not.toContain("date -u -s");
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("releases SendBar ownership after Lua startup failure, completion and cancellation", async () => {
    const peer = await tcpFixture();
    const name = "e2e tcp " + Date.now();
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port);
      await (await visibleTestId("sendbar-mode-script")).click();
      await selectSendBarAsset("automation-script-selection", "builtin:timer");
      await (await visibleTestId("automation-script-copy-example")).click();

      const editor = await visibleTestId("automation-script-editor");
      await browser.waitUntil(async () => !await editor.getProperty("readOnly"));
      const basic = await visibleTestId("sendbar-mode-basic");
      await fill(editor, "local = invalid");
      await (await visibleTestId("automation-script-start")).click();
      await browser.waitUntil(async () => (await $("body").getText()).includes("syntax error"), {
        timeout: 10_000,
      });
      await basic.waitForEnabled();

      await fill(editor, 'send_text("lua-once")');
      await (await visibleTestId("automation-script-start")).click();
      await browser.waitUntil(() => peer.clients[0].received.includes("lua-once"));
      await basic.waitForEnabled();

      await fill(editor, "sleep(10000)");
      await (await visibleTestId("automation-script-start")).click();
      await (await visibleTestId("automation-script-stop")).click();
      await basic.waitForEnabled();
      await basic.click();
      await visibleTestId("send-input");
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("previews and runs the same SendBar AT reply over a TCP session", async () => {
    const peer = await tcpFixture();
    const name = "e2e tcp " + Date.now();
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port);
      await (await visibleTestId("sendbar-mode-auto-reply")).click();
      await selectSendBarAsset("automation-reply-selection", "builtin:atReply");
      const modal = $('[role="dialog"]');
      await (await visibleTestId("automation-reply-preview")).click();
      await modal.waitForDisplayed();
      await expectSendBarDialogLayout(modal, { editor: true });
      await fill(modal.$("textarea"), "AT\\r\\n");
      await modal.$("button.liquid-primary-button").click();
      await browser.waitUntil(async () => (await modal.getText()).includes("4F 4B 0D 0A"));
      expect(peer.clients[0].received).not.toContain("OK");
      await modal.$("button.liquid-glass-button").click();
      await modal.waitForExist({ reverse: true });

      await (await visibleTestId("automation-reply-start")).click();
      const stop = await visibleTestId("automation-reply-stop");
      await browser.waitUntil(async () => await stop.getAttribute("data-phase") === "running");
      const socket = peer.clients[0].socket;
      socket.write("A");
      socket.write("T\r\n");
      await browser.waitUntil(() => peer.clients[0].received.includes("OK\r\n"));
      await stop.click();
      await (await visibleTestId("sendbar-mode-basic")).waitForEnabled();
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("receives early TCP bytes, confirms TX, handles remote EOF and reconnects the same saved Session", async () => {
    const peer = await tcpFixture();
    const name = `e2e tcp ${Date.now()}`;
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port);
      await received("GREETING-1");
      const first = await runtimeSnapshot(name);
      expect(first?.runtimeId).toMatch(/^[1-9]\d*$/);
      await send("tcp-first");
      await browser.waitUntil(() => peer.clients[0].received.includes("tcp-first"));
      await received("ECHO:tcp-first");
      const history = await visibleTestId("send-history");
      await history.waitForEnabled();
      await history.click();
      await browser.waitUntil(async () => browser.execute((button) => {
        const popup = document.getElementById(button.getAttribute("aria-controls"));
        return popup?.getAttribute("role") === "dialog"
          && popup.contains(document.activeElement)
          && document.activeElement.textContent.includes("tcp-first");
      }, history));
      await browser.keys("Escape");
      await browser.waitUntil(async () => browser.execute((button) =>
        document.activeElement === button && button.getAttribute("aria-expanded") === "false", history));

      peer.clients[0].socket.end();
      await (await visibleTestId("send-input")).waitForEnabled({ reverse: true });
      await sessionAction(name, "connect");
      await (await visibleTestId("send-input")).waitForEnabled();
      await received("GREETING-2");
      const second = await runtimeSnapshot(name);
      expect(second.id).toBe(first.id);
      expect(BigInt(second.runtimeId) > BigInt(first.runtimeId)).toBe(true);
      const staleWrite = await browser.executeAsync(async (id, runtimeId, done) => {
        try {
          await window.__TAURI_INTERNALS__.invoke("write_data", {
            sessionId: id, runtimeId, data: btoa("STALE-WRITE"), transcode: false,
          });
          done("accepted");
        } catch { done("rejected"); }
      }, first.id, first.runtimeId);
      expect(staleWrite).toBe("rejected");
      expect(peer.clients[1].received).not.toContain("STALE-WRITE");
      await send("tcp-second");
      await browser.waitUntil(() => peer.clients[1]?.received.includes("tcp-second"));
      await received("ECHO:tcp-second");
      expect(peer.clients.length).toBe(2);
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("exchanges UDP datagrams and remains usable after disconnect/reconnect", async () => {
    const peer = await udpFixture();
    const name = `e2e udp ${Date.now()}`;
    await withCleanup(async () => {
      await createNetwork(name, "udp", peer.port);
      await send("udp-first");
      await browser.waitUntil(() => peer.received.some(data => data.includes("udp-first")));
      await received("ECHO:udp-first");
      await sessionAction(name, "disconnect");
      await (await visibleTestId("send-input")).waitForEnabled({ reverse: true });
      await sessionAction(name, "connect");
      await (await visibleTestId("send-input")).waitForEnabled();
      await send("udp-second");
      await browser.waitUntil(() => peer.received.some(data => data.includes("udp-second")));
      await received("ECHO:udp-second");
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("publishes TCP server peers before early data and closes active children with their parent", async () => {
    const port = await availableTcpPort();
    const name = `e2e server ${Date.now()}`;
    let peer;
    await withCleanup(async () => {
      await createNetwork(name, "tcp", port, "server");
      peer = await tcpClient(port);
      await received("EARLY-PEER-DATA");
      let entry;
      await browser.waitUntil(async () => Boolean(entry = await findInstanceEntry(name)), {
        timeout: 10_000, timeoutMsg: `Active instance missing: ${name}`,
      });
      const row = entry.parentElement();
      const group = row.parentElement();
      const disclosure = row.$(':scope > button[aria-expanded]');
      const peerEntry = group.$(':scope > ul button');
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      const rootLeft = await entry.getLocation("x");
      expect(await peerEntry.getLocation("x")).toBeGreaterThan(rootLeft);
      await browser.execute(element => element.focus(), await disclosure);
      await browser.keys("Space");
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      expect(await browser.execute(button => button.closest("li").querySelector(":scope > ul") === null, await entry)).toBe(true);
      await browser.keys("Space");
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      await expect(group.$(':scope > ul button')).toBeDisplayed();
      await send("server-reply");
      await browser.waitUntil(() => peer.received.includes("server-reply"));
      await sessionAction(name, "disconnect");
      await browser.waitUntil(() => peer.socket.destroyed);
      await (await visibleTestId("send-input")).waitForEnabled({ reverse: true });
    }, async () => {
      peer?.socket.destroy();
      await removeSession(name);
    });
  });

  it("keeps library selection separate from the active instance and opens a saved asset through Quick Open", async () => {
    const peer = await tcpFixture();
    const stamp = Date.now();
    const alpha = `e2e tcp ${stamp}`;
    const beta = `e2e tcp ${stamp + 1}`;
    await withCleanup(async () => {
      await saveNetwork(alpha, "tcp", peer.port, "client");
      await saveNetwork(beta, "tcp", peer.port, "client");
      // D06: save writes the asset only; no runtime, tab, or connection is created.
      expect(await findInstanceEntry(alpha)).toBeNull();
      expect(await findInstanceEntry(beta)).toBeNull();
      const initiallyOpen = await browser.executeAsync(async done => {
        try { done((await window.__TAURI_INTERNALS__.invoke("get_tabs")).map(tab => tab.name)); }
        catch { done(null); }
      });
      expect(initiallyOpen).toEqual([]);

      await sessionAction(alpha, "connect");
      await (await visibleTestId("send-input")).waitForEnabled();
      await received("GREETING-1");
      expect(await (await findInstanceEntry(alpha)).getAttribute("aria-current")).toBe("true");

      // D32/D33: a single library click selects the asset only. It must not open a second
      // instance, steal the active Pane, or retarget the SendBar.
      await (await sessionEntry(beta)).click();
      await browser.pause(250);
      expect(await findInstanceEntry(beta)).toBeNull();
      expect(await (await findInstanceEntry(alpha)).getAttribute("aria-current")).toBe("true");
      await send("library-alpha");
      await browser.waitUntil(() => peer.clients[0]?.received.includes("library-alpha"));
      await received("ECHO:library-alpha");

      // D34: Quick Open queries saved assets rather than global commands and opens the selection
      // in its own instance while the first instance remains alive.
      await browser.keys(["Control", "p"]);
      await testId("quick-open-overlay").waitForDisplayed();
      await fill(testId("quick-open-input"), beta);
      await testId("quick-open-entry").waitForDisplayed();
      await browser.keys("Enter");
      await testId("quick-open-overlay").waitForExist({ reverse: true });
      await browser.waitUntil(async () => Boolean(await findInstanceEntry(beta)), { timeout: 10_000 });
      await (await visibleTestId("send-input")).waitForEnabled();
      await received("GREETING-2");
      expect(await (await findInstanceEntry(beta)).getAttribute("aria-current")).toBe("true");
      const openTabs = await browser.executeAsync(async done => {
        try { done((await window.__TAURI_INTERNALS__.invoke("get_tabs")).filter(tab => !tab.parentId).map(tab => tab.name).sort()); }
        catch { done(null); }
      });
      expect(openTabs).toEqual([alpha, beta].sort());
    }, async () => {
      try { await removeSession(beta); } catch (error) { console.error("beta cleanup failed", error); }
      try { await removeSession(alpha); } finally { await peer.close(); }
    });
  });

  it("guards a disconnect with a running script, cancels safely and disconnects cleanly after stopping it", async () => {
    const peer = await tcpFixture();
    const name = `e2e tcp ${Date.now()}`;
    const guard = testId("work-guard-dialog");
    const activeTaskCount = () => browser.executeAsync(async done => {
      try {
        const summary = await window.__TAURI_INTERNALS__.invoke("get_runtime_guard_summary");
        done(summary.activeTaskCount);
      } catch { done(-1); }
    });
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port);
      await received("GREETING-1");
      await (await visibleTestId("sendbar-mode-script")).click();
      await selectSendBarAsset("automation-script-selection", "builtin:linuxClock");
      await (await visibleTestId("automation-script-start")).click();
      await browser.waitUntil(async () => (await activeTaskCount()) >= 1, {
        timeout: 10_000, timeoutMsg: "Running script was not reported by the runtime guard",
      });

      await sessionAction(name, "disconnect");
      await guard.waitForDisplayed();
      expect(await guard.getAttribute("data-guard-kind")).toBe("disconnect");
      expect(await testId("work-guard-task-list").getText()).not.toBe("");
      await testId("work-guard-cancel").click();
      await guard.waitForExist({ reverse: true });
      expect((await runtimeSnapshot(name))?.state).toBe("connected");
      expect(await activeTaskCount()).toBeGreaterThanOrEqual(1);

      await (await visibleTestId("automation-script-stop")).click();
      await browser.waitUntil(async () => (await activeTaskCount()) === 0, {
        timeout: 15_000, timeoutMsg: "Stopped script remained in the runtime guard",
      });
      await sessionAction(name, "disconnect");
      await browser.waitUntil(
        async () => {
          const state = (await runtimeSnapshot(name))?.state;
          return state === undefined || state === "disconnected" || await guard.isExisting();
        },
        { timeout: 10_000, timeoutMsg: "Session did not disconnect after stopping its task" },
      );
      expect(await guard.isExisting()).toBe(false);
      const finalState = (await runtimeSnapshot(name))?.state;
      expect(finalState === undefined || finalState === "disconnected").toBe(true);
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("batch edits selected assets and saves then reuses a template without connecting", async () => {
    const peer = await tcpFixture();
    const stamp = Date.now();
    const alpha = `e2e tcp ${stamp}`;
    const beta = `e2e tcp ${stamp + 1}`;
    const templateName = `e2e template ${stamp}`;
    const fromTemplate = `e2e tcp ${stamp + 2}`;
    await withCleanup(async () => {
      await saveNetwork(alpha, "tcp", peer.port, "client");
      await saveNetwork(beta, "tcp", peer.port, "client");
      // D33/D40: Ctrl-click adds to the library selection; the bar offers previewed batch actions.
      await (await sessionEntry(alpha)).click();
      await browser.execute(entry => entry.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })), await sessionEntry(beta));
      await testId("library-selection-bar").waitForDisplayed();
      expect(await testId("selection-edit").isDisplayed()).toBe(true);

      // Regression for the React #310 crash: opening Batch Connect used to add a hook after the
      // closed-state return. The dialog must open for the real selection and close without
      // connecting or unmounting the shell.
      await testId("selection-connect").click();
      await testId("batch-connect-dialog").waitForDisplayed();
      await testId("batch-connect-confirm").waitForDisplayed();
      expect(await findInstanceEntry(alpha)).toBeNull();
      expect(await findInstanceEntry(beta)).toBeNull();
      await browser.keys("Escape");
      await testId("batch-connect-dialog").waitForExist({ reverse: true });
      await testId("library-selection-bar").waitForDisplayed();

      await testId("selection-edit").click();
      await testId("batch-edit-dialog").waitForDisplayed();
      await testId("batch-field-favorite").click();
      await selectOption(testId("batch-edit-favorite"), "on");
      await testId("batch-edit-submit").click();
      await testId("batch-edit-dialog").waitForExist({ reverse: true });
      await browser.waitUntil(async () => browser.executeAsync(async (names, done) => {
        try {
          const snapshot = await window.__TAURI_INTERNALS__.invoke("session_library_snapshot");
          done(snapshot.sessions.filter(item => names.includes(item.name)).every(item => item.favorite === true));
        } catch { done(false); }
      }, [alpha, beta]), { timeout: 10_000, timeoutMsg: "Batch favorite edit was not committed" });
      expect(await (await sessionEntry(alpha)).getText()).toContain("★");
      expect(await findInstanceEntry(alpha)).toBeNull();

      // Save an asset as a template. Creating from that template must open a prefilled shared
      // editor and produce an independent saved asset only on save (no implicit connection).
      await sessionAction(alpha, "save_template");
      const nameInput = await visibleTestId("library-dialog-input");
      await fill(nameInput, templateName);
      await testId("library-dialog-confirm").click();
      // WebKitWebDriver can raise a stale-element error while polling an element that is
      // unmounting after the confirm; check DOM absence directly to keep this transition stable.
      await browser.waitUntil(
        async () => browser.execute(() => !document.querySelector('[data-testid="library-dialog-confirm"]')),
        { timeout: 10_000, timeoutMsg: "The template-name dialog did not close after confirmation" },
      );
      await testId("library-templates-button").click();
      await testId("template-manager").waitForDisplayed();
      let templateId = null;
      await browser.waitUntil(async () => {
        for (const item of await $$('[data-testid^="template-item-"]')) {
          if ((await item.getText()).includes(templateName)) {
            templateId = (await item.getAttribute("data-testid")).replace("template-item-", "");
            return true;
          }
        }
        return false;
      }, { timeout: 10_000, timeoutMsg: "Saved template did not appear" });
      await testId(`template-use-${templateId}`).click();
      await testId("connect-dialog-overlay").waitForDisplayed();
      expect(await testId("session-name").getValue()).toBe(templateName);
      await fill(testId("session-name"), fromTemplate);
      await testId("save-session").click();
      await testId("connect-dialog-overlay").waitForExist({ reverse: true });
      await (await sessionEntry(fromTemplate)).waitForDisplayed();
      expect(await findInstanceEntry(fromTemplate)).toBeNull();
      const openTabs = await browser.executeAsync(async done => {
        try { done((await window.__TAURI_INTERNALS__.invoke("get_tabs")).map(tab => tab.name)); }
        catch { done(null); }
      });
      expect(openTabs).not.toContain(fromTemplate);
    }, async () => {
      try { await removeSession(fromTemplate); } catch (error) { console.error("template asset cleanup failed", error); }
      try { await removeSession(beta); } catch (error) { console.error("beta cleanup failed", error); }
      try { await removeSession(alpha); } finally { await peer.close(); }
    });
  });

  it("opens a saved terminal session without a highlight render loop", async () => {
    const stamp = Date.now();
    const name = `e2e shell ${stamp}`;
    await withCleanup(async () => {
      await testId("new-session-button").click();
      await testId("connection-type-local-shell").click();
      await fill(testId("session-name"), name);
      await testId("save-session").click();
      await testId("connect-dialog-overlay").waitForExist({ reverse: true });
      await (await sessionEntry(name)).waitForDisplayed();
      await sessionAction(name, "connect");
      await browser.waitUntil(async () => browser.execute(() => {
        const terminal = document.querySelector(".xterm");
        return Boolean(terminal && terminal.getBoundingClientRect().height > 0);
      }), { timeout: 20_000, timeoutMsg: "Saved terminal surface did not render" });

      // Regression: a saved-session terminal without a highlight override used to create a fresh
      // fallback object each render, re-running the rule effect and blocking the WebView forever.
      await browser.pause(600);
      const responsive = await browser.execute(() => new Promise(resolve => {
        const started = performance.now();
        requestAnimationFrame(() => resolve(performance.now() - started < 1500));
      }));
      expect(responsive).toBe(true);
      expect(await testId("app-root").isDisplayed()).toBe(true);

      // Search bar keyboard polish: Enter on a focused child button must activate that button
      // instead of being consumed by the container-level match navigation handler.
      await browser.execute(() => {
        document.querySelector(".xterm textarea")?.focus();
      });
      await browser.keys(["Control", "f"]);
      const searchInput = $('[role="search"] input');
      await searchInput.waitForDisplayed({ timeout: 5_000 });
      await fill(searchInput, "prompt");
      const regexToggle = testId("search-regex-toggle");
      await regexToggle.waitForDisplayed();
      await browser.execute(el => el.focus(), await regexToggle);
      await browser.keys("Enter");
      await browser.waitUntil(async () => (await regexToggle.getAttribute("aria-pressed")) === "true", {
        timeout: 3_000,
        timeoutMsg: "Enter on the focused regex toggle did not activate it",
      });
      await browser.keys("Escape");
      await $('[role="search"]').waitForExist({ reverse: true });
    }, async () => {
      try { await removeSession(name); } catch (error) { console.error("shell cleanup failed", error); }
    });
  });

  it("captures a TCP session, records a marker, and opens the read-only replay overlay", async () => {
    const peer = await tcpFixture();
    const stamp = Date.now();
    const name = `e2e tcp ${stamp}`;
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port, "client");
      await testId("capture-toggle").click();
      await testId("capture-popover").waitForDisplayed();
      await testId("capture-start").click();
      await testId("capture-stop-quick").waitForDisplayed();
      await testId("capture-toggle").click();
      await testId("capture-popover").waitForExist({ reverse: true });

      await send("capture-payload");
      await received("ECHO:capture-payload");

      await testId("capture-toggle").click();
      await testId("capture-marker-input").waitForDisplayed();
      await fill(testId("capture-marker-input"), "e2e capture marker");
      await browser.keys("Enter");
      await browser.pause(250);
      await testId("capture-stop").click();
      await browser.waitUntil(async () => (await testId("capture-recent-replay")).isExisting(), {
        timeout: 10_000,
        timeoutMsg: "Stopped capture did not appear in recent captures",
      });
      await testId("capture-recent-replay").click();
      await testId("capture-replay-overlay").waitForDisplayed();
      await browser.waitUntil(async () => browser.execute(() => {
        const overlay = document.querySelector('[data-testid="capture-replay-overlay"]');
        return Boolean(overlay && overlay.innerText.includes("e2e capture marker"));
      }), { timeout: 15_000, timeoutMsg: "Replay overlay did not show the full marker index" });
      expect(await testId("replay-play-toggle").isEnabled()).toBe(true);
      await browser.keys("Escape");
      await testId("capture-replay-overlay").waitForExist({ reverse: true });
    }, async () => {
      try { await browser.keys("Escape"); } catch { /* ignore */ }
      try {
        await browser.executeAsync(async (sessionName, done) => {
          try {
            const tabs = await window.__TAURI_INTERNALS__.invoke("get_tabs");
            const tab = tabs.find(item => item.name === sessionName);
            if (tab) {
              await window.__TAURI_INTERNALS__.invoke("evidence_capture_stop", {
                sessionId: tab.id,
                runtimeId: tab.runtimeId,
              });
            }
          } catch { /* capture may already be stopped */ }
          done(null);
        }, name);
      } catch (error) { console.error("capture cleanup failed", error); }
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  it("keeps SendBar broadcast sync as an explicit unchecked opt-in", async () => {
    const alphaPeer = await tcpFixture();
    const betaPeer = await tcpFixture();
    const stamp = Date.now();
    const alpha = `e2e tcp ${stamp}`;
    const beta = `e2e tcp ${stamp + 1}`;
    await withCleanup(async () => {
      await createNetwork(alpha, "tcp", alphaPeer.port, "client");
      await createNetwork(beta, "tcp", betaPeer.port, "client");

      await testId("broadcast-toggle").click();
      await testId("broadcast-popover").waitForDisplayed();
      await browser.execute(() => {
        for (const checkbox of document.querySelectorAll('[data-testid^="broadcast-target-"]')) {
          if (!checkbox.checked) checkbox.click();
        }
      });
      await browser.pause(120);
      await browser.execute(() => {
        document.querySelector('[data-testid="broadcast-enable-toggle"]')?.click();
      });
      await testId("broadcast-stop").waitForDisplayed();
      await browser.keys("Escape");
      await testId("broadcast-popover").waitForExist({ reverse: true });

      // A previous capture's stopped toast can still be on screen; clear it before touching
      // the SendBar footer on shorter Linux WebView viewports.
      await dismissTransientNotifications();
      // Inactive kept-alive Pane surfaces also mount a hidden SendBar; select the visible one.
      const toggle = await visibleTestId("sendbar-broadcast-toggle");
      await toggle.waitForDisplayed();
      expect(await toggle.isSelected()).toBe(false);

      await send("alpha-only");
      await browser.waitUntil(() => betaPeer.clients[0]?.received.includes("alpha-only"), {
        timeout: 10_000,
        timeoutMsg: "SendBar input did not reach the active session without broadcast opt-in",
      });
      await browser.pause(250);
      expect(alphaPeer.clients[0]?.received.includes("alpha-only") ?? false).toBe(false);

      await toggle.click();
      expect(await toggle.isSelected()).toBe(true);
      await send("fanout-both");
      await browser.waitUntil(
        () => betaPeer.clients[0]?.received.includes("fanout-both")
          && alphaPeer.clients[0]?.received.includes("fanout-both"),
        { timeout: 10_000, timeoutMsg: "Explicit broadcast opt-in did not reach both sessions" },
      );
    }, async () => {
      try {
        if (await testId("broadcast-stop").isExisting()) await testId("broadcast-stop").click();
      } catch { /* broadcast may not be active */ }
      try { await removeSession(beta); } catch (error) { console.error("beta cleanup failed", error); }
      try { await removeSession(alpha); } catch (error) { console.error("alpha cleanup failed", error); }
      await Promise.allSettled([alphaPeer.close(), betaPeer.close()]);
    });
  });

  it("exposes full framing and extractor parameter editing in the Signal Plotter", async () => {
    const peer = await tcpFixture();
    const stamp = Date.now();
    const name = `e2e tcp ${stamp}`;
    await withCleanup(async () => {
      await createNetwork(name, "tcp", peer.port, "client");
      const expanded = await browser.execute(() => {
        const panels = [...document.querySelectorAll('[data-testid="signal-plotter-panel"]')];
        let found = false;
        for (const panel of panels) {
          let node = panel.parentElement;
          while (node && node !== document.body) {
            const button = [...node.children].find(child => child.matches?.('button[aria-expanded]'));
            if (button) {
              if (button.getAttribute("aria-expanded") === "false") button.click();
              found = true;
              break;
            }
            node = node.parentElement;
          }
        }
        return found;
      });
      expect(expanded).toBe(true);
      const panel = await visibleTestId("signal-plotter-panel");
      const details = await panel.$("details");
      if (!(await details.getProperty("open"))) {
        await (await details.$("summary")).click();
      }
      await browser.waitUntil(() => details.getProperty("open"), {
        timeout: 5_000,
        timeoutMsg: "Signal Plotter extractor details did not open",
      });
      const extractorKind = await panel.$('[data-testid="plotter-extractor-kind"]');
      await selectOption(extractorKind, "json");
      // Scope to the selected visible panel: kept-alive Pane surfaces also mount a Signal
      // Plotter, so a document-wide first match can belong to a hidden pane.
      await browser.waitUntil(async () => Boolean(await panel.$('[data-testid="plotter-add-mapping"]')), {
        timeout: 10_000,
        timeoutMsg: "JSON mapping editor did not render",
      });
      const addButtons = await panel.$$('[data-testid="plotter-add-mapping"]');
      const beforeCount = (await panel.$$('[data-testid="plotter-mapping-card"]')).length;
      await addButtons[0].scrollIntoView({ block: "center", inline: "nearest" });
      await addButtons[0].waitForClickable();
      await addButtons[0].click();
      await browser.waitUntil(async () => (
        (await panel.$$('[data-testid="plotter-mapping-card"]')).length === beforeCount + 1
      ), { timeout: 5_000, timeoutMsg: "Add mapping did not create a new JSON field" });
      const framingKind = await panel.$('[data-testid="plotter-framing-kind"]');
      await selectOption(framingKind, "delimiter");
      await browser.waitUntil(async () => Boolean(await panel.$('[data-testid="plotter-start-hex"]')), {
        timeout: 5_000,
        timeoutMsg: "Delimiter framing fields did not render",
      });
      expect(await (await panel.$('[data-testid="plotter-end-hex"]')).isDisplayed()).toBe(true);
    }, async () => {
      try { await removeSession(name); } finally { await peer.close(); }
    });
  });

  after(async () => {
    const errors = await browser.execute(() => window.__tautermE2eErrors || []);
    expect(errors).toEqual([]);
  });
});

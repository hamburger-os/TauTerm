import { tcpFixture, udpFixture, availableTcpPort, tcpClient, ftpDirectoryFixture } from "../helpers/loopback.mjs";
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
  await select.waitForEnabled();
  await select.selectByAttribute("value", id);
  await expect(select).toHaveValue(id);
}
async function findSessionEntry(name) {
  const entry = $(`[data-testid="session-entry"][data-session-name=${JSON.stringify(name)}]`);
  return await entry.isExisting() ? entry : null;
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
  const lines = await browser.execute(
    card => card.innerText.trim().split(/\s*\n\s*/),
    entry,
  );
  expect(lines).toEqual([name, endpoint]);
}
async function sessionAction(name, action) {
  await browser.releaseActions();
  const entry = await sessionEntry(name);
  await entry.click();
  await entry.click({ button: "right" });
  try { await $('[role="menu"]').waitForDisplayed(); }
  catch (error) {
    console.error("Context menu pointer trace:", await browser.execute(() => window.__tautermE2ePointerEvents));
    throw error;
  }
  const item = testId(`context-action-${action}`);
  await item.waitForDisplayed();
  await item.click();
  await $('[role="menu"]').waitForExist({ reverse: true });
}
async function saveNetwork(name, transport, port, role) {
  await testId("new-session-button").click();
  await testId("connection-type-network").click();
  await fill(testId("session-name"), name);
  await testId("network-transport").selectByAttribute("value", transport);
  await testId("network-role").selectByAttribute("value", role);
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
  await fill(await visibleTestId("send-input"), text);
  await (await visibleTestId("send-button")).click();
}
async function received(text) {
  await browser.waitUntil(async () => (await (await visibleTestId("network-workspace")).getText()).includes(text), {
    timeout: 10_000, timeoutMsg: `RX presentation missing: ${text}`,
  });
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
  const confirm = $('[role="alertdialog"] [data-action="confirm"]');
  await confirm.waitForDisplayed();
  await confirm.click();
  await browser.waitUntil(async () => !(await findSessionEntry(name)), { timeout: 10_000 });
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
    const previousFixtures = [];
    for (const entry of await $$('[data-testid="session-entry"]')) {
      const name = await entry.getAttribute("data-session-name");
      if (/^e2e (tcp|udp|server) \d+$/i.test(name)) previousFixtures.push(name);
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
    await testId("settings-close").click();
    await testId("settings-overlay").waitForExist({ reverse: true });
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
      await testId("settings-close").click();
      await overlay.waitForExist({ reverse: true });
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

  it("activates a session and opens its context menu with the keyboard", async () => {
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
      await browser.keys("Tab");
      await expect(entry).toBeFocused();
      await browser.keys("Enter");
      await expect(entry).toHaveAttribute("aria-current", "true");

      await browser.keys(["Shift", "F10"]);
      await browser.releaseActions();
      const menu = $('[role="menu"]');
      await expect(menu).toBeDisplayed();
      await expect(testId("context-action-connect")).toBeFocused();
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
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", await availableTcpPort(), "client");
      await (await sessionEntry(name)).click();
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
      await family.selectByAttribute("value", "bitops");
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
      await family.selectByAttribute("value", "checksum");
      await expect(checksumHex).toBeSelected();
      const inactiveLensCount = await browser.execute(() => {
        const inactiveTool = document.querySelector('[data-segment-value="sizeof"]').closest('[role="radiogroup"]');
        return inactiveTool.querySelectorAll('[data-testid="selection-lens"]').length;
      });
      expect(inactiveLensCount).toBe(0);
    }, async () => removeSession(name));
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
      await server.$('select[name="security"]').selectByAttribute("value", "plain");
      if ([listenPort, editedPort].some(port => port >= 50000 && port <= 50031)) {
        await server.$("summary").click();
        await fill(server.$('input[name="passive_end"]'), "51031");
        await fill(server.$('input[name="passive_start"]'), "51000");
      }
      await testId("save-session").click();
      await dialog.waitForExist({ reverse: true });
      await expect(clientStatus).toHaveAttribute("data-active", "false");
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await expectSessionCard(defaultName, initialAddress);
      await sessionAction(defaultName, "connect");
      await expect(serverStatus).toHaveAttribute("data-active", "true");
      await expect(clientStatus).toHaveAttribute("data-active", "false");

      const client = testId("ftp-client-profile");
      await client.$('select[name="security"]').selectByAttribute("value", "plain");
      await fill(client.$('input[name="host"]'), "127.0.0.1");
      await fill(client.$('input[name="port"]'), String(peer.port));
      await client.$('input[name="anonymous"] + div').click();
      await testId("ftp-save-client").click();
      await expect(clientStatus).toHaveAttribute("data-active", "false");
      await testId("ftp-toggle-client").click();
      await expect(clientStatus).toHaveAttribute("data-active", "true");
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
      await dialog.waitForExist({ reverse: true });
      await expectSessionCard(customName, editedAddress);
      expect((await runtimeSnapshot(customName))?.runtimeId).toEqual(clientRuntime?.runtimeId);

      const saved = await browser.executeAsync(async (sessionName, done) => {
        try {
          const sessions = await window.__TAURI_INTERNALS__.invoke("load_sessions");
          const config = sessions.find(session => session.name === sessionName)?.params;
          done(config ? { host: config.client?.host, root: config.server?.root, hasPassword: "password" in config.server } : null);
        } catch { done(null); }
      }, customName);
      expect(saved).toEqual({ host: "127.0.0.1", root, hasPassword: false });

      await sessionAction(customName, "connect");
      await expect(serverStatus).toHaveAttribute("data-active", "true");
      await selectRole("server");
      await testId("ftp-toggle-server").click();
      await expect(serverStatus).toHaveAttribute("data-active", "false");
      await selectRole("client");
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
      await fill(testId("session-name"), "TFTP @ " + root);
      await testId("save-session").click();
      await dialog.waitForExist({ reverse: true });
      await expectSessionCard(name, "0.0.0.0:69");
    }, async () => {
      try { await removeSession(name); } finally { await rmdir(root); }
    });
  });

  it("shows built-in SendBar examples directly in all three modes while disconnected", async () => {
    const name = "e2e tcp " + Date.now();
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", 9, "client");
      await (await sessionEntry(name)).click();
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
        await select.selectByAttribute("value", example);
        await expect(select).toHaveValue(example);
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
    }, () => removeSession(name));
  });

  it("lays out the SendBar command editor with readable actions", async () => {
    const name = "e2e tcp " + Date.now();
    await withCleanup(async () => {
      await saveNetwork(name, "tcp", 9, "client");
      await (await sessionEntry(name)).click();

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
    }, () => removeSession(name));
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
      const entry = await sessionEntry(name);
      const group = entry.parentElement().parentElement();
      const disclosure = group.$('button[aria-expanded]');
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

  after(async () => {
    const errors = await browser.execute(() => window.__tautermE2eErrors || []);
    expect(errors).toEqual([]);
  });
});

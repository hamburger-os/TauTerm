// Debug/E2E-only startup-health fault injection (`TAUTERM_FAULT_INJECT`).
//
// Run with TAUTERM_E2E_FAULT_INJECTION=1 and TAUTERM_FAULT_INJECT=service_down. The Rust side is
// compiled with debug_assertions, where the fault-injection module exists; release builds do not
// contain the environment variable at all (checked by scripts/stage-release.js).

describe("TauTerm startup health fault injection", () => {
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
      async () => browser.execute(
        () => document.querySelector('[data-testid="app-root"]') !== null,
      ),
      { timeout: 20_000, timeoutMsg: "TauTerm app root was not rendered" },
    );
  });

  it("reports the injected privileged-service degradation", async () => {
    const health = await browser.executeAsync(async done => {
      try { done(await window.__TAURI_INTERNALS__.invoke("get_startup_health")); }
      catch (error) { done({ error: String(error) }); }
    });
    expect(health.error).toBeUndefined();
    expect(Array.isArray(health.items)).toBe(true);
    const unavailable = health.items.find(item => item.id === "virtual_port_privilege_unavailable");
    expect(unavailable).toBeDefined();
    expect(unavailable.level).toBe("degraded");
    expect(unavailable.detail).toContain("fault injection");
    // The benign Info fallback item must be replaced, not relabelled as a degradation.
    expect(health.items.some(item => item.id === "virtual_port_privilege")).toBe(false);
    // The injected state must not fake a fatal failure: the app is usable and shows a notification.
    expect(health.items.some(item => item.level === "fatal")).toBe(false);
  });

  it("shows the degradation as a persistent, closable notification in the shared stack", async () => {
    const persistentSelector = '[data-testid="notification"][data-persistent="true"]';
    const stack = $('[data-testid="notification-stack"]');
    await stack.waitForDisplayed();
    expect(await stack.getAttribute("role")).toBe("region");
    // Many simultaneous degradations must scroll inside the viewport instead of pushing the
    // oldest notice and its close control above the window.
    const stackLayout = await browser.execute(() => {
      const element = document.querySelector('[data-testid="notification-stack"]');
      const style = element ? getComputedStyle(element) : null;
      return style
        ? { overflowY: style.overflowY, maxHeight: style.maxHeight, pointerEvents: style.pointerEvents }
        : null;
    });
    expect(stackLayout).not.toBeNull();
    expect(stackLayout.overflowY).toBe("auto");
    expect(stackLayout.maxHeight).not.toBe("none");
    expect(stackLayout.pointerEvents).toBe("auto");

    // A real overflow probe: non-empty clone cards must make the bounded stack scrollable, and
    // the scroll region itself must accept pointer input rather than passing it through.
    const overflowProbe = await browser.execute(() => {
      const element = document.querySelector('[data-testid="notification-stack"]');
      const card = element?.querySelector('[data-testid="notification"][data-persistent="true"]');
      if (!element || !card) return null;
      const clones = [];
      for (let index = 0; index < 40; index += 1) {
        const clone = card.cloneNode(true);
        clone.setAttribute("data-testid", "notification-overflow-probe");
        element.appendChild(clone);
        clones.push(clone);
      }
      const overflow = element.scrollHeight > element.clientHeight;
      element.scrollTop = element.scrollHeight;
      const scrolled = element.scrollTop > 0;
      for (const clone of clones) clone.remove();
      element.scrollTop = 0;
      return { overflow, scrolled, pointerEvents: getComputedStyle(element).pointerEvents };
    });
    expect(overflowProbe).not.toBeNull();
    expect(overflowProbe.overflow).toBe(true);
    expect(overflowProbe.scrolled).toBe(true);
    expect(overflowProbe.pointerEvents).toBe("auto");

    const notice = $('[data-testid="notification"][data-notification-id="health:virtual_port_privilege_unavailable"]');
    await notice.waitForDisplayed();
    expect(await notice.getAttribute("data-persistent")).toBe("true");
    const text = (await notice.getText()).trim();
    expect(text.length).toBeGreaterThan(0);

    // The old left-bottom click-through startup-health banner is gone for good.
    expect(await $('[data-testid="startup-health-banner"]').isExisting()).toBe(false);

    // The close control is keyboard-focusable, clickable, and has a message-specific name.
    const close = await notice.$("button");
    expect(await close.isExisting()).toBe(true);
    expect(await close.isEnabled()).toBe(true);
    const closeLabel = await close.getAttribute("aria-label");
    expect(closeLabel).toBeTruthy();
    expect(closeLabel).not.toBe("关闭");
    expect(closeLabel).not.toBe("Close");
    expect(closeLabel).toContain(text);

    // The stack, card and close control are real pointer targets; no click-through scrollbar.
    const pointerEvents = await browser.execute(() => {
      const stackElement = document.querySelector('[data-testid="notification-stack"]');
      const card = document.querySelector('[data-testid="notification"][data-persistent="true"]');
      return {
        stack: stackElement ? getComputedStyle(stackElement).pointerEvents : "missing",
        card: card ? getComputedStyle(card).pointerEvents : "missing",
      };
    });
    expect(pointerEvents.stack).toBe("auto");
    expect(pointerEvents.card).toBe("auto");

    // Persistent health notices must outlive the 5 s transient-toast timer.
    await browser.pause(5_500);
    expect(await $(persistentSelector).isDisplayed()).toBe(true);

    const before = (await $$(persistentSelector)).length;
    expect(before).toBeGreaterThan(0);
    await close.click();
    await notice.waitForExist({ reverse: true });
    await browser.waitUntil(
      async () => (await $$(persistentSelector)).length < before,
      { timeout: 5_000, timeoutMsg: "Persistent startup health notification did not close" },
    );
  });
});

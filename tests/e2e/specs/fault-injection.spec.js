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
    const privilege = health.items.find(item => item.id === "virtual_port_privilege");
    expect(privilege).toBeDefined();
    expect(privilege.level).toBe("degraded");
    expect(privilege.detail).toContain("fault injection");
    // The injected state must not fake a fatal failure: the app is usable and shows a notification.
    expect(health.items.some(item => item.level === "fatal")).toBe(false);
  });

  it("shows the degradation as a persistent, closable notification in the shared stack", async () => {
    const persistentSelector = '[data-testid="notification"][data-persistent="true"]';
    const stack = $('[data-testid="notification-stack"]');
    await stack.waitForDisplayed();
    expect(await stack.getAttribute("role")).toBe("region");

    const notice = $(persistentSelector);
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

    // The stack itself is click-through between cards, but the card and its close control are not.
    const pointerEvents = await browser.execute(() => {
      const card = document.querySelector('[data-testid="notification"][data-persistent="true"]');
      return card ? getComputedStyle(card).pointerEvents : "missing";
    });
    expect(pointerEvents).not.toBe("none");

    // Persistent health notices must outlive the 5 s transient-toast timer.
    await browser.pause(5_500);
    expect(await $(persistentSelector).isDisplayed()).toBe(true);

    const before = (await $$(persistentSelector)).length;
    expect(before).toBeGreaterThan(0);
    await close.click();
    await browser.waitUntil(
      async () => (await $$(persistentSelector)).length < before,
      { timeout: 5_000, timeoutMsg: "Persistent startup health notification did not close" },
    );
  });
});

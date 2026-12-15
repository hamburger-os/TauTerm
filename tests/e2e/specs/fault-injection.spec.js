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
    // The injected state must not fake a fatal failure: the app is usable and shows a banner.
    expect(health.items.some(item => item.level === "fatal")).toBe(false);
  });

  it("shows the persistent, click-through startup health banner", async () => {
    const banner = $('[data-testid="startup-health-banner"]');
    await banner.waitForDisplayed();
    const text = await banner.getText();
    expect(text.length).toBeGreaterThan(0);
    expect(await banner.getAttribute("role")).toBe("status");
    const pointerEvents = await browser.execute(() => {
      const element = document.querySelector('[data-testid="startup-health-banner"]');
      return element ? getComputedStyle(element).pointerEvents : "missing";
    });
    expect(pointerEvents).toBe("none");
  });
});

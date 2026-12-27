// Shared E2E setup for the closable startup-health and transient notifications.
//
// A degraded startup item (for example missing com0com payload files in the isolated E2E
// staging) stays in the bottom-right notification stack until the user closes it. The
// persistent card intentionally accepts pointer input, so ordinary smoke/benchmark flows
// close these notices first instead of letting a card cover bottom-bar controls.
// The fault-injection spec deliberately does not call this helper: it asserts the notice.

const PERSISTENT_NOTICE = '[data-testid="notification"][data-persistent="true"]';
const TRANSIENT_NOTICE = '[data-testid="notification"][data-persistent="false"]';

/** Close transient success/error toasts so their interactive stack cannot cover SendBar controls. */
export async function dismissTransientNotifications() {
  if ((await $$(TRANSIENT_NOTICE)).length === 0) return;
  await browser.waitUntil(
    async () => browser.execute(selector => {
      const cards = Array.from(document.querySelectorAll(selector));
      for (const card of cards) card.querySelector("button")?.click();
      return cards.length === 0;
    }, TRANSIENT_NOTICE),
    { timeout: 5_000, interval: 100, timeoutMsg: "Transient notifications were not dismissed" },
  );
}

export async function dismissStartupHealthNotifications() {
  const degraded = await browser.executeAsync(async done => {
    try {
      const health = await window.__TAURI_INTERNALS__.invoke("get_startup_health");
      done((health.items ?? []).filter(item => item.level === "degraded").length);
    } catch (error) {
      done(String(error));
    }
  });
  expect(typeof degraded).toBe("number");

  if (degraded > 0) {
    await browser.waitUntil(
      async () => (await $$(PERSISTENT_NOTICE)).length > 0,
      { timeout: 10_000, timeoutMsg: "Degraded startup health did not surface in the notification stack" },
    );
    // Close one card at a time through the same close handler the user clicks. The DOM click
    // remains stable even when several cards are stacked above bottom-bar controls.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const closed = await browser.execute(selector => {
        const cards = Array.from(document.querySelectorAll(selector));
        const card = cards[cards.length - 1];
        const close = card?.querySelector("button");
        if (!close) return false;
        close.click();
        return true;
      }, PERSISTENT_NOTICE);
      if (!closed) break;
      await browser.pause(100);
      if ((await $$(PERSISTENT_NOTICE)).length === 0) break;
    }
  }
  await browser.waitUntil(
    async () => (await $$(PERSISTENT_NOTICE)).length === 0,
    { timeout: 5_000, timeoutMsg: "Startup health notifications were not dismissed before the test" },
  );
}

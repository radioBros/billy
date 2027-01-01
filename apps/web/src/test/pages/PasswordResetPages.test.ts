import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createVuetify } from "vuetify";
import { createI18n } from "vue-i18n";
import { setActivePinia, createPinia } from "pinia";
import { createRouter, createMemoryHistory } from "vue-router";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import ForgotPassword from "@/pages/ForgotPassword.vue";
import ResetPassword from "@/pages/ResetPassword.vue";
import en from "@/locales/en.json";

const vuetify = createVuetify({ components, directives });
const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });

beforeAll(() => {
  if (!("ResizeObserver" in globalThis)) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
  if (!("visualViewport" in globalThis)) {
    (globalThis as unknown as { visualViewport: unknown }).visualViewport = {
      addEventListener() {},
      removeEventListener() {},
      width: 1024,
      height: 768,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    };
  }
});

const ok = (data: unknown): Response =>
  new Response(JSON.stringify({ data, meta: {}, error: null }), { status: 200, headers: { "Content-Type": "application/json" } });

const makeRouter = async () => {
  const stub = { template: "<div />" };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/login", name: "login", component: stub },
      { path: "/forgot-password", name: "forgot-password", component: stub },
      { path: "/reset-password", name: "reset-password", component: stub },
    ],
  });
  await router.push("/reset-password");
  return router;
};

const bodyOf = (call: unknown[]): Record<string, unknown> => JSON.parse(String((call[1] as RequestInit).body));

beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("ForgotPassword", () => {
  it("submits the email + UI locale and always shows the same confirmation", async () => {
    const fetchMock = vi.fn(async () => ok({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const router = await makeRouter();
    const w = mount(ForgotPassword, { global: { plugins: [vuetify, i18n, router] } });
    await w.find('[data-test="reset-email"] input').setValue("someone@example.com");
    await w.find("form").trigger("submit");
    await flushPromises();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toContain("/v1/auth/password-reset/request");
    expect(bodyOf(fetchMock.mock.calls[0] as unknown[])).toEqual({ email: "someone@example.com", locale: "en" });
    await vi.waitFor(() => expect(w.find('[data-test="reset-sent"]').exists()).toBe(true));
  });
});

describe("ResetPassword", () => {
  it("reads the token from the fragment, scrubs it from the URL, and asks for a 2FA code when needed", async () => {
    window.history.replaceState(null, "", "/reset-password#token=tok_abc");
    const fetchMock = vi.fn(async () => ok({ valid: true, twoFactorRequired: true, email: "w**@example.com" }));
    vi.stubGlobal("fetch", fetchMock);
    const router = await makeRouter();
    const w = mount(ResetPassword, { global: { plugins: [vuetify, i18n, router] } });
    await flushPromises();
    expect(window.location.hash).toBe("");
    expect(bodyOf(fetchMock.mock.calls[0] as unknown[])).toEqual({ token: "tok_abc" });
    await vi.waitFor(() => expect(w.find('[data-test="reset-code"]').exists()).toBe(true));
    expect(w.text()).toContain("w**@example.com");
  });

  it("shows the invalid-link state when the API says the token is unusable", async () => {
    window.history.replaceState(null, "", "/reset-password#token=expired");
    vi.stubGlobal("fetch", vi.fn(async () => ok({ valid: false })));
    const router = await makeRouter();
    const w = mount(ResetPassword, { global: { plugins: [vuetify, i18n, router] } });
    await flushPromises();
    await vi.waitFor(() => expect(w.find('[data-test="reset-invalid"]').exists()).toBe(true));
  });

  it("shows the invalid-link state without calling the API when there is no token", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const router = await makeRouter();
    const w = mount(ResetPassword, { global: { plugins: [vuetify, i18n, router] } });
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(w.find('[data-test="reset-invalid"]').exists()).toBe(true);
  });
});

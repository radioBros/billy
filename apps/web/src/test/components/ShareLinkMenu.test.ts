import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createVuetify } from "vuetify";
import { createI18n } from "vue-i18n";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import ShareLinkMenu from "@/components/ShareLinkMenu.vue";
import { api } from "@/api/client";
import { confirmState, resolveConfirm } from "@/composables/useConfirm";
import en from "@/locales/en.json";

const vuetify = createVuetify({ components, directives });
const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });

const mountIt = () =>
  mount(ShareLinkMenu, {
    props: { documentType: "invoice", documentId: "inv_1" },
    global: { plugins: [vuetify, i18n] },
    attachTo: document.body,
  });

const byTest = (id: string): HTMLElement | null => document.body.querySelector(`[data-test="${id}"]`);

beforeEach(() => {
  vi.restoreAllMocks();
  (globalThis as unknown as { visualViewport: unknown }).visualViewport ??= {
    width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1, addEventListener() {}, removeEventListener() {},
  };
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});

describe("ShareLinkMenu", () => {
  it("creates a link and shows its expiry", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({ publicToken: "tok123", expiresAt: "2027-04-01T00:00:00.000Z" });
    const w = mountIt();
    await w.get('[data-test="doc-action-share"]').trigger("click");
    await flushPromises();
    byTest("share-create")!.click();
    await flushPromises();
    expect(post).toHaveBeenCalledWith("/v1/invoices/inv_1/share", {});
    expect((byTest("share-url")!.querySelector("input") as HTMLInputElement).value).toContain("/public/invoices/tok123");
    expect(byTest("share-expiry")).not.toBeNull();
    w.unmount();
  });

  it("revoke asks for confirmation, then calls DELETE", async () => {
    const del = vi.spyOn(api, "del").mockResolvedValue(undefined as never);
    const w = mountIt();
    await w.get('[data-test="doc-action-share"]').trigger("click");
    await flushPromises();
    byTest("share-revoke")!.click();
    await flushPromises();
    expect(confirmState.open).toBe(true);
    expect(del).not.toHaveBeenCalled();
    resolveConfirm(true);
    await flushPromises();
    expect(del).toHaveBeenCalledWith("/v1/invoices/inv_1/share");
    w.unmount();
  });

  it("does not revoke when the confirm is cancelled", async () => {
    const del = vi.spyOn(api, "del").mockResolvedValue(undefined as never);
    const w = mountIt();
    await w.get('[data-test="doc-action-share"]').trigger("click");
    await flushPromises();
    byTest("share-revoke")!.click();
    await flushPromises();
    resolveConfirm(false);
    await flushPromises();
    expect(del).not.toHaveBeenCalled();
    w.unmount();
  });
});

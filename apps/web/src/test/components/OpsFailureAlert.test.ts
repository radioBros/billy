import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import OpsFailureAlert from "@/components/OpsFailureAlert.vue";
import { useAuthStore } from "@/stores/auth";
import { api } from "@/api/client";
import en from "@/locales/en.json";

vi.mock("@/api/client", () => ({
  api: { get: vi.fn() },
}));

const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: { en },
});

const mountAlert = () =>
  mount(OpsFailureAlert, {
    global: {
      plugins: [i18n],
      stubs: {
        "v-alert": { template: "<div class='v-alert'><slot /><slot name='append' /></div>" },
        "v-btn": { template: "<button><slot /></button>" },
      },
    },
  });

describe("OpsFailureAlert", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    vi.mocked(api.get).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays hidden for non-sysadmins (even account administrators)", async () => {
    useAuthStore().principal = {
      userId: "u1",
      role: "administrator",
      accountId: "a",
      isSysadmin: false,
      capabilities: { canManageSettings: true } as never,
    };
    const w = mountAlert();
    await flushPromises();
    expect(api.get).not.toHaveBeenCalled();
    expect(w.find("[data-test=ops-failure-alert]").exists()).toBe(false);
  });

  it("shows a top-of-content alert when failed jobs exist", async () => {
    useAuthStore().principal = {
      userId: "u1",
      role: "sysadmin",
      accountId: "a",
      isSysadmin: true,
      capabilities: { canManageSettings: true } as never,
    };
    vi.mocked(api.get).mockResolvedValue({
      total: 2,
      byQueue: [{ queue: "email", count: 2 }],
      recent: [],
    });
    const w = mountAlert();
    await flushPromises();
    expect(api.get).toHaveBeenCalledWith("/v1/ops/failures");
    const alert = w.find("[data-test=ops-failure-alert]");
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain("email");
  });

  it("hides after dismiss until the failure count changes", async () => {
    useAuthStore().principal = {
      userId: "u1",
      role: "sysadmin",
      accountId: "a",
      isSysadmin: true,
      capabilities: { canManageSettings: true } as never,
    };
    vi.mocked(api.get).mockResolvedValue({
      total: 1,
      byQueue: [{ queue: "pdf", count: 1 }],
      recent: [],
    });
    const w = mountAlert();
    await flushPromises();
    expect(w.find("[data-test=ops-failure-alert]").exists()).toBe(true);
    const dismissBtn = w.findAll("button").find((b) => b.text().includes("Dismiss"));
    expect(dismissBtn).toBeTruthy();
    await dismissBtn!.trigger("click");
    expect(w.find("[data-test=ops-failure-alert]").exists()).toBe(false);
    expect(localStorage.getItem("billy.opsFailures.dismissedTotal")).toBe("1");
  });
});

<script setup lang="ts">
/**
 * Top-of-content alert for admins when BullMQ has failed jobs (email, PDF, …).
 * Not a notification-bell item — sticky ops signal until dismissed or cleared.
 */
import { ref, computed, watch, onMounted, onBeforeUnmount } from "vue";
import { useI18n } from "vue-i18n";
import { api } from "@/api/client";
import { useAuthStore } from "@/stores/auth";

interface QueueFailureCount {
  queue: string;
  count: number;
}

interface QueueFailureSummary {
  total: number;
  byQueue: QueueFailureCount[];
  recent: Array<{
    queue: string;
    jobId: string;
    failedReason: string;
    finishedOn: number | null;
    attemptsMade: number;
  }>;
}

const POLL_MS = 60_000;
const DISMISS_KEY = "billy.opsFailures.dismissedTotal";

const { t } = useI18n();
const auth = useAuthStore();

const summary = ref<QueueFailureSummary | null>(null);
const dismissedTotal = ref<number | null>(null);
const loading = ref(false);

const canSee = computed(
  () =>
    auth.principal?.role === "administrator" ||
    auth.principal?.capabilities.canManageSettings === true,
);

const visible = computed(() => {
  const total = summary.value?.total ?? 0;
  if (total <= 0) return false;
  if (dismissedTotal.value != null && dismissedTotal.value === total) return false;
  return true;
});

const detailLine = computed(() => {
  const rows = summary.value?.byQueue ?? [];
  if (rows.length === 0) return "";
  return rows
    .map((r) => t("shell.opsFailures.detail", { queue: r.queue, count: r.count }))
    .join(" · ");
});

const load = async (): Promise<void> => {
  if (!canSee.value || loading.value) return;
  loading.value = true;
  try {
    summary.value = await api.get<QueueFailureSummary>("/v1/ops/failures");
  } catch {
    // Banner is best-effort — never block the shell on ops probe failure.
  } finally {
    loading.value = false;
  }
};

const dismiss = (): void => {
  const total = summary.value?.total ?? 0;
  dismissedTotal.value = total;
  try {
    localStorage.setItem(DISMISS_KEY, String(total));
  } catch {
    /* private mode */
  }
};

let timer: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    if (raw != null && raw !== "") dismissedTotal.value = Number(raw);
  } catch {
    /* ignore */
  }
  void load();
  timer = setInterval(() => void load(), POLL_MS);
});

onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});

watch(canSee, (ok) => {
  if (ok) void load();
  else summary.value = null;
});
</script>

<template>
  <v-alert
    v-if="visible"
    type="error"
    variant="tonal"
    density="comfortable"
    class="mb-4"
    role="alert"
    data-test="ops-failure-alert"
    prominent
  >
    <div class="text-subtitle-2">
      {{ t("shell.opsFailures.title", { count: summary!.total }, summary!.total) }}
    </div>
    <div
      v-if="detailLine"
      class="text-body-2 mt-1"
    >
      {{ detailLine }}
    </div>
    <template #append>
      <div class="d-flex ga-1">
        <v-btn
          :loading="loading"
          size="small"
          variant="text"
          @click="load"
        >
          {{ t("shell.opsFailures.refresh") }}
        </v-btn>
        <v-btn
          size="small"
          variant="text"
          @click="dismiss"
        >
          {{ t("shell.opsFailures.dismiss") }}
        </v-btn>
      </div>
    </template>
  </v-alert>
</template>

<script setup lang="ts">
/**
 * Compact top-of-content alert for admins when BullMQ has failed jobs.
 * Links to the Logs page for full detail.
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

// Host-wide ops data (global job queue + log files) spans every account, so
// only the sysadmin may see it (the API enforces the same).
const canSee = computed(() => auth.principal?.isSysadmin === true);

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
    /* best-effort */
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
    density="compact"
    class="mb-3 ops-fail-alert"
    role="alert"
    data-test="ops-failure-alert"
  >
    <div class="ops-fail-alert__row">
      <div class="ops-fail-alert__text">
        <span class="font-weight-medium">
          {{ t("shell.opsFailures.title", { count: summary!.total }, summary!.total) }}
        </span>
        <span
          v-if="detailLine"
          class="ops-fail-alert__detail text-medium-emphasis"
        >
          — {{ detailLine }}
        </span>
      </div>
      <div class="ops-fail-alert__actions">
        <v-btn
          :to="{ name: 'ops-logs', query: { level: 'error' } }"
          prepend-icon="mdi-text-box-search-outline"
          size="small"
          color="error"
          variant="tonal"
        >
          {{ t("shell.opsFailures.viewLogs") }}
        </v-btn>
        <v-btn
          :loading="loading"
          prepend-icon="mdi-refresh"
          size="small"
          color="primary"
          variant="tonal"
          @click="load"
        >
          {{ t("shell.opsFailures.refresh") }}
        </v-btn>
        <v-btn
          prepend-icon="mdi-close"
          size="small"
          color="secondary"
          variant="flat"
          @click="dismiss"
        >
          {{ t("shell.opsFailures.dismiss") }}
        </v-btn>
      </div>
    </div>
  </v-alert>
</template>

<style scoped>
.ops-fail-alert__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  width: 100%;
}
.ops-fail-alert__text {
  flex: 1 1 220px;
  min-width: 0;
  line-height: 1.35;
  font-size: 0.875rem;
}
.ops-fail-alert__detail {
  font-weight: 400;
}
.ops-fail-alert__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex: 0 1 auto;
}
</style>

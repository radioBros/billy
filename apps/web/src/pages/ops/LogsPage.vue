<script setup lang="ts">
/**
 * Admin log viewer — reads api/worker JSON logs via GET /v1/ops/logs.
 */
import { ref, computed, watch, onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { api } from "@/api/client";
import PageHeader from "@/components/PageHeader.vue";
import { useIsMobile } from "@/composables/useIsMobile";

interface LogEntry {
  id: string;
  time: string | null;
  level: string;
  service: string;
  msg: string;
  raw: Record<string, unknown>;
}

interface LogQueryResult {
  entries: LogEntry[];
  nextBefore: string | null;
  files: string[];
}

interface LogFileInfo {
  name: string;
  service: string;
  date: string;
  segment: number;
  sizeBytes: number;
  mtimeMs: number;
}

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const isMobile = useIsMobile();

const service = ref<string>(String(route.query.service ?? "all"));
const level = ref<string>(String(route.query.level ?? "all"));
const q = ref<string>(String(route.query.q ?? ""));
const file = ref<string>(String(route.query.file ?? ""));

const entries = ref<LogEntry[]>([]);
const nextBefore = ref<string | null>(null);
const files = ref<LogFileInfo[]>([]);
const loading = ref(false);
const loadingMore = ref(false);
const errorMessage = ref<string | null>(null);
const selected = ref<LogEntry | null>(null);

const serviceItems = computed(() => [
  { title: t("opsLogs.allServices"), value: "all" },
  { title: t("opsLogs.serviceApi"), value: "api" },
  { title: t("opsLogs.serviceWorker"), value: "worker" },
]);

const levelItems = computed(() => [
  { title: t("opsLogs.allLevels"), value: "all" },
  { title: t("opsLogs.levelInfo"), value: "info" },
  { title: t("opsLogs.levelWarn"), value: "warn" },
  { title: t("opsLogs.levelError"), value: "error" },
]);

const fileItems = computed(() => [
  { title: t("opsLogs.allFiles"), value: "" },
  ...files.value.map((f) => ({ title: f.name, value: f.name })),
]);

const syncQuery = (): void => {
  const query: Record<string, string> = {};
  if (service.value !== "all") query.service = service.value;
  if (level.value !== "all") query.level = level.value;
  if (q.value.trim()) query.q = q.value.trim();
  if (file.value) query.file = file.value;
  void router.replace({ name: "ops-logs", query });
};

const levelColor = (lvl: string): string => {
  if (lvl === "error" || lvl === "fatal") return "error";
  if (lvl === "warn") return "warning";
  if (lvl === "debug" || lvl === "trace") return "grey";
  return "info";
};

const formatTime = (iso: string | null): string => {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
};

const buildParams = (before?: string | null): Record<string, string | number> => {
  const params: Record<string, string | number> = { limit: 200 };
  if (service.value !== "all") params.service = service.value;
  if (level.value !== "all") params.level = level.value;
  if (q.value.trim()) params.q = q.value.trim();
  if (file.value) params.file = file.value;
  if (before) params.before = before;
  return params;
};

const loadFiles = async (): Promise<void> => {
  try {
    const res = await api.get<{ files: LogFileInfo[] }>("/v1/ops/logs/files");
    files.value = res.files;
  } catch {
    /* non-fatal */
  }
};

const load = async (): Promise<void> => {
  loading.value = true;
  errorMessage.value = null;
  selected.value = null;
  try {
    syncQuery();
    const res = await api.get<LogQueryResult>("/v1/ops/logs", buildParams());
    entries.value = res.entries;
    nextBefore.value = res.nextBefore;
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : t("opsLogs.loadError");
    entries.value = [];
    nextBefore.value = null;
  } finally {
    loading.value = false;
  }
};

const loadMore = async (): Promise<void> => {
  if (!nextBefore.value || loadingMore.value) return;
  loadingMore.value = true;
  try {
    const res = await api.get<LogQueryResult>("/v1/ops/logs", buildParams(nextBefore.value));
    const seen = new Set(entries.value.map((e) => e.id));
    for (const e of res.entries) {
      if (!seen.has(e.id)) entries.value.push(e);
    }
    nextBefore.value = res.nextBefore;
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : t("opsLogs.loadError");
  } finally {
    loadingMore.value = false;
  }
};

const detailJson = computed(() =>
  selected.value ? JSON.stringify(selected.value.raw, null, 2) : "",
);

onMounted(async () => {
  await loadFiles();
  await load();
});

watch([service, level, file], () => {
  void load();
});
</script>

<template>
  <div>
    <PageHeader
      :title="t('opsLogs.title')"
      :subtitle="t('opsLogs.subtitle')"
    >
      <template #actions>
        <v-btn
          :loading="loading"
          prepend-icon="mdi-refresh"
          color="primary"
          variant="tonal"
          @click="load"
        >
          {{ t("opsLogs.refresh") }}
        </v-btn>
      </template>
    </PageHeader>

    <v-alert
      v-if="errorMessage"
      type="error"
      variant="tonal"
      density="compact"
      class="mb-4"
      role="alert"
    >
      {{ errorMessage }}
    </v-alert>

    <div
      class="logs-filters mb-4"
      :class="{ 'logs-filters--mobile': isMobile }"
    >
      <v-select
        v-model="service"
        :items="serviceItems"
        :label="t('opsLogs.service')"
        density="compact"
        hide-details
        variant="outlined"
      />
      <v-select
        v-model="level"
        :items="levelItems"
        :label="t('opsLogs.level')"
        density="compact"
        hide-details
        variant="outlined"
      />
      <v-select
        v-model="file"
        :items="fileItems"
        :label="t('opsLogs.file')"
        density="compact"
        hide-details
        variant="outlined"
      />
      <v-text-field
        v-model="q"
        :label="t('opsLogs.search')"
        density="compact"
        hide-details
        clearable
        variant="outlined"
        prepend-inner-icon="mdi-magnify"
        @keyup.enter="load"
        @click:clear="load"
      />
      <v-btn
        color="primary"
        variant="flat"
        @click="load"
      >
        {{ t("opsLogs.apply") }}
      </v-btn>
    </div>

    <v-skeleton-loader
      v-if="loading && entries.length === 0"
      type="table"
    />

    <v-alert
      v-else-if="!loading && entries.length === 0"
      type="info"
      variant="tonal"
      density="compact"
    >
      {{ t("opsLogs.empty") }}
    </v-alert>

    <div
      v-else
      class="logs-table-wrap"
    >
      <table class="logs-table">
        <thead>
          <tr>
            <th>{{ t("opsLogs.time") }}</th>
            <th>{{ t("opsLogs.level") }}</th>
            <th>{{ t("opsLogs.service") }}</th>
            <th>{{ t("opsLogs.msg") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in entries"
            :key="row.id"
            class="logs-table__row"
            @click="selected = row"
          >
            <td class="logs-table__time">
              {{ formatTime(row.time) }}
            </td>
            <td>
              <v-chip
                :color="levelColor(row.level)"
                size="x-small"
                variant="tonal"
                label
              >
                {{ row.level }}
              </v-chip>
            </td>
            <td>{{ row.service || "—" }}</td>
            <td class="logs-table__msg">
              {{ row.msg }}
            </td>
          </tr>
        </tbody>
      </table>

      <div class="d-flex justify-center mt-4">
        <v-btn
          v-if="nextBefore"
          :loading="loadingMore"
          variant="tonal"
          color="primary"
          @click="loadMore"
        >
          {{ t("opsLogs.loadMore") }}
        </v-btn>
        <span
          v-else
          class="text-medium-emphasis text-body-2"
        >
          {{ t("opsLogs.noMore") }}
        </span>
      </div>
    </div>

    <v-dialog
      :model-value="selected != null"
      :max-width="isMobile ? '100%' : '720'"
      scrollable
      @update:model-value="(v: boolean) => { if (!v) selected = null }"
    >
      <v-card v-if="selected">
        <v-card-title class="d-flex align-center">
          <span>{{ t("opsLogs.detail") }}</span>
          <v-spacer />
          <v-btn
            icon="mdi-close"
            variant="text"
            @click="selected = null"
          />
        </v-card-title>
        <v-card-text>
          <div class="mb-2 text-body-2">
            <strong>{{ formatTime(selected.time) }}</strong>
            · {{ selected.service }}
            · {{ selected.level }}
          </div>
          <pre class="logs-detail-json">{{ detailJson }}</pre>
        </v-card-text>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.logs-filters {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)) auto;
  gap: 10px;
  align-items: center;
}
.logs-filters--mobile {
  grid-template-columns: 1fr;
}
.logs-table-wrap {
  overflow-x: auto;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 8px;
}
.logs-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.8125rem;
}
.logs-table th,
.logs-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  vertical-align: top;
}
.logs-table th {
  font-weight: 600;
  background: rgba(var(--v-theme-surface-variant), 0.25);
  white-space: nowrap;
}
.logs-table__row {
  cursor: pointer;
}
.logs-table__row:hover {
  background: rgba(var(--v-theme-primary), 0.06);
}
.logs-table__time {
  white-space: nowrap;
  color: rgba(var(--v-theme-on-surface), 0.7);
}
.logs-table__msg {
  word-break: break-word;
  max-width: 48rem;
}
.logs-detail-json {
  margin: 0;
  padding: 12px;
  border-radius: 8px;
  background: rgba(var(--v-theme-surface-variant), 0.35);
  font-size: 0.75rem;
  overflow: auto;
  max-height: 60vh;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

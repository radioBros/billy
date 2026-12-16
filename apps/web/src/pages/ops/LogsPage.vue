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
  queue: string | null;
  msg: string;
  raw: Record<string, unknown>;
}

interface LogQueryResult {
  entries: LogEntry[];
  nextBefore: string | null;
  files: string[];
  queues: string[];
}

interface LogFileInfo {
  name: string;
  service: string;
  date: string;
  segment: number;
  sizeBytes: number;
  mtimeMs: number;
}

type RangePreset = "last1h" | "last6h" | "last24h" | "last7d" | "last30d" | "custom";

const KNOWN_QUEUES = ["email", "pdf", "notifications", "backup", "cleanup", "recurring", "einvoice"] as const;

const RANGE_MS: Record<Exclude<RangePreset, "custom">, number> = {
  last1h: 3_600_000,
  last6h: 21_600_000,
  last24h: 86_400_000,
  last7d: 604_800_000,
  last30d: 2_592_000_000,
};

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const isMobile = useIsMobile();

const parseRange = (raw: unknown): RangePreset => {
  const s = String(raw ?? "last24h");
  if (s === "last1h" || s === "last6h" || s === "last24h" || s === "last7d" || s === "last30d" || s === "custom") {
    return s;
  }
  return "last24h";
};

const service = ref<string>(String(route.query.service ?? "all"));
const level = ref<string>(String(route.query.level ?? "all"));
const queue = ref<string>(String(route.query.queue ?? "all"));
const q = ref<string>(String(route.query.q ?? ""));
const file = ref<string>(String(route.query.file ?? ""));
const range = ref<RangePreset>(parseRange(route.query.range));
const fromDate = ref<string>(String(route.query.from ?? ""));
const toDate = ref<string>(String(route.query.to ?? ""));

const entries = ref<LogEntry[]>([]);
const nextBefore = ref<string | null>(null);
const files = ref<LogFileInfo[]>([]);
const discoveredQueues = ref<string[]>([]);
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

const rangeItems = computed(() => [
  { title: t("opsLogs.presets.last1h"), value: "last1h" },
  { title: t("opsLogs.presets.last6h"), value: "last6h" },
  { title: t("opsLogs.presets.last24h"), value: "last24h" },
  { title: t("opsLogs.presets.last7d"), value: "last7d" },
  { title: t("opsLogs.presets.last30d"), value: "last30d" },
  { title: t("opsLogs.presets.custom"), value: "custom" },
]);

const queueItems = computed(() => {
  const set = new Set<string>([...KNOWN_QUEUES, ...discoveredQueues.value]);
  return [
    { title: t("opsLogs.allQueues"), value: "all" },
    ...[...set].sort().map((name) => ({ title: name, value: name })),
  ];
});

const fileItems = computed(() => [
  { title: t("opsLogs.allFiles"), value: "" },
  ...files.value.map((f) => ({ title: f.name, value: f.name })),
]);

const headers = computed(() => [
  { title: t("opsLogs.time"), key: "time", width: "160px" },
  { title: t("opsLogs.level"), key: "level", width: "90px" },
  { title: t("opsLogs.service"), key: "service", width: "90px" },
  { title: t("opsLogs.queue"), key: "queue", width: "110px" },
  { title: t("opsLogs.msg"), key: "msg" },
]);

const resolveRangeBounds = (): { from?: string; to?: string } => {
  if (range.value === "custom") {
    return {
      from: fromDate.value || undefined,
      to: toDate.value || undefined,
    };
  }
  const now = Date.now();
  const delta = RANGE_MS[range.value];
  return {
    from: new Date(now - delta).toISOString(),
    to: new Date(now).toISOString(),
  };
};

const syncQuery = (): void => {
  const query: Record<string, string> = {};
  if (service.value !== "all") query.service = service.value;
  if (level.value !== "all") query.level = level.value;
  if (queue.value !== "all") query.queue = queue.value;
  if (q.value.trim()) query.q = q.value.trim();
  if (file.value) query.file = file.value;
  if (range.value !== "last24h") query.range = range.value;
  if (range.value === "custom") {
    if (fromDate.value) query.from = fromDate.value;
    if (toDate.value) query.to = toDate.value;
  }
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
  if (queue.value !== "all") params.queue = queue.value;
  if (q.value.trim()) params.q = q.value.trim();
  if (file.value) params.file = file.value;
  const bounds = resolveRangeBounds();
  if (bounds.from) params.from = bounds.from;
  if (bounds.to) params.to = bounds.to;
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
    if (res.queues?.length) {
      discoveredQueues.value = [...new Set([...discoveredQueues.value, ...res.queues])];
    }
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
    if (res.queues?.length) {
      discoveredQueues.value = [...new Set([...discoveredQueues.value, ...res.queues])];
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : t("opsLogs.loadError");
  } finally {
    loadingMore.value = false;
  }
};

const detailJson = computed(() =>
  selected.value ? JSON.stringify(selected.value.raw, null, 2) : "",
);

const onRowClick = (_: Event, row: { item: LogEntry }): void => {
  selected.value = row.item;
};

onMounted(async () => {
  await loadFiles();
  await load();
});

watch([service, level, queue, file, range], () => {
  void load();
});

watch([fromDate, toDate], () => {
  if (range.value === "custom") void load();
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

    <v-row
      dense
      class="mb-4"
      align="center"
    >
      <v-col cols="12" sm="6" md="4" lg="3" xl="2" xxl="2">
        <v-select
          v-model="service"
          :items="serviceItems"
          :label="t('opsLogs.service')"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col cols="12" sm="6" md="4" lg="3" xl="2" xxl="2">
        <v-select
          v-model="level"
          :items="levelItems"
          :label="t('opsLogs.level')"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col cols="12" sm="6" md="4" lg="3" xl="2" xxl="2">
        <v-select
          v-model="queue"
          :items="queueItems"
          :label="t('opsLogs.queue')"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col cols="12" sm="6" md="4" lg="3" xl="2" xxl="2">
        <v-select
          v-model="range"
          :items="rangeItems"
          :label="t('opsLogs.range')"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col
        v-if="range === 'custom'"
        cols="12"
        sm="6"
        md="4"
        lg="3"
        xl="2"
        xxl="2"
      >
        <v-text-field
          v-model="fromDate"
          :label="t('opsLogs.from')"
          type="date"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col
        v-if="range === 'custom'"
        cols="12"
        sm="6"
        md="4"
        lg="3"
        xl="2"
        xxl="2"
      >
        <v-text-field
          v-model="toDate"
          :label="t('opsLogs.to')"
          type="date"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col cols="12" sm="6" md="4" lg="3" xl="2" xxl="2">
        <v-select
          v-model="file"
          :items="fileItems"
          :label="t('opsLogs.file')"
          density="compact"
          hide-details
          variant="outlined"
        />
      </v-col>
      <v-col cols="12" sm="6" md="4" lg="3" xl="4" xxl="2">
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
      </v-col>
      <v-col cols="12" sm="6" md="4" lg="3" xl="2" xxl="2">
        <v-btn
          block
          color="primary"
          variant="flat"
          @click="load"
        >
          {{ t("opsLogs.apply") }}
        </v-btn>
      </v-col>
    </v-row>

    <v-card
      variant="flat"
      border
    >
      <v-data-table
        :headers="headers"
        :items="entries"
        :loading="loading"
        :items-per-page="-1"
        hide-default-footer
        density="compact"
        hover
        class="logs-table"
        mobile-breakpoint="sm"
        @click:row="onRowClick"
      >
        <template #[`item.time`]="{ item }">
          <span class="logs-table__time">{{ formatTime(item.time) }}</span>
        </template>
        <template #[`item.level`]="{ item }">
          <v-chip
            :color="levelColor(item.level)"
            size="x-small"
            variant="tonal"
            label
          >
            {{ item.level }}
          </v-chip>
        </template>
        <template #[`item.service`]="{ item }">
          {{ item.service || "—" }}
        </template>
        <template #[`item.queue`]="{ item }">
          <v-chip
            v-if="item.queue"
            size="x-small"
            variant="outlined"
            label
          >
            {{ item.queue }}
          </v-chip>
          <span
            v-else
            class="text-medium-emphasis"
          >—</span>
        </template>
        <template #[`item.msg`]="{ item }">
          <span class="logs-table__msg">{{ item.msg }}</span>
        </template>
        <template #no-data>
          {{ t("opsLogs.empty") }}
        </template>
      </v-data-table>

      <div class="d-flex justify-center pa-3">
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
          v-else-if="entries.length > 0"
          class="text-medium-emphasis text-body-2"
        >
          {{ t("opsLogs.noMore") }}
        </span>
      </div>
    </v-card>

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
            <template v-if="selected.queue"> · {{ selected.queue }}</template>
            · {{ selected.level }}
          </div>
          <pre class="logs-detail-json">{{ detailJson }}</pre>
        </v-card-text>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.logs-table :deep(tbody tr) {
  cursor: pointer;
}
.logs-table__time {
  white-space: nowrap;
  color: rgba(var(--v-theme-on-surface), 0.7);
  font-size: 0.8125rem;
}
.logs-table__msg {
  word-break: break-word;
  font-size: 0.8125rem;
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

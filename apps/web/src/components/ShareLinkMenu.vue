<script setup lang="ts">
/**
 * ShareLinkMenu — create / copy / revoke the public share link of an invoice or
 * quote. The raw token is only returned when a link is (re)created, so the URL is
 * shown once; "Create link" rotates any earlier link. Links expire (the API sets
 * `expiresAt`, 90 days by default) and can be revoked at any time.
 */
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { api, ApiError } from "@/api/client";
import { apiBaseUrl } from "@/config";
import { confirm } from "@/composables/useConfirm";
import { toast } from "@/composables/useToast";
import { apiErrorReason } from "@/utils/validationMessages";

const props = defineProps<{
  documentType: "invoice" | "quote";
  documentId: string;
  disabled?: boolean;
}>();

const { t, locale } = useI18n();

const open = ref(false);
const busy = ref(false);
const url = ref<string | null>(null);
const expiresAt = ref<string | null>(null);

const typePath = (): string => (props.documentType === "invoice" ? "invoices" : "quotes");

const create = async (): Promise<void> => {
  busy.value = true;
  try {
    const res = await api.post<{ publicToken: string; expiresAt?: string | null }>(
      `/v1/${typePath()}/${props.documentId}/share`,
      {},
    );
    const root = apiBaseUrl().replace(/\/api\/?$/u, "").replace(/\/$/u, "");
    url.value = `${root}/public/${typePath()}/${res.publicToken}`;
    expiresAt.value = res.expiresAt ?? null;
  } catch (err) {
    toast.error(t("shareLink.error", { code: err instanceof ApiError ? apiErrorReason(err) : "SHARE_FAILED" }));
  } finally {
    busy.value = false;
  }
};

const copy = async (): Promise<void> => {
  if (!url.value) return;
  await navigator.clipboard.writeText(url.value);
  toast.success(t("shareLink.copied"));
};

const revoke = async (): Promise<void> => {
  const ok = await confirm({
    title: t("shareLink.revokeTitle"),
    message: t("shareLink.revokeMessage"),
    confirmText: t("shareLink.revoke"),
    tone: "error",
  });
  if (!ok) return;
  busy.value = true;
  try {
    await api.del(`/v1/${typePath()}/${props.documentId}/share`);
    url.value = null;
    expiresAt.value = null;
    toast.success(t("shareLink.revoked"));
  } catch (err) {
    toast.error(t("shareLink.error", { code: err instanceof ApiError ? apiErrorReason(err) : "REVOKE_FAILED" }));
  } finally {
    busy.value = false;
  }
};
</script>

<template>
  <v-btn color="info" :disabled="disabled" data-test="doc-action-share" @click="open = true">
    <template #prepend>
      <v-icon icon="mdi-link-variant" />
    </template>
    {{ t("shareLink.button") }}
  </v-btn>
  <v-dialog v-model="open" max-width="520">
    <v-card variant="outlined" rounded="lg">
      <v-card-title>{{ t("shareLink.title") }}</v-card-title>
      <v-card-text>
        <p class="mb-4">{{ t("shareLink.intro") }}</p>
        <template v-if="url">
          <v-text-field :model-value="url" :label="t('shareLink.linkLabel')" readonly density="compact" append-inner-icon="mdi-content-copy" data-test="share-url" @click:append-inner="copy" />
          <p v-if="expiresAt" class="text-caption" data-test="share-expiry">
            {{ t("shareLink.expiresOn", { date: new Date(expiresAt).toLocaleDateString(locale) }) }}
          </p>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-btn color="error" variant="text" :disabled="busy" data-test="share-revoke" @click="revoke">{{ t("shareLink.revoke") }}</v-btn>
        <v-spacer />
        <v-btn variant="text" @click="open = false">{{ t("common.close") }}</v-btn>
        <v-btn color="primary" :loading="busy" data-test="share-create" @click="create">
          {{ url ? t("shareLink.regenerate") : t("shareLink.create") }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

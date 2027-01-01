<script setup lang="ts">
import { docLabels, taxIdLabel } from "@billy/shared/doc-labels";
/**
 * Client create/edit form. One component serves both routes: with an `:id`
 * route param it loads + PATCHes; without, it POSTs a new client. Validation
 * mirrors the backend Zod shape (clients/schema.ts): `type` (company|individual),
 * `displayName` required; `legalName` required when company; `firstName`/`lastName`
 * required when individual. Optional: email, phone, vatNumber, billingAddress
 * (structured), preferredCurrency, tags.
 *
 * The billing address is only sent when at least the required Address sub-fields
 * (line1/city/postalCode/country) are present; a fully-empty address block is
 * omitted rather than sent as a half-filled object the backend would reject.
 * The optimistic-concurrency `version` goes via the If-Match header on PATCH.
 * After save we return to the list route.
 */
import { ref, computed, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { api, ApiError } from "@/api/client";
import { translateValidationDetails, apiErrorReason } from "@/utils/validationMessages";
import { LOCALES } from "@billy/shared/locales";
import type { Client } from "@/types/domain";
import AppCard from "@/components/AppCard.vue";
import CountrySelect from "@/components/CountrySelect.vue";
import AddressAutocomplete, { type ResolvedAddress } from "@/components/AddressAutocomplete.vue";
import validations from "@/constants/validations";
import { useFormSubmit, type VuetifyFormRef } from "@/composables/useFormSubmit";
import { useToast } from "@/composables/useToast";
import { useAuthStore } from "@/stores/auth";
import { useEInvoicing } from "@/stores/einvoicing";
import { confirm } from "@/composables/useConfirm";
import { useIsMobile } from "@/composables/useIsMobile";
import { createReusableTemplate } from "@/composables/useReusableTemplate";
import PageHeader from "@/components/PageHeader.vue";
import FormSteps from "@/components/FormSteps.vue";
import type { FormStep } from "@/components/FormSteps.vue";
import FormActions from "@/components/FormActions.vue";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const einvoicing = useEInvoicing();
const isMobile = useIsMobile();

/** Phone wizard steps. Desktop keeps the two stacked cards (details incl.
 *  billing fields, then the address) — both layouts render the same field
 *  groups via the reusable templates below. */
const formSteps = computed<FormStep[]>(() => [
  { key: "details", title: t("formSteps.details"), icon: "mdi-account-outline" },
  { key: "address", title: t("formSteps.address"), icon: "mdi-map-marker-outline" },
  { key: "billing", title: t("formSteps.billing"), icon: "mdi-receipt-text-outline" },
]);
const { Define: DefineIdentity, Reuse: ReuseIdentity } = createReusableTemplate();
const { Define: DefineBilling, Reuse: ReuseBilling } = createReusableTemplate();
const { Define: DefineExtra, Reuse: ReuseExtra } = createReusableTemplate();
const { Define: DefineAddress, Reuse: ReuseAddress } = createReusableTemplate();

const canDelete = computed<boolean>(
  () => auth.principal?.capabilities.canPermanentlyDelete === true,
);

const id = computed<string | null>(() => (route.params.id as string | undefined) ?? null);
const isEdit = computed<boolean>(() => id.value !== null);

type ClientType = "company" | "individual";

const TYPE_OPTIONS = computed(() => [
  { title: t("clients.form.typeCompany"), value: "company" as ClientType },
  { title: t("clients.form.typeIndividual"), value: "individual" as ClientType },
]);

const type = ref<ClientType>("company");
const displayName = ref("");
const legalName = ref("");
const firstName = ref("");
const lastName = ref("");
const email = ref("");
const phone = ref("");
const vatNumber = ref("");
const taxCode = ref("");
// Italian e-invoicing routing: SDI destination code and/or certified email (PEC).
const recipientCode = ref("");
// E-invoicing on and no way to route an invoice to this client yet → nudge.
const showRoutingHint = computed<boolean>(
  () => einvoicing.enabled && recipientCode.value.trim() === "" && pecEmail.value.trim() === "",
);
const pecEmail = ref("");
const preferredCurrency = ref("");
// The client's language — their documents + emails render in it (falls back to
// the company default, then English).
const preferredLanguage = ref<string | null>(null);
// "First Last" contact-person (referral / attention-of).
const referral = ref("");
const tags = ref<string[]>([]);

// Structured billing address (Address: line1/city/postalCode/country required
// once any field is filled; line2/region optional).
const addrLine1 = ref("");
const addrLine2 = ref("");
const addrCity = ref("");
const addrRegion = ref("");
const addrPostalCode = ref("");
const addrCountry = ref("");
// The tax-ID field is named after the country's own number (ABN in Australia, …);
// countries with a plain VAT number keep the translated "VAT number" label.
const vatNumberLabel = computed(() => {
  const countryLabel = taxIdLabel(addrCountry.value, docLabels("en"));
  return countryLabel === docLabels("en").vat ? t("clients.fields.vatNumber") : countryLabel;
});

/** Fill every address field from an autocomplete-resolved address (incl. the
 *  civic/house number, appended to line1 by the component). */
const fillAddress = (a: ResolvedAddress): void => {
  addrLine1.value = a.line1;
  if (a.city) addrCity.value = a.city;
  if (a.region) addrRegion.value = a.region;
  if (a.postalCode) addrPostalCode.value = a.postalCode;
  if (a.country) addrCountry.value = a.country;
};

const version = ref<number | null>(null);

const loading = ref(false);
const errorMessage = ref<string | null>(null);
const fieldErrors = ref<Record<string, string>>({});

const formRef = ref<VuetifyFormRef | null>(null);
const { submit, submitting } = useFormSubmit(formRef);
const { toast } = useToast();

const isCompany = computed(() => type.value === "company");
const isIndividual = computed(() => type.value === "individual");

const required = (v: unknown): boolean | string =>
  (!!v && String(v).trim().length > 0) || t("common.required");
const currencyRule = (v: string): boolean | string =>
  !v || /^[A-Z]{3}$/u.test(v) || t("common.currencyRule");

/** Language dropdown options — driven by the shared LOCALES source of truth. */
const localeItems = LOCALES.map((l) => ({ title: l.nativeName, value: l.code }));

// Any address field filled → the required Address sub-fields become required.
const addressTouched = computed(
  () =>
    !!(
      addrLine1.value ||
      addrLine2.value ||
      addrCity.value ||
      addrRegion.value ||
      addrPostalCode.value ||
      addrCountry.value
    ),
);
const addrRequired = (v: unknown): boolean | string =>
  !addressTouched.value || (!!v && String(v).trim().length > 0) || t("common.required");

const loadClient = async (): Promise<void> => {
  if (!id.value) return;
  loading.value = true;
  errorMessage.value = null;
  try {
    const client = await api.get<Client>(`/v1/clients/${id.value}`);
    type.value = client.type;
    displayName.value = client.displayName ?? "";
    legalName.value = client.legalName ?? "";
    firstName.value = client.firstName ?? "";
    lastName.value = client.lastName ?? "";
    email.value = client.email ?? "";
    phone.value = client.phone ?? "";
    vatNumber.value = client.vatNumber ?? "";
    taxCode.value = client.taxCode ?? "";
    recipientCode.value = client.recipientCode ?? "";
    pecEmail.value = client.pecEmail ?? "";
    preferredCurrency.value = client.preferredCurrency ?? "";
    preferredLanguage.value = client.preferredLanguage ?? null;
    referral.value = client.referral ?? "";
    tags.value = client.tags ?? [];
    const a = client.billingAddress;
    addrLine1.value = a?.line1 ?? "";
    addrLine2.value = a?.line2 ?? "";
    addrCity.value = a?.city ?? "";
    addrRegion.value = a?.region ?? "";
    addrPostalCode.value = a?.postalCode ?? "";
    addrCountry.value = a?.country ?? "";
    version.value = client.version;
  } catch (err) {
    errorMessage.value =
      err instanceof ApiError
        ? t("clients.loadOneError", { code: apiErrorReason(err) })
        : t("clients.loadOneErrorGeneric");
  } finally {
    loading.value = false;
  }
};

const applyValidationDetails = (err: ApiError): void => {
  // Values arrive as machine codes ("field.required") — translate for display.
  fieldErrors.value = translateValidationDetails(err.details);
};

const buildPayload = (): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    type: type.value,
    displayName: displayName.value.trim(),
    tags: tags.value.map((s) => s.trim()).filter(Boolean),
  };
  // Conditional-required naming fields per backend refineByType.
  if (isCompany.value) {
    payload.legalName = legalName.value.trim() || undefined;
  } else {
    payload.firstName = firstName.value.trim() || undefined;
    payload.lastName = lastName.value.trim() || undefined;
  }
  if (email.value.trim()) payload.email = email.value.trim();
  if (phone.value.trim()) payload.phone = phone.value.trim();
  if (vatNumber.value.trim()) payload.vatNumber = vatNumber.value.trim();
  if (taxCode.value.trim()) payload.taxCode = taxCode.value.trim();
  // SDI code is stored uppercase. Edit mode sends an explicit null for an emptied
  // field so a stale code / PEC can actually be cleared.
  const rc = recipientCode.value.trim().toUpperCase();
  if (rc) payload.recipientCode = rc;
  else if (isEdit.value) payload.recipientCode = null;
  const pec = pecEmail.value.trim();
  if (pec) payload.pecEmail = pec;
  else if (isEdit.value) payload.pecEmail = null;
  if (preferredCurrency.value.trim()) payload.preferredCurrency = preferredCurrency.value.trim();
  if (preferredLanguage.value) payload.preferredLanguage = preferredLanguage.value;
  if (referral.value.trim()) payload.referral = referral.value.trim();
  if (addressTouched.value) {
    payload.billingAddress = {
      line1: addrLine1.value.trim(),
      ...(addrLine2.value.trim() ? { line2: addrLine2.value.trim() } : {}),
      city: addrCity.value.trim(),
      ...(addrRegion.value.trim() ? { region: addrRegion.value.trim() } : {}),
      postalCode: addrPostalCode.value.trim(),
      country: addrCountry.value.trim(),
    };
  }
  return payload;
};

// ── Lifecycle actions (edit mode) ─────────────────────────────────────────────
// Archive is open to everyone; delete/anonymize mirror the backend's
// canPermanentlyDelete gate. Delete is also rejected server-side with
// CLIENT_HAS_DOCUMENTS when any document (even archived/deleted) references
// the client — those clients can only be archived (or anonymized for GDPR).

const actionBusy = ref(false);

const runAction = async (fn: () => Promise<void>): Promise<void> => {
  actionBusy.value = true;
  errorMessage.value = null;
  try {
    await fn();
  } catch (err) {
    if (err instanceof ApiError && err.code === "CLIENT_HAS_DOCUMENTS") {
      errorMessage.value = t("clients.deleteBlocked", { name: displayName.value });
    } else {
      errorMessage.value =
        err instanceof ApiError
          ? t("common.actionFailed", { code: apiErrorReason(err) })
          : t("common.actionFailedGeneric");
    }
    toast.error(errorMessage.value);
  } finally {
    actionBusy.value = false;
  }
};

const archiveClient = async (): Promise<void> => {
  if (!id.value) return;
  const ok = await confirm({
    title: t("clients.confirm.archiveTitle"),
    message: t("clients.confirm.archiveMessage", { name: displayName.value }),
    confirmText: t("clients.archive"),
    tone: "warning",
  });
  if (!ok) return;
  await runAction(async () => {
    await api.post(`/v1/clients/${id.value}/archive`, undefined, { ifMatch: version.value ?? undefined });
    toast.success(t("clients.archived"));
    await router.push({ name: "clients" });
  });
};

const deleteClient = async (): Promise<void> => {
  if (!id.value) return;
  const ok = await confirm({
    title: t("clients.confirm.deleteTitle"),
    message: t("clients.confirm.deleteMessage", { name: displayName.value }),
    confirmText: t("common.delete"),
    tone: "error",
  });
  if (!ok) return;
  await runAction(async () => {
    await api.del(`/v1/clients/${id.value}`);
    toast.success(t("clients.deleted"));
    await router.push({ name: "clients" });
  });
};

const anonymizeClient = async (): Promise<void> => {
  if (!id.value) return;
  const ok = await confirm({
    title: t("clients.confirm.anonymizeTitle"),
    message: t("clients.confirm.anonymizeMessage", { name: displayName.value }),
    confirmText: t("clients.anonymize"),
    tone: "error",
  });
  if (!ok) return;
  await runAction(async () => {
    await api.post(`/v1/clients/${id.value}/anonymize`);
    toast.success(t("clients.anonymized"));
    await loadClient();
  });
};

const save = async (): Promise<void> => {
  errorMessage.value = null;
  fieldErrors.value = {};
  try {
    const payload = buildPayload();
    if (isEdit.value && id.value) {
      await api.patch<Client>(`/v1/clients/${id.value}`, payload, {
        ifMatch: version.value ?? undefined,
      });
    } else {
      await api.post<Client>("/v1/clients", payload);
    }
    toast.success(t("clients.saved"));
    await router.push({ name: "clients" });
  } catch (err) {
    if (err instanceof ApiError) {
      applyValidationDetails(err);
      errorMessage.value = t("clients.saveError", { code: apiErrorReason(err) });
    } else {
      errorMessage.value = t("clients.saveErrorGeneric");
    }
    toast.error(errorMessage.value);
  }
};

onMounted(() => {
  void einvoicing.load();
  void loadClient();
});
</script>

<template>
  <div>
    <!-- Field groups, defined once: the desktop cards and the phone steps below
         both render them (see composables/useReusableTemplate). -->
    <DefineIdentity>
      <v-col cols="12" md="6">
        <v-select
          v-model="type"
          :items="TYPE_OPTIONS"
          :label="t('clients.fields.type')"
          :rules="[required]"
          :error-messages="fieldErrors.type"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="displayName"
          :label="t('clients.fields.displayName')"
          :rules="[required]"
          :error-messages="fieldErrors.displayName"
          density="comfortable"
        />
      </v-col>

      <v-col v-if="isCompany" cols="12" md="6">
        <v-text-field
          v-model="legalName"
          :label="t('clients.fields.legalName')"
          :rules="[required]"
          :error-messages="fieldErrors.legalName"
          density="comfortable"
        />
      </v-col>

      <template v-if="isIndividual">
        <v-col cols="12" md="6">
          <v-text-field
            v-model="firstName"
            :label="t('clients.fields.firstName')"
            :rules="[required]"
            :error-messages="fieldErrors.firstName"
            density="comfortable"
          />
        </v-col>
        <v-col cols="12" md="6">
          <v-text-field
            v-model="lastName"
            :label="t('clients.fields.lastName')"
            :rules="[required]"
            :error-messages="fieldErrors.lastName"
            density="comfortable"
          />
        </v-col>
      </template>

      <v-col cols="12" md="6">
        <v-text-field
          v-model="email"
          :label="t('clients.fields.email')"
          type="email"
          :rules="validations.email"
          :error-messages="fieldErrors.email"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="phone"
          :label="t('clients.fields.phone')"
          :error-messages="fieldErrors.phone"
          density="comfortable"
        />
      </v-col>
    </DefineIdentity>
    <DefineBilling>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="vatNumber"
          :label="vatNumberLabel"
          :error-messages="fieldErrors.vatNumber"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="taxCode"
          :label="t('clients.fields.taxCode')"
          :error-messages="fieldErrors.taxCode"
          density="comfortable"
        />
      </v-col>
      <v-col v-if="showRoutingHint" cols="12">
        <v-alert type="info" variant="tonal" density="compact" data-test="client-routing-hint">
          {{ t("einvoicing.clientHint") }}
        </v-alert>
      </v-col>
      <v-col cols="12" md="6" :class="{ 'pb-3': isMobile }">
        <v-text-field
          v-model="recipientCode"
          :label="t('clients.fields.recipientCode')"
          :hint="t('clients.form.recipientCodeHint')"
          persistent-hint
          :rules="validations.recipientCode"
          :error-messages="fieldErrors.recipientCode"
          maxlength="7"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="pecEmail"
          :label="t('clients.fields.pecEmail')"
          type="email"
          :rules="validations.email"
          :error-messages="fieldErrors.pecEmail"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="preferredCurrency"
          :label="t('clients.fields.preferredCurrency')"
          :rules="[currencyRule]"
          :error-messages="fieldErrors.preferredCurrency"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="6" :class="{ 'pb-3': isMobile }">
        <v-select
          v-model="preferredLanguage"
          :items="localeItems"
          :label="t('clients.fields.preferredLanguage')"
          :hint="t('clients.form.languageHint')"
          persistent-hint
          clearable
          density="comfortable"
        />
      </v-col>
    </DefineBilling>
    <DefineExtra>
      <v-col cols="12" md="6">
        <v-text-field
          v-model="referral"
          :label="t('clients.fields.referral')"
          :error-messages="fieldErrors.referral"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" :class="{ 'pb-3': isMobile }">
        <v-combobox
          v-model="tags"
          :label="t('clients.fields.tags')"
          :error-messages="fieldErrors.tags"
          density="comfortable"
          multiple
          chips
          closable-chips
          clearable
          :hint="t('clients.form.tagsHint')"
          persistent-hint
        />
      </v-col>
    </DefineExtra>
    <DefineAddress>
      <v-col cols="12" md="8">
        <AddressAutocomplete
          v-model="addrLine1"
          :label="t('clients.fields.addrLine1')"
          :rules="[addrRequired]"
          :error-messages="fieldErrors['billingAddress.line1']"
          @resolved="fillAddress"
        />
      </v-col>
      <v-col cols="12" md="4">
        <v-text-field
          v-model="addrLine2"
          :label="t('clients.fields.addrLine2')"
          :error-messages="fieldErrors['billingAddress.line2']"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="4">
        <v-text-field
          v-model="addrCity"
          :label="t('clients.fields.addrCity')"
          :rules="[addrRequired]"
          :error-messages="fieldErrors['billingAddress.city']"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="2">
        <v-text-field
          v-model="addrRegion"
          :label="t('clients.fields.addrRegion')"
          :error-messages="fieldErrors['billingAddress.region']"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="2">
        <v-text-field
          v-model="addrPostalCode"
          :label="t('clients.fields.addrPostalCode')"
          :rules="[addrRequired]"
          :error-messages="fieldErrors['billingAddress.postalCode']"
          density="comfortable"
        />
      </v-col>
      <v-col cols="12" md="4">
        <CountrySelect
          v-model="addrCountry"
          :label="t('clients.fields.addrCountry')"
          :rules="[addrRequired]"
          :error-messages="fieldErrors['billingAddress.country']"
          clearable
        />
      </v-col>
    </DefineAddress>

    <PageHeader back :title="isEdit ? t('clients.editTitle') : t('clients.newTitle')">
      <!-- Phone: the danger-zone actions live in an overflow menu on the title row. -->
      <template v-if="isEdit && !loading" #mobile-actions>
        <v-menu location="bottom end">
          <template #activator="{ props: menuProps }">
            <v-btn
              v-bind="menuProps"
              icon="mdi-dots-vertical"
              variant="text"
              :loading="actionBusy"
              :aria-label="t('rowActions.menu')"
              data-test="client-actions-menu"
            />
          </template>
          <v-list density="comfortable" min-width="220">
            <v-list-item
              prepend-icon="mdi-archive-arrow-down-outline"
              base-color="warning"
              :disabled="actionBusy"
              :title="t('clients.archive')"
              @click="archiveClient"
            />
            <v-list-item
              v-if="canDelete"
              prepend-icon="mdi-delete-outline"
              base-color="error"
              :disabled="actionBusy"
              :title="t('common.delete')"
              @click="deleteClient"
            />
            <v-list-item
              v-if="canDelete"
              prepend-icon="mdi-incognito"
              base-color="error"
              :disabled="actionBusy"
              :title="t('clients.anonymize')"
              @click="anonymizeClient"
            />
          </v-list>
        </v-menu>
      </template>
    </PageHeader>

    <v-alert v-if="errorMessage" type="error" variant="tonal" density="compact" class="mb-4" role="alert">
      {{ errorMessage }}
    </v-alert>

    <v-card v-if="loading" variant="outlined" rounded="lg" class="pa-8 text-center">
      <v-progress-circular indeterminate />
    </v-card>

    <v-form v-else ref="formRef" @submit.prevent="submit(save)">
      <!-- Phone: details → address → billing / e-invoicing wizard. -->
      <FormSteps v-if="isMobile" :steps="formSteps">
        <template #details>
          <AppCard>
            <v-row>
              <ReuseIdentity />
              <ReuseExtra />
            </v-row>
          </AppCard>
        </template>
        <template #address>
          <AppCard>
            <v-row>
              <ReuseAddress />
            </v-row>
          </AppCard>
        </template>
        <template #billing>
          <AppCard>
            <v-row>
              <ReuseBilling />
            </v-row>
          </AppCard>
        </template>
        <template #actions>
          <FormActions>
            <v-btn color="primary" variant="flat" type="submit" :loading="submitting">
              {{ isEdit ? t("common.saveChanges") : t("clients.create") }}
            </v-btn>
          </FormActions>
        </template>
      </FormSteps>

      <template v-else>
        <AppCard :title="t('clients.form.details')">
          <v-row>
            <ReuseIdentity />
            <ReuseBilling />
            <ReuseExtra />
          </v-row>
        </AppCard>

        <AppCard :title="t('clients.form.billingAddress')">
          <v-row>
            <ReuseAddress />
          </v-row>
          <template #actions>
            <v-btn variant="text" @click="router.back()">{{ t("common.cancel") }}</v-btn>
            <v-spacer />
            <v-btn color="primary" type="submit" :loading="submitting">
              {{ isEdit ? t("common.saveChanges") : t("clients.create") }}
            </v-btn>
          </template>
        </AppCard>
      </template>
    </v-form>

    <AppCard v-if="isEdit && !loading && !isMobile" :title="t('clients.dangerZone.title')">
      <div class="text-body-2 mb-4" style="color: var(--v-billy-text-3)">
        {{ t("clients.dangerZone.hint") }}
      </div>
      <div class="d-flex flex-wrap" style="gap: 12px">
        <v-btn
          color="warning"
          variant="tonal"
          prepend-icon="mdi-archive-arrow-down-outline"
          :loading="actionBusy"
          @click="archiveClient"
        >
          {{ t("clients.archive") }}
        </v-btn>
        <v-btn
          v-if="canDelete"
          color="error"
          variant="tonal"
          prepend-icon="mdi-delete-outline"
          :loading="actionBusy"
          @click="deleteClient"
        >
          {{ t("common.delete") }}
        </v-btn>
        <v-btn
          v-if="canDelete"
          color="error"
          variant="text"
          prepend-icon="mdi-incognito"
          :loading="actionBusy"
          @click="anonymizeClient"
        >
          {{ t("clients.anonymize") }}
        </v-btn>
      </div>
    </AppCard>
  </div>
</template>

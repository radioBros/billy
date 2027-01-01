<script setup lang="ts">
/**
 * "Choose a new password" — step 2 of the self-service reset, opened from the
 * emailed link `/reset-password#token=…`.
 *
 *  - The token lives in the URL FRAGMENT (never sent to a server / logged / put
 *    in a Referer). It is read once and immediately removed from the address
 *    bar and history.
 *  - The page asks the API whether the link is usable and whether the account
 *    has 2FA; if so a TOTP (or backup) code is required — a reset never
 *    bypasses two-factor authentication.
 *  - Success does NOT sign in: the user goes back to /login and signs in with
 *    the new password (and their second factor).
 */
import { ref, computed, onMounted } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { api, ApiError } from "@/api/client";
import validations, { passwordMatch } from "@/constants/validations";
import { translateValidationCode } from "@/utils/validationMessages";
import { useIsMobile } from "@/composables/useIsMobile";

interface VuetifyFormRef {
  validate: () => Promise<{ valid: boolean }>;
}
type Inspect = { valid: false } | { valid: true; twoFactorRequired: boolean; email: string };

const { t, locale } = useI18n();
const router = useRouter();
const isMobile = useIsMobile();

const token = ref("");
const state = ref<"checking" | "invalid" | "form">("checking");
const email = ref("");
const twoFactorRequired = ref(false);

const formRef = ref<VuetifyFormRef | null>(null);
const newPassword = ref("");
const confirmPassword = ref("");
const showNew = ref(false);
const code = ref("");
const useBackupCode = ref(false);
const loading = ref(false);
const errorMessage = ref<string | null>(null);
const passwordError = ref<string | null>(null);

const confirmRules = computed(() => [...validations.required.loginPassword, passwordMatch(() => newPassword.value)]);
const codeRules = computed(() => (useBackupCode.value ? validations.required.loginPassword : validations.required.totpCode));

/** Read the token from the fragment, then scrub it from the URL + history. */
const takeToken = (): string => {
  const params = new URLSearchParams(window.location.hash.replace(/^#/u, ""));
  const value = params.get("token") ?? "";
  if (window.location.hash) {
    window.history.replaceState(window.history.state, "", window.location.pathname);
  }
  return value;
};

onMounted(async () => {
  token.value = takeToken();
  if (!token.value) {
    state.value = "invalid";
    return;
  }
  try {
    const info = await api.post<Inspect>("/v1/auth/password-reset/inspect", { token: token.value });
    if (info.valid) {
      email.value = info.email;
      twoFactorRequired.value = info.twoFactorRequired;
      state.value = "form";
    } else {
      state.value = "invalid";
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "RATE_LIMITED") {
      state.value = "form";
      errorMessage.value = t("login.errors.rateLimited");
    } else {
      state.value = "invalid";
    }
  }
});

const toggleBackupCode = (): void => {
  useBackupCode.value = !useBackupCode.value;
  code.value = "";
};

const onSubmit = async (): Promise<void> => {
  errorMessage.value = null;
  passwordError.value = null;
  if (formRef.value && !(await formRef.value.validate()).valid) return;
  loading.value = true;
  try {
    await api.post<{ ok: true }>("/v1/auth/password-reset/confirm", {
      token: token.value,
      newPassword: newPassword.value,
      ...(twoFactorRequired.value ? { code: code.value.trim() } : {}),
      locale: locale.value,
    });
    await router.replace({ name: "login", query: { reset: "1" } });
  } catch (err) {
    if (!(err instanceof ApiError)) {
      errorMessage.value = t("passwordReset.genericError");
    } else if (err.code === "RESET_TOKEN_INVALID") {
      state.value = "invalid";
    } else if (err.code === "TWO_FACTOR_INVALID" || err.code === "TWO_FACTOR_REQUIRED") {
      errorMessage.value = t("passwordReset.invalidCode");
      code.value = "";
    } else if (err.code === "RATE_LIMITED") {
      errorMessage.value = t("login.errors.rateLimited");
    } else if (err.code === "VALIDATION_FAILED") {
      const reason = (err.details as Record<string, string> | undefined)?.newPassword;
      passwordError.value = reason ? translateValidationCode(reason) : t("passwordReset.genericError");
    } else {
      errorMessage.value = t("passwordReset.genericError");
    }
  } finally {
    loading.value = false;
  }
};
</script>

<template>
  <v-app>
    <v-main>
      <main :aria-label="t('passwordReset.resetTitle')">
        <v-container class="fill-height" :class="{ 'auth--mobile': isMobile }" fluid>
          <v-row justify="center" align="center">
            <v-col cols="12" sm="8" md="5" lg="4">
              <v-card :elevation="isMobile ? 0 : 4" rounded="lg">
                <div class="d-flex justify-center pt-8 pb-2 px-6">
                  <v-img src="/billy.png" alt="billy" :max-width="200" :max-height="64" contain />
                </div>
                <v-card-text class="px-6">
                  <div v-if="state === 'checking'" class="d-flex justify-center py-8">
                    <v-progress-circular indeterminate color="primary" />
                  </div>

                  <template v-else-if="state === 'invalid'">
                    <h1 class="auth-title">{{ t("passwordReset.invalidTitle") }}</h1>
                    <p class="text-body-2 text-medium-emphasis mb-4" data-test="reset-invalid">{{ t("passwordReset.invalidBody") }}</p>
                    <v-btn color="primary" block :to="{ name: 'forgot-password' }">{{ t("passwordReset.requestNew") }}</v-btn>
                  </template>

                  <template v-else>
                    <h1 class="auth-title">{{ t("passwordReset.resetTitle") }}</h1>
                    <p class="text-body-2 text-medium-emphasis mb-4">{{ t("passwordReset.resetIntro", { email }) }}</p>
                    <v-alert v-if="errorMessage" type="error" variant="tonal" density="compact" class="mb-4" role="alert">
                      {{ errorMessage }}
                    </v-alert>
                    <v-form ref="formRef" @submit.prevent="onSubmit">
                      <!-- Hidden username so password managers file the new password under the right account. -->
                      <input type="text" autocomplete="username" :value="email" hidden readonly />
                      <v-text-field
                        v-model="newPassword"
                        :label="t('passwordReset.newPassword')"
                        :rules="validations.required.passwordPolicy"
                        :error-messages="passwordError ?? undefined"
                        :hint="t('passwordReset.policyHint')"
                        persistent-hint
                        :type="showNew ? 'text' : 'password'"
                        :append-inner-icon="showNew ? 'mdi-eye-off' : 'mdi-eye'"
                        autocomplete="new-password"
                        autofocus
                        data-test="reset-new-password"
                        @click:append-inner="showNew = !showNew"
                        @update:model-value="passwordError = null"
                      />
                      <v-text-field
                        v-model="confirmPassword"
                        :label="t('passwordReset.confirmPassword')"
                        :rules="confirmRules"
                        :type="showNew ? 'text' : 'password'"
                        autocomplete="new-password"
                        class="mt-3"
                        data-test="reset-confirm-password"
                      />

                      <template v-if="twoFactorRequired">
                        <p class="text-body-2 text-medium-emphasis mt-2 mb-2">{{ t("passwordReset.twoFactorHint") }}</p>
                        <v-text-field
                          v-model="code"
                          :label="useBackupCode ? t('login.twoFactor.backupCodeLabel') : t('login.twoFactor.codeLabel')"
                          :rules="codeRules"
                          :inputmode="useBackupCode ? 'text' : 'numeric'"
                          :maxlength="useBackupCode ? 32 : 6"
                          autocomplete="one-time-code"
                          data-test="reset-code"
                        />
                        <div class="text-center">
                          <v-btn variant="text" color="primary" size="small" @click="toggleBackupCode">
                            {{ useBackupCode ? t("login.twoFactor.useAppCode") : t("login.twoFactor.useBackupCode") }}
                          </v-btn>
                        </div>
                        <p class="text-caption text-medium-emphasis mt-1">{{ t("passwordReset.lostTwoFactor") }}</p>
                      </template>

                      <v-btn type="submit" color="primary" block class="mt-4" :size="isMobile ? 'x-large' : undefined" :loading="loading">
                        {{ t("passwordReset.submit") }}
                      </v-btn>
                    </v-form>
                  </template>

                  <v-btn variant="text" block class="mt-3" :to="{ name: 'login' }">{{ t("passwordReset.backToLogin") }}</v-btn>
                </v-card-text>
              </v-card>
            </v-col>
          </v-row>
        </v-container>
      </main>
    </v-main>
  </v-app>
</template>

<style scoped>
.auth--mobile {
  min-height: 100dvh;
  padding: 24px 12px calc(24px + env(safe-area-inset-bottom, 0px));
}
.auth--mobile :deep(.v-card) {
  background: transparent;
  border: 0 !important;
}
.auth-title {
  margin: 0 0 12px;
  font-size: 1.35rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  text-align: center;
}
</style>

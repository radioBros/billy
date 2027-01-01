<script setup lang="ts">
/**
 * "Forgot password" — step 1 of the self-service reset. Asks for the account
 * email and ALWAYS shows the same confirmation afterwards (the API never says
 * whether the address has an account). The email carries a single-use link to
 * /reset-password that expires in 30 minutes.
 */
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { api, ApiError } from "@/api/client";
import validations from "@/constants/validations";
import { useIsMobile } from "@/composables/useIsMobile";

interface VuetifyFormRef {
  validate: () => Promise<{ valid: boolean }>;
}

const { t, locale } = useI18n();
const isMobile = useIsMobile();

const formRef = ref<VuetifyFormRef | null>(null);
const email = ref("");
const loading = ref(false);
const sent = ref(false);
const errorMessage = ref<string | null>(null);

const onSubmit = async (): Promise<void> => {
  errorMessage.value = null;
  if (formRef.value && !(await formRef.value.validate()).valid) return;
  loading.value = true;
  try {
    await api.post<{ ok: true }>("/v1/auth/password-reset/request", {
      email: email.value.trim(),
      locale: locale.value,
    });
    sent.value = true;
  } catch (err) {
    errorMessage.value =
      err instanceof ApiError && err.code === "RATE_LIMITED" ? t("login.errors.rateLimited") : t("passwordReset.genericError");
  } finally {
    loading.value = false;
  }
};
</script>

<template>
  <v-app>
    <v-main>
      <main :aria-label="t('passwordReset.forgotTitle')">
        <v-container class="fill-height" :class="{ 'auth--mobile': isMobile }" fluid>
          <v-row justify="center" align="center">
            <v-col cols="12" sm="8" md="5" lg="4">
              <v-card :elevation="isMobile ? 0 : 4" rounded="lg">
                <div class="d-flex justify-center pt-8 pb-2 px-6">
                  <v-img src="/billy.png" alt="billy" :max-width="200" :max-height="64" contain />
                </div>
                <v-card-text class="px-6">
                  <h1 class="auth-title">{{ sent ? t("passwordReset.sentTitle") : t("passwordReset.forgotTitle") }}</h1>

                  <template v-if="sent">
                    <v-alert type="success" variant="tonal" class="mb-4" role="status" data-test="reset-sent">
                      {{ t("passwordReset.sentBody", { email: email.trim() }) }}
                    </v-alert>
                  </template>

                  <v-form v-else ref="formRef" @submit.prevent="onSubmit">
                    <p class="text-body-2 text-medium-emphasis mb-4">{{ t("passwordReset.forgotIntro") }}</p>
                    <v-alert v-if="errorMessage" type="error" variant="tonal" density="compact" class="mb-4" role="alert">
                      {{ errorMessage }}
                    </v-alert>
                    <v-text-field
                      v-model="email"
                      :label="t('login.email')"
                      :rules="validations.required.email"
                      type="email"
                      autocomplete="username"
                      autofocus
                      data-test="reset-email"
                    />
                    <v-btn type="submit" color="primary" block class="mt-2" :size="isMobile ? 'x-large' : undefined" :loading="loading">
                      {{ t("passwordReset.sendLink") }}
                    </v-btn>
                  </v-form>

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

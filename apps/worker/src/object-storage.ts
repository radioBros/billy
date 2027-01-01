import { Client as MinioClient } from "minio";

/**
 * The worker's S3 client (Garage in every environment since 1.0.5), built once
 * from the same MINIO_* env the api validates in @billy/config. Garage answers
 * only requests signed for its own region and addressed path-style.
 * Outside production a missing key falls back to the dev compose defaults; in
 * production there is no fallback, so a missing credential fails loudly.
 */
let client: MinioClient | null = null;

export const objectStorage = (): MinioClient => {
  if (!client) {
    const prod = process.env.APP_ENV === "production";
    client = new MinioClient({
      endPoint: process.env.MINIO_ENDPOINT ?? "localhost",
      port: process.env.MINIO_PORT ? Number(process.env.MINIO_PORT) : 3900,
      useSSL: (process.env.MINIO_USE_SSL ?? "false") === "true",
      region: process.env.MINIO_REGION ?? "garage",
      pathStyle: true,
      accessKey: process.env.MINIO_ACCESS_KEY ?? (prod ? "" : "GK000000000000000000000001"),
      secretKey: process.env.MINIO_SECRET_KEY ?? (prod ? "" : "0".repeat(63) + "1"),
    });
  }
  return client;
};

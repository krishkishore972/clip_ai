import { fetch } from "expo/fetch";

import { authClient } from "../auth/auth-client";
import { createUploadApi, type UploadApi } from "./uploads";
import { createPreparationApi } from "./preparation";

const baseUrl = process.env.EXPO_PUBLIC_API_URL ?? "";
const getCookie = () => authClient.getCookie();

// The Expo client stores Better Auth cookies in SecureStore. Every request
// supplies them explicitly instead of relying on platform cookie handling.
export function configuredPreparationApi() {
  return createPreparationApi(
    baseUrl,
    (url, request) => fetch(url, request),
    getCookie,
  );
}

export function configuredUploadApi(): UploadApi {
  return createUploadApi(
    baseUrl,
    (url, request) => fetch(url, request),
    getCookie,
  );
}

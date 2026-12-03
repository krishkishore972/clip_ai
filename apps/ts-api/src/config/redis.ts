import { z } from "zod";

const redisUrl = z
  .string()
  .trim()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "redis:" || url.protocol === "rediss:") &&
        !!url.hostname &&
        !url.search &&
        !url.hash &&
        /^\/(?:\d+)?$/.test(url.pathname || "/")
      );
    } catch {
      return false;
    }
  });

const schema = z.object({
  REDIS_URL: redisUrl.default("redis://127.0.0.1:6379"),
});

export type RedisConfig = z.infer<typeof schema>;

export function loadRedisConfig(env: NodeJS.ProcessEnv): RedisConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // A Redis URL can contain a password. Do not include its value in errors.
    throw new Error("Invalid Redis configuration: REDIS_URL");
  }
  return parsed.data;
}

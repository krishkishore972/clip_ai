import { expo } from "@better-auth/expo";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { getPrismaClient } from "./prisma.js";

export const auth = betterAuth({
  database: prismaAdapter(getPrismaClient(), {
    provider: "postgresql", // or "mysql", "sqlite", ...etc
  }),
  //...other options
  plugins: [expo()],

   trustedOrigins: [
    "mobile://",

    // Only for local Expo Go development.
    ...(process.env.NODE_ENV === "development"
      ? ["exp://192.168.1.19:8081/**"]
      : []),
  ],

   emailAndPassword: {
    enabled: true,
  },
  
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID as string,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
    },
  },
});

import { styled } from "nativewind";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Image,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { ActionButton, AppText, Surface } from "@/design-system";
import { nativeColors } from "@/design-system/tokens";
import { configuredUploadApi } from "@/lib/api/mobile-client";
import type { Me } from "@/lib/api/generated";
import { authClient } from "@/lib/auth/auth-client";

const AuthSafeArea = styled(SafeAreaView, { className: "style" });

function AuthScreen({ children }: { children: ReactNode }) {
  return (
    <AuthSafeArea className="flex-1 bg-background">
      <ScrollView contentContainerClassName="grow w-full max-w-[640px] self-center gap-8 px-6 py-8">
        {children}
      </ScrollView>
    </AuthSafeArea>
  );
}

type Mode = "sign-in" | "sign-up";

function SignInScreen() {
  const [mode, setMode] = useState<Mode>("sign-in");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"email" | "google" | null>(null);
  const [message, setMessage] = useState("");

  async function submitEmail() {
    if (busy) return;
    setBusy("email");
    setMessage("");
    try {
      const result =
        mode === "sign-up"
          ? await authClient.signUp.email({
              email: email.trim(),
              password,
              name: name.trim(),
            })
          : await authClient.signIn.email({
              email: email.trim(),
              password,
            });
      if (result.error) {
        setMessage(
          mode === "sign-up"
            ? "Could not create this account. Check the details and try again."
            : "Sign-in failed. Check your email and password.",
        );
      }
    } catch {
      setMessage("Could not reach the sign-in service. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function submitGoogle() {
    if (busy) return;
    setBusy("google");
    setMessage("");
    try {
      const result = await authClient.signIn.social({
        provider: "google",
        callbackURL: "/",
      });
      // Native sign-in resolves after the browser returns; the session hook
      // takes over from here. Cancelling is not an error worth shouting about.
      if (result.error) {
        setMessage("Google sign-in did not complete. Try again.");
      }
    } catch {
      setMessage("Could not open Google sign-in. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const signUp = mode === "sign-up";
  return (
    <AuthScreen>
      <View className="flex-1 items-center justify-center gap-5 py-12">
        <Image
          source={require("../../assets/images/chorus-logo.png")}
          className="h-24 w-24"
          resizeMode="contain"
          accessibilityRole="image"
          accessibilityLabel="Chorus Clip"
        />
        <AppText
          variant="hero"
          accessibilityRole="header"
          className="text-center"
        >
          Welcome to{"\n"}Chorus Clip
        </AppText>
        <View className="rounded-full border border-border bg-card px-4 py-2">
          <AppText variant="label" tone="accent" className="tracking-[0.14em]">
            CUT TO THE MOMENT.
          </AppText>
        </View>
      </View>

      <Surface>
        <AppText variant="heading">
          {signUp ? "Create your account" : "Sign in"}
        </AppText>
        <View className="gap-2">
          {signUp && (
            <>
              <AppText variant="label">Name</AppText>
              <TextInput
                accessibilityLabel="Name"
                value={name}
                onChangeText={setName}
                editable={!busy}
                autoComplete="name"
                textContentType="name"
                maxLength={120}
                className="rounded-xl border border-border px-4 py-3 text-foreground"
              />
            </>
          )}
          <AppText variant="label">Email</AppText>
          <TextInput
            accessibilityLabel="Email"
            value={email}
            onChangeText={setEmail}
            editable={!busy}
            autoCapitalize="none"
            autoComplete="email"
            textContentType="emailAddress"
            keyboardType="email-address"
            maxLength={254}
            className="rounded-xl border border-border px-4 py-3 text-foreground"
          />
          <AppText variant="label">Password</AppText>
          <TextInput
            accessibilityLabel="Password"
            value={password}
            onChangeText={setPassword}
            editable={!busy}
            secureTextEntry
            autoCapitalize="none"
            autoComplete={signUp ? "new-password" : "current-password"}
            textContentType={signUp ? "newPassword" : "password"}
            maxLength={128}
            className="rounded-xl border border-border px-4 py-3 text-foreground"
          />
        </View>
        <ActionButton
          label={signUp ? "Create account" : "Sign in"}
          busy={busy === "email"}
          busyLabel={signUp ? "Creating account…" : "Signing in…"}
          disabled={busy !== null || !email.trim() || !password}
          onPress={submitEmail}
        />
        <ActionButton
          label="Continue with Google"
          variant="secondary"
          busy={busy === "google"}
          busyLabel="Opening Google…"
          disabled={busy !== null}
          onPress={submitGoogle}
        />
        <ActionButton
          label={
            signUp
              ? "Already have an account? Sign in"
              : "New here? Create an account"
          }
          variant="secondary"
          disabled={busy !== null}
          onPress={() => {
            setMode(signUp ? "sign-in" : "sign-up");
            setMessage("");
          }}
        />
      </Surface>

      {!!message && (
        <AppText
          tone="danger"
          className="text-center"
          accessibilityRole="alert"
        >
          {message}
        </AppText>
      )}
      <AppText variant="caption" tone="secondary" className="text-center">
        Sessions are stored securely on this device. Sign-in is required to
        upload private videos.
      </AppText>
    </AuthScreen>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const { data: session, isPending } = authClient.useSession();
  const [attempt, setAttempt] = useState(0);
  const [account, setAccount] = useState<{
    sessionId: string;
    userId: string;
    me?: Me;
    error?: string;
  } | null>(null);
  // One account request per (session, retry) pair; /me must not loop after a
  // successful response.
  const provisioned = useRef<string | null>(null);
  const sessionId = session?.session.id;
  const sessionUserId = session?.user.id;

  useEffect(() => {
    if (!sessionId || !sessionUserId) {
      provisioned.current = null;
      return;
    }
    const key = `${sessionId}#${attempt}`;
    if (provisioned.current === key) return;
    provisioned.current = key;
    const active = new AbortController();
    // Resolve the API-side account before exposing private screens.
    void (async () => {
      try {
        const me = await configuredUploadApi().me(active.signal);
        if (me.userId !== sessionUserId) throw new Error("Identity mismatch");
        if (!active.signal.aborted)
          setAccount({ sessionId, userId: sessionUserId, me });
      } catch {
        if (!active.signal.aborted)
          setAccount({
            sessionId,
            userId: sessionUserId,
            error:
              "Could not load your account. Check the API configuration or sign in again.",
          });
      }
    })();
    return () => active.abort();
  }, [sessionId, sessionUserId, attempt]);

  if (isPending)
    return (
      <AuthScreen>
        <AppText variant="heading">Chorus Clip</AppText>
        <Surface>
          <ActivityIndicator color={nativeColors.primary} />
          <AppText accessibilityLiveRegion="polite">
            Loading your session…
          </AppText>
        </Surface>
      </AuthScreen>
    );

  if (!session) return <SignInScreen />;

  const current =
    account?.sessionId === sessionId && account?.userId === sessionUserId
      ? account
      : null;
  // The signed-in navigator is the child; never wrap it in a layout View.
  if (current?.me) return <>{children}</>;
  return (
    <AuthScreen>
      <AppText variant="title">Getting your space ready.</AppText>
      {current?.error ? (
        <>
          <AppText tone="danger" accessibilityRole="alert">
            {current.error}
          </AppText>
          <ActionButton
            label="Retry account setup"
            onPress={() => {
              setAccount(null);
              setAttempt((value) => value + 1);
            }}
          />
          <ActionButton
            label="Sign out"
            variant="secondary"
            onPress={() => void authClient.signOut()}
          />
        </>
      ) : (
        <Surface>
          <ActivityIndicator color={nativeColors.primary} />
          <AppText accessibilityLiveRegion="polite">
            Connecting to your account…
          </AppText>
          <AppText variant="caption" tone="secondary">
            Your private workspace must load before uploading.
          </AppText>
        </Surface>
      )}
    </AuthScreen>
  );
}

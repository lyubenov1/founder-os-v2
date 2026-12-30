/*
 * What limits the files a Codex thread can read, and how far that was shown.
 * Imports nothing, so the verification script can load it directly.
 * Evidence and limits: docs/PROVIDER_COMPATIBILITY.md#read-isolation.
 */

/**
 * The filesystem rules of the permission profile every run requests. The
 * workspace root is the run's directory. `:minimal` alone leaves the shared
 * temporary folder readable, so it is denied.
 */
export const CODEX_READ_RULES =
  '{":minimal"="read",":slash_tmp"="deny",":tmpdir"="deny",":workspace_roots"={"."="read"}}';

/**
 * App Server `-c` arguments that define and select the profile. The name must
 * be new for every process: a profile of the same name in a configuration
 * file is merged in and can widen reads without the thread reporting it.
 */
export function codexReadProfileArgs(name: string): string[] {
  return [
    `default_permissions="${name}"`,
    `permissions.${name}.filesystem=${CODEX_READ_RULES}`,
    `permissions.${name}.network.enabled=false`,
  ].flatMap((setting) => ["-c", setting]);
}

export type CodexReadIsolation = {
  /** `verified` only when thread tool calls were shown to obey the rules. */
  readonly status: "verified" | "unverified";
  readonly runtimeVersion: string;
  /** `process.platform` and `process.arch`, as `darwin-arm64`. */
  readonly platform: string;
  readonly configuration: string;
  /** Whether live turns were also shown with Codex's own sign-in or an API key. */
  readonly withoutPlanToken: "verified" | "unverified";
  /** What was shown on that runtime and platform. */
  readonly shown: readonly string[];
  readonly notShown: readonly string[];
};

export const codexReadIsolation: CodexReadIsolation = {
  status: "verified",
  runtimeVersion: "codex-cli 0.180.0",
  platform: "darwin-arm64",
  configuration: CODEX_READ_RULES,
  withoutPlanToken: "unverified",
  shown: [
    "Sandboxed commands cannot read outside the run directory and the platform paths",
    "A new thread reports the requested profile and workspace root",
    "Scripted tool calls of a new and of a resumed thread obey the profile: shell, JavaScript tool, image viewer, patch reading and sub-agents",
    "With a plan token, the shell commands and image viewer calls of a real model obey the profile in a new thread",
    "With a plan token, a real model in a resumed thread was refused two files of another run folder, one by shell and one by image viewer, as reported by the model",
  ],
  notShown: [
    "On this version, any other read of a real model in a resumed thread (shown on 0.179.0)",
    "Tools that no live turn used, such as patch reading by a real model",
    "Whether --disable apps stops the apps server under a native ChatGPT sign-in",
  ],
};

/**
 * The version of the running App Server, from the user agent of its
 * `initialize` reply (`<client>/<version> (...)`), in `--version` form.
 */
export function codexRuntimeVersion(userAgent: string): string | null {
  const version = /^[^/]+\/(\d[^\s]*)/.exec(userAgent)?.[1];
  return version ? `codex-cli ${version}` : null;
}

/**
 * Why a live Codex chat turn must not start, or null when it may. `running`
 * is what would execute the turn; a caller that cannot know it (the web app)
 * omits it and checks the declaration alone.
 * A turn without a plan token is refused separately, by the worker.
 */
export function codexChatRefusal(
  running?: { runtimeVersion: string | null; platform: string },
  declared: CodexReadIsolation = codexReadIsolation,
): string | null {
  if (declared.status !== "verified")
    return "Live Codex chat is off: it is not verified that Codex can read only the run's directory.";
  if (
    declared.configuration !== CODEX_READ_RULES ||
    (running !== undefined &&
      (running.runtimeVersion !== declared.runtimeVersion ||
        running.platform !== declared.platform))
  )
    return "Live Codex chat is off: read isolation was verified for another Codex version, platform or configuration.";
  return null;
}

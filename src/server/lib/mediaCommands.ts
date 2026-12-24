/** What a child process gets instead of this process's environment, which holds the database password and the secret key. */
export function childEnvironment(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" };
}

/** Keeps ffmpeg and ffprobe to local files: a crafted playlist inside a media file could otherwise make them fetch addresses. */
export const localInputArgs = ["-protocol_whitelist", "file,pipe"];

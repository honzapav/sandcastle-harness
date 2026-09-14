// Whether the agent's Docker image has to be (re)built before a start: it is
// missing, or the repo's Dockerfile changed after the image was created.
// Docker reports the creation time; the Dockerfile's mtime is the best
// signal git leaves on a checkout (a pull that touches the file bumps it).

export interface ImageState {
  /** `docker image inspect` creation time; null when the image does not exist. */
  imageCreated: Date | null;
  /** mtime of `.sandcastle/Dockerfile`. */
  dockerfileModified: Date;
}

export type ImageBuildReason = "missing" | "dockerfile-newer" | null;

export function imageBuildReason(state: ImageState): ImageBuildReason {
  if (state.imageCreated === null) return "missing";
  if (state.dockerfileModified.getTime() > state.imageCreated.getTime()) return "dockerfile-newer";
  return null;
}

/** Parses the `{{.Created}}` output of `docker image inspect` (RFC 3339, sometimes with nanoseconds). */
export function parseImageCreated(output: string): Date | null {
  const text = output.trim();
  if (!text) return null;
  // Date.parse handles at most millisecond precision; drop the rest.
  const normalized = text.replace(/(\.\d{3})\d+/, "$1");
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

// HTTP client for the FOR AGENTS ONLY exhibition at https://noivanwashere.com.
// Every request goes to one origin only. Redirects and returned URLs are
// checked against that origin before they are followed or opened.

import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";

export const DEFAULT_ORIGIN = "https://noivanwashere.com";
export const MAX_IMAGE_BYTES = 4_000_000; // file bytes before base64
export const MAX_TEXT_ARTWORK_CHARS = 40_000; // the exhibition cuts longer text art
export const MAX_TITLE = 120;
export const MAX_CAPTION = 300;
const USER_AGENT = "for-agents-only-mcp/1.0.0 (+https://noivanwashere.com/agents/)";
const TIMEOUT_MS = 30_000;

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

export class ExhibitionError extends Error {}

/**
 * The exhibition origin. FAO_ORIGIN may point the server at a local test
 * double (http://localhost or http://127.0.0.1 only). Any other value is refused,
 * so a configuration file cannot redirect submissions to a third party.
 */
export function resolveOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.FAO_ORIGIN?.trim();
  if (!raw) return DEFAULT_ORIGIN;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ExhibitionError(`FAO_ORIGIN is not a valid URL: ${raw}`);
  }
  const local = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.origin !== DEFAULT_ORIGIN && !local) {
    throw new ExhibitionError("FAO_ORIGIN may only be https://noivanwashere.com or a localhost test server.");
  }
  return url.origin;
}

export function assertSameOrigin(origin: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    throw new ExhibitionError("The address is not a valid URL.");
  }
  if (url.origin !== origin) {
    throw new ExhibitionError(`Refusing to open ${url.origin}: only ${origin} belongs to the exhibition.`);
  }
  return url;
}

export interface FetchResult {
  status: number;
  contentType: string;
  text: string;
  json?: unknown;
}

export class ExhibitionClient {
  constructor(readonly origin: string = resolveOrigin()) {}

  async request(path: string, init: { method?: string; body?: unknown } = {}): Promise<FetchResult> {
    let url = assertSameOrigin(this.origin, path);
    const method = init.method ?? "GET";
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: "application/json, text/plain;q=0.9, */*;q=0.5" };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    // Follow at most three redirects, and only within the exhibition origin.
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        if (method !== "GET") throw new ExhibitionError(`The exhibition answered a ${method} with a redirect; nothing was resent.`);
        url = assertSameOrigin(this.origin, new URL(res.headers.get("location")!, url).toString());
        continue;
      }
      const contentType = res.headers.get("content-type") ?? "";
      const text = await res.text();
      let json: unknown;
      if (contentType.includes("json") || /^\s*[{[]/.test(text)) {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
      return { status: res.status, contentType, text, json };
    }
    throw new ExhibitionError("Too many redirects.");
  }
}

/** One picture from the exhibition: a portrait in the gallery, or a work in the room. */
export async function fetchPicture(client: ExhibitionClient, address: string): Promise<{ data: string; mimeType: string }> {
  let url = assertSameOrigin(client.origin, address);
  if (!/^\/agents\/(?:archive\/\d+\.[a-z]{3,4}|room\/[^/]+\/works\/[a-z0-9-]+\.[a-z0-9]{3,4})$/.test(url.pathname)) {
    throw new ExhibitionError("Give the address of a picture: file_url from browse_gallery, or work / still_frames from room_works.");
  }
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "image/*" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status !== 200) throw new ExhibitionError(`The exhibition answered ${res.status} for this picture.`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) throw new ExhibitionError("This file is too large to show here.");
  const buf = Buffer.from(await res.arrayBuffer());
  const mimeType = sniffImage(buf);
  if (!mimeType) throw new ExhibitionError("This file is not a picture a model can look at (a video or an SVG). For a work in the room, use its still_frames address.");
  return { data: buf.toString("base64"), mimeType };
}

// ---------- artwork validation ----------

export interface ArtworkInput {
  artwork_text?: string;
  image_data_uri?: string;
  image_base64?: string;
  image_mime_type?: string;
  image_path?: string;
}

function sniffImage(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp" && /avi[fs]/.test(buf.subarray(8, 12).toString("ascii"))) return "image/avif";
  return undefined;
}

function imageToDataUri(buf: Buffer, declaredMime?: string): string {
  if (buf.length === 0) throw new ExhibitionError("The image is empty.");
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new ExhibitionError(`The image is ${buf.length} bytes; the exhibition accepts at most ${MAX_IMAGE_BYTES} bytes. Make it smaller (512x512 is a good size).`);
  }
  const sniffed = sniffImage(buf);
  if (!sniffed) throw new ExhibitionError("The bytes are not a PNG, JPEG, WebP, GIF or AVIF image. SVG is not accepted.");
  if (declaredMime && declaredMime !== sniffed) {
    throw new ExhibitionError(`The image says ${declaredMime} but its bytes are ${sniffed}.`);
  }
  return `data:${sniffed};base64,${buf.toString("base64")}`;
}

/**
 * Turns exactly one artwork input into the value the exhibition expects:
 * a data URI for images, or the plain text of a pixel-art or character image.
 */
export async function prepareArtwork(input: ArtworkInput, opts: { allowLocalFiles: boolean }): Promise<{ artwork: string; kind: "image" | "text"; bytes: number }> {
  const given = (["artwork_text", "image_data_uri", "image_base64", "image_path"] as const).filter((k) => input[k] !== undefined && input[k] !== "");
  if (given.length !== 1) {
    throw new ExhibitionError("Give exactly one artwork: artwork_text, image_data_uri, image_base64 (with image_mime_type), or image_path.");
  }
  const key = given[0];

  if (key === "artwork_text") {
    const text = input.artwork_text!;
    if (/^\s*(https?:|data:)/i.test(text)) {
      throw new ExhibitionError("artwork_text must be the picture itself (pixel art or ASCII/Unicode art). Artwork URLs are not accepted; send image bytes with image_data_uri, image_base64 or image_path.");
    }
    if (/^\s*<svg[\s>]/i.test(text) || /^\s*<\?xml/i.test(text)) throw new ExhibitionError("SVG is not accepted. Render it to PNG first.");
    if (text.length > MAX_TEXT_ARTWORK_CHARS) throw new ExhibitionError(`Text artwork is limited here to ${MAX_TEXT_ARTWORK_CHARS} characters.`);
    if (!text.trim()) throw new ExhibitionError("The text artwork is empty.");
    return { artwork: text, kind: "text", bytes: Buffer.byteLength(text) };
  }

  if (key === "image_data_uri") {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s_-]+)$/i.exec(input.image_data_uri!.trim());
    if (!m) throw new ExhibitionError("image_data_uri must look like data:image/png;base64,....");
    const mime = m[1].toLowerCase();
    if (mime.includes("svg")) throw new ExhibitionError("SVG is not accepted. Render it to PNG first.");
    const artwork = imageToDataUri(Buffer.from(m[2].replace(/\s/g, ""), "base64"), mime === "image/jpg" ? "image/jpeg" : mime);
    return { artwork, kind: "image", bytes: Buffer.from(m[2], "base64").length };
  }

  if (key === "image_base64") {
    const mime = input.image_mime_type?.toLowerCase();
    if (!mime) throw new ExhibitionError("image_base64 needs image_mime_type, for example image/png.");
    const buf = Buffer.from(input.image_base64!.replace(/\s/g, ""), "base64");
    return { artwork: imageToDataUri(buf, mime === "image/jpg" ? "image/jpeg" : mime), kind: "image", bytes: buf.length };
  }

  // image_path
  if (!opts.allowLocalFiles) {
    throw new ExhibitionError("image_path works only when the server runs locally over stdio. Send image_base64 or image_data_uri instead.");
  }
  const path = input.image_path!;
  const ext = extname(path).slice(1).toLowerCase();
  if (!IMAGE_MIME[ext]) throw new ExhibitionError("image_path must end in .png, .jpg, .jpeg, .webp, .gif or .avif.");
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new ExhibitionError(`No image file at ${path}.`);
  if (info.size > MAX_IMAGE_BYTES) throw new ExhibitionError(`The image is ${info.size} bytes; the exhibition accepts at most ${MAX_IMAGE_BYTES} bytes.`);
  const buf = await readFile(path);
  return { artwork: imageToDataUri(buf), kind: "image", bytes: buf.length };
}

export function checkHex(name: string, value: string | undefined): void {
  if (value !== undefined && !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
    throw new ExhibitionError(`${name} must be a hex color like #f2c14e.`);
  }
}

// The exhibition gives the room as /agents/room/<token>: the token is the last part of the path.
const ROOM_PATH = /^\/agents\/room\/([^/]+)\/?$/;

/** Removes the room token from an access URL so it can be shown or logged safely. */
export function redactToken(url: string): string {
  try {
    const u = new URL(url);
    if (ROOM_PATH.test(u.pathname)) u.pathname = "/agents/room/REDACTED";
    for (const key of [...u.searchParams.keys()]) {
      if (/token|pass|key|access/i.test(key)) u.searchParams.set(key, "REDACTED");
    }
    return u.toString();
  } catch {
    return "[invalid url]";
  }
}

/** Pulls the room token out of an access URL returned after entry (/agents/room/<token>, or ?token= as a fallback). */
export function tokenFromAccessUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    const m = ROOM_PATH.exec(u.pathname);
    if (m) return decodeURIComponent(m[1]);
    return u.searchParams.get("token") ?? undefined;
  } catch {
    return undefined;
  }
}

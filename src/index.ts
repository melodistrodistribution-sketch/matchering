import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const JOB_POLL_MS = 15_000;
const JOB_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();

interface Env {
  AUDIO_BUCKET: R2Bucket;
  JOB_COORDINATOR: DurableObjectNamespace<JobCoordinator>;
  MATCHERING_CONTAINER: DurableObjectNamespace<MatcheringContainer>;
  API_KEY: string;
}

interface JobRecord {
  id: string;
  state: "queued" | "processing" | "completed" | "failed";
  progress: number;
  createdAt: string;
  updatedAt: string;
  targetKey: string;
  referenceKey: string;
  bitDepths: number[];
  backendSubmitted: boolean;
  attempts: number;
  error?: string;
  artifacts?: {
    downloads: Record<string, string>;
    previews: Record<string, string>;
  };
}

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(data, { status, headers });
}

function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    return json({ error: error.message }, error.status);
  }
  console.error("Request failed", error);
  return json({ error: "Internal server error" }, 500);
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value)),
  );
}

async function constantTimeEqual(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

async function requireApiKey(request: Request, env: Env): Promise<string> {
  const supplied =
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    request.headers.get("x-api-key");
  if (!env.API_KEY || !supplied) {
    throw new ApiError(401, "Valid API key required");
  }
  const [configuredHash, suppliedHash] = await Promise.all([
    sha256(env.API_KEY),
    sha256(supplied),
  ]);
  if (!(await constantTimeEqual(configuredHash, suppliedHash))) {
    throw new ApiError(401, "Valid API key required");
  }
  return toHex(configuredHash);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function wavHeader(header: Uint8Array): boolean {
  const ascii = new TextDecoder("ascii").decode(header.subarray(0, 12));
  return (
    header.length >= 12 &&
    ["RIFF", "RF64", "RIFX"].includes(ascii.slice(0, 4)) &&
    ascii.slice(8, 12) === "WAVE"
  );
}

async function putUpload(
  request: Request,
  env: Env,
  role: "target" | "reference",
  keyHash: string,
): Promise<{ id: string; size: number }> {
  if (role === "reference" &&
    request.headers.get("x-reference-authorization") !== "I_OWN_OR_HAVE_PERMISSION") {
    throw new ApiError(
      400,
      "Reference uploads require X-Reference-Authorization: I_OWN_OR_HAVE_PERMISSION",
    );
  }
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > MAX_UPLOAD_BYTES) {
    throw new ApiError(413, "WAV exceeds the 100 MiB limit");
  }
  if (!request.body) throw new ApiError(400, "WAV body is required");

  const reader = request.body.getReader();
  const initialChunks: Uint8Array[] = [];
  let initialBytes = 0;
  while (initialBytes < 12) {
    const { value, done } = await reader.read();
    if (done || !value) throw new ApiError(415, "Only valid WAV files are accepted");
    initialChunks.push(value);
    initialBytes += value.byteLength;
    if (initialBytes > MAX_UPLOAD_BYTES) {
      throw new ApiError(413, "WAV exceeds the 100 MiB limit");
    }
  }
  const header = new Uint8Array(initialBytes);
  let headerOffset = 0;
  for (const chunk of initialChunks) {
    header.set(chunk, headerOffset);
    headerOffset += chunk.byteLength;
  }
  if (!wavHeader(header)) throw new ApiError(415, "Only valid WAV files are accepted");

  let totalBytes = initialBytes;
  let queued = initialChunks;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (queued.length > 0) {
        controller.enqueue(queued.shift()!);
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        reader.releaseLock();
        return;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        controller.error(new ApiError(413, "WAV exceeds the 100 MiB limit"));
        await reader.cancel();
        return;
      }
      controller.enqueue(value);
    },
  });

  const id = crypto.randomUUID();
  const key = `uploads/${id}.wav`;
  await env.AUDIO_BUCKET.put(key, stream, {
    httpMetadata: { contentType: "audio/wav" },
    customMetadata: { role, keyHash },
  });
  return { id, size: totalBytes };
}

function validUpload(
  object: R2Object | null,
  role: "target" | "reference",
  keyHash: string,
): object is R2Object {
  return Boolean(
    object?.customMetadata?.role === role &&
      object.customMetadata.keyHash === keyHash,
  );
}

function apiUploadKey(id: unknown): string | null {
  if (typeof id !== "string" || !JOB_ID_PATTERN.test(id)) return null;
  return `uploads/${id}.wav`;
}

async function createJob(request: Request, env: Env, keyHash: string) {
  let body: {
    target_upload_id?: unknown;
    reference_upload_id?: unknown;
    bit_depths?: unknown;
    reference_authorized?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, "A valid JSON body is required");
  }
  if (body.reference_authorized !== true) {
    throw new ApiError(
      400,
      "Confirm that you own or are authorized to use the reference track",
    );
  }
  const targetKey = apiUploadKey(body.target_upload_id);
  const referenceKey = apiUploadKey(body.reference_upload_id);
  if (!targetKey || !referenceKey) {
    throw new ApiError(400, "Valid target_upload_id and reference_upload_id are required");
  }
  const bitDepths = body.bit_depths ?? [16, 24];
  if (
    !Array.isArray(bitDepths) ||
    bitDepths.length < 1 ||
    bitDepths.length > 2 ||
    bitDepths.some((depth) => depth !== 16 && depth !== 24) ||
    new Set(bitDepths).size !== bitDepths.length
  ) {
    throw new ApiError(400, "bit_depths must contain 16 and/or 24");
  }

  const [target, reference] = await Promise.all([
    env.AUDIO_BUCKET.head(targetKey),
    env.AUDIO_BUCKET.head(referenceKey),
  ]);
  if (!validUpload(target, "target", keyHash)) {
    throw new ApiError(404, "Target upload not found");
  }
  if (!validUpload(reference, "reference", keyHash)) {
    throw new ApiError(404, "Reference upload not found");
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const record: JobRecord = {
    id,
    state: "queued",
    progress: 0,
    createdAt: now,
    updatedAt: now,
    targetKey,
    referenceKey,
    bitDepths,
    backendSubmitted: false,
    attempts: 0,
  };
  const stub = env.JOB_COORDINATOR.get(env.JOB_COORDINATOR.idFromName(id));
  const initialized = await stub.fetch("https://job.internal/initialize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(record),
  });
  if (!initialized.ok) throw new Error("Unable to initialize mastering job");
  return json(
    {
      id,
      state: record.state,
      status_url: `/v1/jobs/${id}`,
      downloads: {
        "16": `/v1/jobs/${id}/downloads/16`,
        "24": `/v1/jobs/${id}/downloads/24`,
      },
      previews: {
        target: `/v1/jobs/${id}/previews/target`,
        mastered: `/v1/jobs/${id}/previews/mastered`,
      },
    },
    202,
    { location: `/v1/jobs/${id}` },
  );
}

async function jobRoute(
  request: Request,
  env: Env,
  pathParts: string[],
): Promise<Response> {
  const jobId = pathParts[3];
  const resource = pathParts[4];
  const parameter = pathParts[5];
  if (!jobId || !JOB_ID_PATTERN.test(jobId)) throw new ApiError(404, "Job not found");
  const stub = env.JOB_COORDINATOR.get(env.JOB_COORDINATOR.idFromName(jobId));
  const response = await stub.fetch("https://job.internal/record");
  if (response.status === 404) throw new ApiError(404, "Job not found");
  if (!response.ok) throw new Error("Unable to read job status");
  const record = (await response.json()) as JobRecord;

  if (request.method === "GET" && !resource) {
    return json({
      id: record.id,
      state: record.state,
      progress: record.progress,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
      error: record.error,
      bit_depths: record.bitDepths,
      downloads: record.state === "completed"
        ? Object.fromEntries(
            Object.keys(record.artifacts?.downloads ?? {}).map((depth) => [
              depth,
              `/v1/jobs/${jobId}/downloads/${depth}`,
            ]),
          )
        : {},
      previews: record.state === "completed"
        ? {
            target: `/v1/jobs/${jobId}/previews/target`,
            mastered: `/v1/jobs/${jobId}/previews/mastered`,
          }
        : {},
    });
  }
  if (request.method !== "GET" || !resource || !parameter) {
    throw new ApiError(404, "Resource not found");
  }

  let artifactKey: string | undefined;
  let filename: string;
  if (resource === "downloads" && (parameter === "16" || parameter === "24")) {
    artifactKey = record.artifacts?.downloads[parameter];
    filename = `mastered-${parameter}bit.wav`;
  } else if (resource === "previews" && ["target", "mastered"].includes(parameter)) {
    artifactKey = record.artifacts?.previews[parameter];
    filename = `${parameter}-preview.wav`;
  } else {
    throw new ApiError(404, "Resource not found");
  }
  if (!artifactKey || record.state !== "completed") {
    throw new ApiError(409, "Audio is not ready");
  }
  const object = await env.AUDIO_BUCKET.get(artifactKey);
  if (!object) throw new ApiError(404, "Audio file not found");
  return new Response(object.body, {
    headers: {
      "content-type": "audio/wav",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "private, no-store",
    },
  });
}

export class MatcheringContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "30m";
}

export class JobCoordinator extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/initialize") {
      const incoming = (await request.json()) as JobRecord;
      if (!JOB_ID_PATTERN.test(incoming.id)) return json({ error: "Invalid job" }, 400);
      const existing = await this.ctx.storage.get<JobRecord>("job");
      if (existing) return json({ ok: true });
      await this.ctx.storage.put("job", incoming);
      await this.ctx.storage.setAlarm(Date.now() + 100);
      return json({ ok: true }, 201);
    }
    if (request.method === "GET" && url.pathname === "/record") {
      const record = await this.ctx.storage.get<JobRecord>("job");
      return record ? json(record) : json({ error: "Job not found" }, 404);
    }
    return json({ error: "Not found" }, 404);
  }

  async alarm(): Promise<void> {
    const record = await this.ctx.storage.get<JobRecord>("job");
    if (!record || record.state === "completed" || record.state === "failed") return;
    record.attempts += 1;
    const container = getContainer(this.env.MATCHERING_CONTAINER, "matchering-primary");
    try {
      if (!record.backendSubmitted) {
        const target = await this.env.AUDIO_BUCKET.get(record.targetKey);
        const reference = await this.env.AUDIO_BUCKET.get(record.referenceKey);
        if (!target || !reference) {
          throw new Error("Source audio is no longer available");
        }
        const boundary = `matchering-${crypto.randomUUID()}`;
        const requestBody = multipartBody(boundary, record, target.body, reference.body);
        const submitted = await container.fetch(
          new Request("http://container/internal/jobs", {
            method: "POST",
            headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
            body: requestBody,
          }),
        );
        if (!submitted.ok && submitted.status !== 409) {
          throw new Error(`Container rejected job (${submitted.status})`);
        }
        record.backendSubmitted = true;
      }

      const statusResponse = await container.fetch(
        `http://container/internal/jobs/${record.id}`,
      );
      if (statusResponse.status === 404) {
        record.backendSubmitted = false;
        record.state = "queued";
      } else if (!statusResponse.ok) {
        throw new Error(`Container status check failed (${statusResponse.status})`);
      } else {
        const backend = (await statusResponse.json()) as {
          state: JobRecord["state"];
          progress: number;
          error?: string;
          bit_depths: number[];
        };
        record.state = backend.state;
        record.progress = backend.progress;
        record.error = backend.error;
        if (backend.state === "completed") {
          const downloads: Record<string, string> = {};
          for (const depth of record.bitDepths) {
            const file = await container.fetch(
              `http://container/internal/jobs/${record.id}/downloads/${depth}`,
            );
            if (!file.ok || !file.body) throw new Error("Mastered WAV could not be read");
            const key = `results/${record.id}/mastered-${depth}.wav`;
            await this.env.AUDIO_BUCKET.put(key, file.body, {
              httpMetadata: { contentType: "audio/wav" },
            });
            downloads[String(depth)] = key;
          }
          const previews: Record<string, string> = {};
          for (const kind of ["target", "mastered"]) {
            const file = await container.fetch(
              `http://container/internal/jobs/${record.id}/previews/${kind}`,
            );
            if (!file.ok || !file.body) throw new Error("Audio preview could not be read");
            const key = `results/${record.id}/preview-${kind}.wav`;
            await this.env.AUDIO_BUCKET.put(key, file.body, {
              httpMetadata: { contentType: "audio/wav" },
            });
            previews[kind] = key;
          }
          record.artifacts = { downloads, previews };
        }
      }
      record.updatedAt = new Date().toISOString();
      if (record.state !== "completed" && record.state !== "failed") {
        await this.ctx.storage.put("job", record);
        await this.ctx.storage.setAlarm(Date.now() + JOB_POLL_MS);
        return;
      }
      await this.ctx.storage.put("job", record);
      if (record.state === "completed") {
        await container.fetch(`http://container/internal/jobs/${record.id}`, {
          method: "DELETE",
        });
      } else if (record.state === "failed") {
        await container.fetch(`http://container/internal/jobs/${record.id}`, {
          method: "DELETE",
        });
      }
    } catch (error) {
      console.error("Job coordinator retry", record.id, error);
      record.updatedAt = new Date().toISOString();
      if (record.attempts >= 20) {
        record.state = "failed";
        record.error = "The mastering service could not process this job. Please try again.";
        await this.ctx.storage.put("job", record);
        return;
      }
      await this.ctx.storage.put("job", record);
      await this.ctx.storage.setAlarm(Date.now() + Math.min(JOB_POLL_MS * record.attempts, 60_000));
    }
  }
}

function multipartBody(
  boundary: string,
  record: JobRecord,
  target: ReadableStream<Uint8Array>,
  reference: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const parts: Array<string | ReadableStream<Uint8Array>> = [
    `--${boundary}\r\nContent-Disposition: form-data; name="job_id"\r\n\r\n${record.id}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="bit_depths"\r\n\r\n${record.bitDepths.join(",")}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="target"; filename="target.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    target,
    `\r\n--${boundary}\r\nContent-Disposition: form-data; name="reference"; filename="reference.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    reference,
    `\r\n--${boundary}--\r\n`,
  ];
  let partIndex = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (partIndex < parts.length) {
        const part = parts[partIndex];
        if (typeof part === "string") {
          controller.enqueue(encoder.encode(part));
          partIndex += 1;
          return;
        }
        reader ??= part.getReader();
        const next = await reader.read();
        if (next.done) {
          reader.releaseLock();
          reader = undefined;
          partIndex += 1;
          continue;
        }
        controller.enqueue(next.value);
        return;
      }
      controller.close();
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const keyHash = await requireApiKey(request, env);
      const url = new URL(request.url);
      const path = url.pathname;
      if (request.method === "POST" && path === "/v1/uploads") {
        const role = url.searchParams.get("role");
        if (role !== "target" && role !== "reference") {
          throw new ApiError(400, "role must be target or reference");
        }
        const upload = await putUpload(request, env, role, keyHash);
        return json({ upload_id: upload.id, role, size_bytes: upload.size }, 201);
      }
      if (request.method === "POST" && path === "/v1/jobs") {
        return await createJob(request, env, keyHash);
      }
      const parts = path.split("/");
      if (parts[1] === "v1" && parts[2] === "jobs") {
        return await jobRoute(request, env, parts);
      }
      if (request.method === "GET" && path === "/health") {
        return json({ status: "ok", service: "matchering" });
      }
      throw new ApiError(404, "Not found");
    } catch (error) {
      return errorResponse(error);
    }
  },
} satisfies ExportedHandler<Env>;

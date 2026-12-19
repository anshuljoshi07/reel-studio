// Videos live in a PRIVATE Vercel Blob store. Nobody gets the store token:
// the worker gets one signed PUT URL per job, viewers get signed GET URLs
// that expire after an hour.

import { issueSignedToken, presignUrl } from "@vercel/blob";
import { LIMITS } from "./config.js";

// The headers a raw HTTP PUT to a presigned URL must carry. Kept here, not in
// the worker, so an SDK upgrade only changes the server.
const API_VERSION = "13";

const fake = () => process.env.BLOB_FAKE === "1";

export async function uploadUrl(pathname, now = Date.now()) {
  const validUntil = now + 2 * 60 * 60_000;
  if (fake()) {
    const base = process.env.BLOB_FAKE_BASE || "https://blob.test";
    return { url: `${base}/put/${pathname}`, method: "PUT", headers: { "content-type": "video/mp4" } };
  }
  const signed = await issueSignedToken({
    pathname,
    operations: ["put"],
    validUntil,
    allowedContentTypes: ["video/mp4"],
    maximumSizeInBytes: LIMITS.videoMaxBytes,
  });
  const { presignedUrl } = await presignUrl(signed, {
    operation: "put",
    pathname,
    access: "private",
    validUntil,
    allowedContentTypes: ["video/mp4"],
    maximumSizeInBytes: LIMITS.videoMaxBytes,
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  return {
    url: presignedUrl,
    method: "PUT",
    headers: {
      "x-api-version": API_VERSION,
      "x-vercel-blob-access": "private",
      "x-content-type": "video/mp4",
      "content-type": "video/mp4",
    },
  };
}

export async function viewUrl(pathname, now = Date.now()) {
  const validUntil = now + LIMITS.videoLinkMs;
  if (fake()) return `${process.env.BLOB_FAKE_BASE || "https://blob.test"}/get/${pathname}?until=${validUntil}`;
  const signed = await issueSignedToken({ pathname, operations: ["get"], validUntil });
  const { presignedUrl } = await presignUrl(signed, {
    operation: "get",
    pathname,
    access: "private",
    validUntil,
  });
  return presignedUrl;
}

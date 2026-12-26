import { expect, spyOn, test } from "bun:test";
import { post } from "./api";

test("API errors surface pairing and deletion messages while preserving plain text", async () => {
  const request = spyOn(globalThis, "fetch");
  try {
    request.mockResolvedValueOnce(Response.json({ error: "Invalid code" }, { status: 400 }));
    await expect(post("/api/auth/pair", { code: "bad" })).rejects.toEqual(new Error("Invalid code"));
    request.mockResolvedValueOnce(Response.json({ success: false, error: "Deletion failed" }, { status: 400 }));
    await expect(post("/api/auth/delete-account")).rejects.toEqual(new Error("Deletion failed"));
    request.mockResolvedValueOnce(new Response("Offline", { status: 503 }));
    await expect(post("/api/test")).rejects.toEqual(new Error("Offline"));
  } finally {
    request.mockRestore();
  }
});

// caliper-timings for both routes: autoMarks on, with the mock provider's host as the AI host.
import { AsyncLocalStorage } from "node:async_hooks";
import { MemoryStore } from "caliper-timings/fetch";
export const store = globalThis.__caliperStore ??= new MemoryStore();
export const options = { token: process.env.CALIPER_TOKEN, store, autoMarks: true, aiHosts: ["127.0.0.1"], asyncLocalStorage: AsyncLocalStorage };
// The mock provider (provider.mjs), started by test.mjs.
export const PROVIDER_URL = process.env.PROVIDER_URL ?? "http://127.0.0.1:3022/chat";

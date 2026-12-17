"use client";
import { useRef, useState } from "react";
export default function Page() {
  const [out, setOut] = useState("");
  const ctrl = useRef(null);
  async function generate() {
    const mode = new URLSearchParams(location.search).get("mode") || "forward";
    ctrl.current = new AbortController(); setOut("");
    try {
      const res = await fetch(`/api/${mode}`, { method: "POST", signal: ctrl.current.signal });
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) { const { value, done } = await reader.read(); if (done) break;
        for (const m of value.matchAll(/"content":"([^"]*)"/g)) setOut((o) => o + m[1]); }
    } catch {}
  }
  return <main><button onClick={generate}>Generate</button> <button onClick={() => ctrl.current?.abort()}>Stop</button><div id="out">{out}</div></main>;
}

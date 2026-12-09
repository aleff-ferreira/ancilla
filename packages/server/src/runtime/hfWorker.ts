import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Self-contained OpenAI-compatible PyTorch + Transformers HTTP inference worker for non-GGUF
 * safetensors causal language models (such as `google/cellgemma-e4b`).
 *
 * Uses only Python's standard library HTTP server plus `torch` and `transformers`, requiring no
 * FastAPI, Uvicorn, or external runtime daemon.
 */
export const HF_TRANSFORMERS_WORKER_PY = `#!/usr/bin/env python3
from __future__ import annotations

import argparse
import hmac
import json
import math
import os
import queue
import signal
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import torch
from transformers import (
    AutoModelForCausalLM,
    AutoTokenizer,
    LogitsProcessor,
    LogitsProcessorList,
    StoppingCriteria,
    StoppingCriteriaList,
)
from transformers.generation.streamers import BaseStreamer


def _normalize_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                parts.append(item["text"])
        return "\\n".join(parts)
    if content is None:
        return ""
    return str(content)


def _normalize_messages(raw_messages: Any, raw_system: Any = None) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    if raw_system is not None:
        sys_txt = _normalize_content(raw_system).strip()
        if sys_txt:
            out.append({"role": "system", "content": sys_txt})
    if not isinstance(raw_messages, list):
        return out
    for m in raw_messages:
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "user").strip() or "user"
        out.append({"role": role, "content": _normalize_content(m.get("content"))})
    return out


class _CancelCriteria(StoppingCriteria):
    def __init__(self, cancel_event: threading.Event, stop_ids: set[int]) -> None:
        super().__init__()
        self.cancel_event = cancel_event
        self.stop_ids = stop_ids

    def __call__(self, input_ids: torch.LongTensor, scores: torch.FloatTensor, **kwargs: Any) -> bool:
        if self.cancel_event.is_set():
            return True
        if self.stop_ids and input_ids.shape[1] > 0:
            last_tokens = input_ids[:, -1].tolist()
            if all(int(tok) in self.stop_ids for tok in last_tokens):
                return True
        return False


class _LogprobCaptureProcessor(LogitsProcessor):
    """Captures top-k logprobs and resolves each chosen token's logprob in O(1) memory."""

    def __init__(self, top_k: int) -> None:
        super().__init__()
        self.top_k = max(0, min(20, int(top_k)))
        self._lock = threading.Lock()
        # Each step holds per-batch (top_ids, top_vals, chosen_lp_or_none)
        self.steps: list[list[list[Any]]] = []
        self._pending_full_lp: list[torch.Tensor] | None = None

    def _resolve_pending(self, chosen_ids: list[int]) -> None:
        if self._pending_full_lp is None or not self.steps:
            return
        prev_entries = self.steps[-1]
        for b, full_lp in enumerate(self._pending_full_lp):
            if b < len(chosen_ids) and b < len(prev_entries):
                tid = int(chosen_ids[b])
                if 0 <= tid < full_lp.shape[-1]:
                    val = float(full_lp[tid].item())
                    prev_entries[b][2] = val if math.isfinite(val) else -100.0
        self._pending_full_lp = None

    def finalize_last(self, chosen_ids: list[int]) -> None:
        with self._lock:
            self._resolve_pending(chosen_ids)

    def lookup_step(self, step_idx: int, batch_idx: int, tok_id: int) -> tuple[list[int], list[float], float] | None:
        with self._lock:
            if step_idx >= len(self.steps) or batch_idx >= len(self.steps[step_idx]):
                return None
            entry = self.steps[step_idx][batch_idx]
            top_ids, top_vals, chosen_lp = entry[0], entry[1], entry[2]
            if chosen_lp is None:
                if step_idx == len(self.steps) - 1 and self._pending_full_lp is not None and batch_idx < len(self._pending_full_lp):
                    full_lp = self._pending_full_lp[batch_idx]
                    val = float(full_lp[tok_id].item()) if 0 <= tok_id < full_lp.shape[-1] else -100.0
                    chosen_lp = val if math.isfinite(val) else -100.0
                    entry[2] = chosen_lp
                else:
                    chosen_lp = -100.0
                    for tid, tlp in zip(top_ids, top_vals):
                        if tid == tok_id:
                            chosen_lp = float(tlp)
                            break
            return top_ids, top_vals, float(chosen_lp)

    def __call__(self, input_ids: torch.LongTensor, scores: torch.FloatTensor) -> torch.FloatTensor:
        with torch.no_grad():
            with self._lock:
                if self._pending_full_lp is not None and input_ids.shape[1] > 0:
                    self._resolve_pending([int(x) for x in input_ids[:, -1].detach().cpu().tolist()])
                log_probs = torch.log_softmax(scores.float(), dim=-1)
                k = max(1, self.top_k)
                topk_vals, topk_idx = torch.topk(log_probs, k=min(k, log_probs.shape[-1]), dim=-1)
                batch_entries: list[list[Any]] = []
                pending: list[torch.Tensor] = []
                for b in range(log_probs.shape[0]):
                    batch_entries.append([
                        topk_idx[b].cpu().tolist(),
                        topk_vals[b].cpu().tolist(),
                        None,
                    ])
                    pending.append(log_probs[b].cpu())
                self.steps.append(batch_entries)
                self._pending_full_lp = pending
        return scores


class _TokenQueueStreamer(BaseStreamer):
    def __init__(self, out_queue: "queue.Queue[int | None]", cancel_event: threading.Event) -> None:
        self.out_queue = out_queue
        self.cancel_event = cancel_event
        self.seen_prompt = False

    def put(self, value: torch.Tensor) -> None:
        if not self.seen_prompt:
            self.seen_prompt = True
            return
        if self.cancel_event.is_set():
            return
        flat = value.detach().cpu().reshape(-1).tolist()
        for tok_id in flat:
            self.out_queue.put(int(tok_id))

    def end(self) -> None:
        self.out_queue.put(None)


class WorkerState:
    def __init__(self, model_dir: str, alias: str, max_ctx: int, api_key: str) -> None:
        self.model_dir = str(Path(model_dir).resolve())
        self.alias = alias
        self.max_ctx = max(1024, int(max_ctx))
        self.api_key = api_key
        self.lock = threading.Lock()
        self.ready = False
        self.error: str | None = None
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.dtype = torch.bfloat16 if self.device == "cuda" else torch.float32
        self.tokenizer: Any = None
        self.model: Any = None
        self.stop_token_ids: set[int] = set()
        self.stop_strings: list[str] = ["<turn|>", "<end_of_turn>"]
        self.model_max_pos = self.max_ctx

    def load(self) -> None:
        root = Path(self.model_dir)
        cfg_path = root / "config.json"
        if cfg_path.is_file():
            try:
                cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
                pos = cfg.get("max_position_embeddings")
                if isinstance(pos, int) and pos > 0:
                    self.model_max_pos = pos
            except Exception:
                pass

        self.tokenizer = AutoTokenizer.from_pretrained(self.model_dir, local_files_only=True)
        jinja_file = root / "chat_template.jinja"
        if not getattr(self.tokenizer, "chat_template", None) and jinja_file.is_file():
            self.tokenizer.chat_template = jinja_file.read_text(encoding="utf-8")

        if self.tokenizer.eos_token_id is not None:
            if isinstance(self.tokenizer.eos_token_id, list):
                self.stop_token_ids.update(int(x) for x in self.tokenizer.eos_token_id if isinstance(x, int))
            elif isinstance(self.tokenizer.eos_token_id, int):
                self.stop_token_ids.add(int(self.tokenizer.eos_token_id))
        for tok_str in ("<turn|>", "<end_of_turn>", "<eos>"):
            tid = self.tokenizer.convert_tokens_to_ids(tok_str)
            if isinstance(tid, int) and tid >= 0 and tid != getattr(self.tokenizer, "unk_token_id", -1):
                self.stop_token_ids.add(tid)

        if self.device == "cuda":
            dev_map: Any = "auto" if torch.cuda.device_count() > 1 else {"": "cuda:0"}
            self.model = AutoModelForCausalLM.from_pretrained(
                self.model_dir,
                dtype=self.dtype,
                device_map=dev_map,
                local_files_only=True,
            ).eval()
        else:
            self.model = AutoModelForCausalLM.from_pretrained(
                self.model_dir,
                dtype=self.dtype,
                local_files_only=True,
            ).eval()
        self.ready = True

    def format_prompt(self, messages: list[dict[str, str]]) -> str:
        if getattr(self.tokenizer, "chat_template", None):
            try:
                return str(
                    self.tokenizer.apply_chat_template(
                        messages,
                        tokenize=False,
                        add_generation_prompt=True,
                    )
                )
            except Exception:
                pass
        lines: list[str] = []
        for m in messages:
            lines.append(f"{m['role']}: {m['content']}")
        lines.append("assistant:")
        return "\\n".join(lines)

    def encode_prompt(self, messages: list[dict[str, str]]) -> tuple[str, list[int]]:
        prompt = self.format_prompt(messages)
        ids = self.tokenizer.encode(prompt, add_special_tokens=False)
        return prompt, list(ids)

    def token_logprob_entry(
        self,
        tok_id: int,
        top_ids: list[int],
        top_lps: list[float],
        chosen_lp: float,
        top_k: int,
    ) -> dict[str, Any]:
        tok_text = self.tokenizer.decode([tok_id], skip_special_tokens=False)
        lp_val = float(chosen_lp) if math.isfinite(float(chosen_lp)) else -100.0
        entry: dict[str, Any] = {
            "id": int(tok_id),
            "token": tok_text,
            "bytes": list(tok_text.encode("utf-8")),
            "logprob": lp_val,
        }
        if top_k > 0:
            top_list: list[dict[str, Any]] = []
            for tid, tlp in zip(top_ids[:top_k], top_lps[:top_k]):
                t_text = self.tokenizer.decode([tid], skip_special_tokens=False)
                val = float(tlp) if math.isfinite(float(tlp)) else -100.0
                top_list.append({
                    "id": int(tid),
                    "token": t_text,
                    "bytes": list(t_text.encode("utf-8")),
                    "logprob": val,
                })
            entry["top_logprobs"] = top_list
        return entry

    def trim_stop_strings(self, text: str, extra_stops: list[str]) -> tuple[str, bool]:
        all_stops = [s for s in (*self.stop_strings, *extra_stops) if s]
        earliest = -1
        for stop in all_stops:
            idx = text.find(stop)
            if idx >= 0 and (earliest < 0 or idx < earliest):
                earliest = idx
        if earliest >= 0:
            return text[:earliest], True
        return text, False


def _make_handler(state: WorkerState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stderr.write("[hf-worker] " + (fmt % args) + "\\n")
            sys.stderr.flush()

        def _check_auth(self) -> bool:
            if not state.api_key:
                return True
            hdr = self.headers.get("Authorization") or ""
            if not hdr.startswith("Bearer "):
                return False
            supplied = hdr[7:].strip()
            return hmac.compare_digest(supplied, state.api_key)

        def _send_json(self, status: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
            self.close_connection = True

        def _read_json(self) -> dict[str, Any] | None:
            try:
                length = int(self.headers.get("Content-Length") or "0")
                if length > 32 * 1024 * 1024:
                    self._send_json(413, {"error": {"message": "Request body too large."}})
                    return None
                raw = self.rfile.read(length) if length > 0 else b"{}"
                parsed = json.loads(raw.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {}
            except Exception as exc:
                self._send_json(400, {"error": {"message": f"Invalid JSON body: {exc}"}})
                return None

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                if state.ready:
                    self._send_json(200, {"status": "ok"})
                elif state.error:
                    self._send_json(500, {"status": "error", "error": state.error})
                else:
                    self._send_json(503, {"status": "loading model"})
                return
            if not self._check_auth():
                self._send_json(401, {"error": {"message": "Unauthorized"}})
                return
            if path == "/props":
                self._send_json(200, {
                    "model_path": state.model_dir,
                    "model_alias": state.alias,
                    "backend": "transformers",
                    "device": state.device,
                    "dtype": str(state.dtype),
                    "total_slots": 1,
                    "default_generation_settings": {
                        "n_ctx": state.max_ctx,
                        "params": {"temperature": 0.7, "top_p": 0.95, "top_k": 64},
                    },
                })
                return
            if path == "/slots":
                self._send_json(200, [{"id": 0, "n_ctx": state.max_ctx, "is_processing": state.lock.locked()}])
                return
            if path == "/v1/models":
                self._send_json(200, {
                    "object": "list",
                    "data": [{
                        "id": state.alias,
                        "object": "model",
                        "created": int(time.time()),
                        "owned_by": "ancilla-local",
                        "context_length": state.max_ctx,
                    }],
                })
                return
            self._send_json(404, {"error": {"message": "Not found"}})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if not self._check_auth():
                self._send_json(401, {"error": {"message": "Unauthorized"}})
                return
            if not state.ready:
                self._send_json(503, {"error": {"message": "Model is still loading."}})
                return
            body = self._read_json()
            if body is None:
                return

            if path in ("/tokenize", "/v1/chat/count_tokens", "/v1/messages/count_tokens"):
                if "messages" in body:
                    _, ids = state.encode_prompt(_normalize_messages(body.get("messages"), body.get("system")))
                else:
                    content = _normalize_content(body.get("content") or body.get("prompt") or "")
                    ids = list(state.tokenizer.encode(content, add_special_tokens=False))
                self._send_json(200, {"tokens": ids, "count": len(ids), "input_tokens": len(ids)})
                return

            if path == "/v1/chat/completions":
                self._handle_chat_completions(body)
                return

            self._send_json(404, {"error": {"message": "Not found"}})

        def _handle_chat_completions(self, body: dict[str, Any]) -> None:
            messages = _normalize_messages(body.get("messages"), body.get("system"))
            stream = bool(body.get("stream", False))
            want_logprobs = bool(body.get("logprobs", False))
            top_logprobs = int(body.get("top_logprobs") or 0) if want_logprobs else 0
            n_choices = max(1, min(8, int(body.get("n") or 1)))
            max_tokens_raw = body.get("max_tokens") or body.get("max_completion_tokens") or 1024
            max_new_tokens = max(1, min(state.max_ctx, int(max_tokens_raw)))
            temperature = body.get("temperature")
            temp_val = float(temperature) if isinstance(temperature, (int, float)) else 0.7
            top_p = body.get("top_p")
            top_p_val = float(top_p) if isinstance(top_p, (int, float)) else 0.95
            top_k = body.get("top_k")
            top_k_val = int(top_k) if isinstance(top_k, (int, float)) else 64
            raw_stop = body.get("stop")
            extra_stops = (
                [raw_stop] if isinstance(raw_stop, str)
                else [s for s in raw_stop if isinstance(s, str)] if isinstance(raw_stop, list)
                else []
            )
            all_stops = [s for s in (*state.stop_strings, *extra_stops) if s]
            stop_guard = max((len(s) - 1 for s in all_stops), default=0)
            model_name = str(body.get("model") or state.alias)

            _, prompt_ids = state.encode_prompt(messages)
            prompt_tokens = len(prompt_ids)
            if prompt_tokens >= state.max_ctx:
                self._send_json(400, {
                    "error": {
                        "message": f"Prompt ({prompt_tokens} tokens) exceeds the available context size ({state.max_ctx} tokens).",
                        "type": "invalid_request_error",
                    }
                })
                return

            effective_max_new = min(max_new_tokens, max(1, state.max_ctx - prompt_tokens))
            do_sample = temp_val > 1e-5 or n_choices > 1
            gen_kwargs: dict[str, Any] = {
                "max_new_tokens": effective_max_new,
                "do_sample": do_sample,
                "num_return_sequences": n_choices,
                "pad_token_id": state.tokenizer.pad_token_id if state.tokenizer.pad_token_id is not None else state.tokenizer.eos_token_id,
                "eos_token_id": list(state.stop_token_ids) if state.stop_token_ids else state.tokenizer.eos_token_id,
            }
            if do_sample:
                gen_kwargs["temperature"] = max(temp_val, 0.05)
                gen_kwargs["top_p"] = max(0.01, min(1.0, top_p_val))
                if top_k_val > 0:
                    gen_kwargs["top_k"] = top_k_val

            req_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
            created = int(time.time())
            cancel_event = threading.Event()
            t0 = time.monotonic()

            if stream and n_choices == 1:
                with state.lock:
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.close_connection = True

                    def send_sse(obj: dict[str, Any] | str) -> bool:
                        try:
                            line = f"data: {obj}\\n\\n" if isinstance(obj, str) else f"data: {json.dumps(obj)}\\n\\n"
                            self.wfile.write(line.encode("utf-8"))
                            self.wfile.flush()
                            return True
                        except (BrokenPipeError, ConnectionResetError, OSError):
                            cancel_event.set()
                            return False

                    if not send_sse({
                        "id": req_id,
                        "object": "chat.completion.chunk",
                        "created": created,
                        "model": model_name,
                        "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}],
                    }):
                        return

                    input_tensor = torch.tensor([prompt_ids], dtype=torch.long, device=state.model.device)
                    tok_q: "queue.Queue[int | None]" = queue.Queue()
                    streamer = _TokenQueueStreamer(tok_q, cancel_event)
                    lp_proc = _LogprobCaptureProcessor(top_logprobs) if want_logprobs else None
                    processors = LogitsProcessorList([lp_proc]) if lp_proc else LogitsProcessorList()
                    stopping = StoppingCriteriaList([_CancelCriteria(cancel_event, state.stop_token_ids)])
                    gen_error: list[Exception] = []

                    def run_gen() -> None:
                        try:
                            with torch.inference_mode():
                                state.model.generate(
                                    input_ids=input_tensor,
                                    streamer=streamer,
                                    logits_processor=processors,
                                    stopping_criteria=stopping,
                                    **gen_kwargs,
                                )
                        except Exception as exc:
                            gen_error.append(exc)
                            if torch.cuda.is_available():
                                try:
                                    torch.cuda.empty_cache()
                                except Exception:
                                    pass
                            tok_q.put(None)

                    worker_thread = threading.Thread(target=run_gen, daemon=True)
                    worker_thread.start()

                    generated_ids: list[int] = []
                    sent_chars = 0
                    stop_hit = False
                    step_idx = 0
                    client_gone = False

                    try:
                        while True:
                            tok_id = tok_q.get()
                            if tok_id is None:
                                break
                            if tok_id in state.stop_token_ids:
                                stop_hit = True
                                cancel_event.set()
                                continue

                            generated_ids.append(tok_id)
                            decoded = state.tokenizer.decode(generated_ids, skip_special_tokens=False)
                            # Withhold trailing incomplete UTF-8 replacement characters until the full sequence completes.
                            safe_end = len(decoded)
                            while safe_end > sent_chars and decoded[safe_end - 1] == "\\ufffd":
                                safe_end -= 1
                            safe_text = decoded[:safe_end]

                            trimmed, hit = state.trim_stop_strings(safe_text, extra_stops)
                            if hit:
                                delta_text = trimmed[sent_chars:]
                                sent_chars = len(trimmed)
                                stop_hit = True
                                cancel_event.set()
                            else:
                                emit_limit = max(sent_chars, len(safe_text) - stop_guard)
                                delta_text = safe_text[sent_chars:emit_limit]
                                sent_chars = emit_limit

                            lp_payload = None
                            if lp_proc:
                                lp_data = lp_proc.lookup_step(step_idx, 0, tok_id)
                                if lp_data is not None:
                                    top_ids, top_lps, chosen_lp = lp_data
                                    lp_payload = {"content": [state.token_logprob_entry(tok_id, top_ids, top_lps, chosen_lp, top_logprobs)]}
                            step_idx += 1

                            if delta_text or lp_payload:
                                ok = send_sse({
                                    "id": req_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": model_name,
                                    "choices": [{
                                        "index": 0,
                                        "delta": {"content": delta_text},
                                        "finish_reason": None,
                                        **({"logprobs": lp_payload} if lp_payload else {}),
                                    }],
                                })
                                if not ok:
                                    client_gone = True
                                    break
                            if hit:
                                break
                    finally:
                        cancel_event.set()
                        # Always join before releasing state.lock so CUDA never sees concurrent model.generate() calls.
                        worker_thread.join()

                    if client_gone:
                        return

                    if gen_error:
                        send_sse({"error": {"message": str(gen_error[0])}})
                    else:
                        if not stop_hit and generated_ids:
                            final_text, hit_final = state.trim_stop_strings(
                                state.tokenizer.decode(generated_ids, skip_special_tokens=False),
                                extra_stops,
                            )
                            if hit_final:
                                stop_hit = True
                            tail = final_text[sent_chars:]
                            if tail:
                                send_sse({
                                    "id": req_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": model_name,
                                    "choices": [{"index": 0, "delta": {"content": tail}, "finish_reason": None}],
                                })
                        emitted_tokens = len(generated_ids)
                        finish_reason = "stop" if stop_hit or emitted_tokens < effective_max_new else "length"
                        elapsed_ms = (time.monotonic() - t0) * 1000.0
                        send_sse({
                            "id": req_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": model_name,
                            "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                            "usage": {
                                "prompt_tokens": prompt_tokens,
                                "completion_tokens": emitted_tokens,
                                "total_tokens": prompt_tokens + emitted_tokens,
                            },
                            "timings": {
                                "prompt_n": prompt_tokens,
                                "predicted_n": emitted_tokens,
                                "predicted_ms": round(elapsed_ms, 2),
                            },
                        })
                        send_sse("[DONE]")
                return

            try:
                with state.lock:
                    input_tensor = torch.tensor([prompt_ids], dtype=torch.long, device=state.model.device)
                    lp_proc = _LogprobCaptureProcessor(top_logprobs) if want_logprobs else None
                    processors = LogitsProcessorList([lp_proc]) if lp_proc else LogitsProcessorList()
                    stopping = StoppingCriteriaList([_CancelCriteria(cancel_event, state.stop_token_ids)])
                    with torch.inference_mode():
                        sequences = state.model.generate(
                            input_ids=input_tensor,
                            logits_processor=processors,
                            stopping_criteria=stopping,
                            **gen_kwargs,
                        )
                    if lp_proc and sequences.shape[1] > prompt_tokens:
                        lp_proc.finalize_last([int(x) for x in sequences[:, -1].detach().cpu().tolist()])
            except Exception as exc:
                if torch.cuda.is_available():
                    try:
                        torch.cuda.empty_cache()
                    except Exception:
                        pass
                self._send_json(500, {"error": {"message": f"Transformers generation failed: {exc}", "type": "server_error"}})
                return

            choices: list[dict[str, Any]] = []
            total_completion = 0
            for idx in range(sequences.shape[0]):
                gen_ids = sequences[idx][prompt_tokens:].detach().cpu().tolist()
                clean_ids: list[int] = []
                hit_eos = False
                for tid in gen_ids:
                    if int(tid) in state.stop_token_ids:
                        hit_eos = True
                        break
                    clean_ids.append(int(tid))
                raw_text = state.tokenizer.decode(clean_ids, skip_special_tokens=False)
                text, hit_stop = state.trim_stop_strings(raw_text, extra_stops)
                total_completion += len(clean_ids)
                finish_reason = "stop" if (hit_eos or hit_stop or len(clean_ids) < effective_max_new) else "length"

                lp_block = None
                if lp_proc:
                    lp_items: list[dict[str, Any]] = []
                    for s_idx, tid in enumerate(clean_ids):
                        lp_data = lp_proc.lookup_step(s_idx, idx, tid)
                        if lp_data is not None:
                            top_ids, top_lps, chosen_lp = lp_data
                            lp_items.append(state.token_logprob_entry(tid, top_ids, top_lps, chosen_lp, top_logprobs))
                    lp_block = {"content": lp_items}

                choices.append({
                    "index": idx,
                    "message": {"role": "assistant", "content": text},
                    "finish_reason": finish_reason,
                    **({"logprobs": lp_block} if lp_block is not None else {}),
                })

            if stream:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                for c in choices:
                    chunk = {
                        "id": req_id,
                        "object": "chat.completion.chunk",
                        "created": created,
                        "model": model_name,
                        "choices": [{
                            "index": c["index"],
                            "delta": {"role": "assistant", "content": c["message"]["content"]},
                            "finish_reason": c["finish_reason"],
                            **({"logprobs": c["logprobs"]} if "logprobs" in c else {}),
                        }],
                    }
                    self.wfile.write(f"data: {json.dumps(chunk)}\\n\\n".encode("utf-8"))
                self.wfile.write(
                    f"data: {json.dumps({'id': req_id, 'object': 'chat.completion.chunk', 'created': created, 'model': model_name, 'choices': [], 'usage': {'prompt_tokens': prompt_tokens, 'completion_tokens': total_completion, 'total_tokens': prompt_tokens + total_completion}})}\\n\\n".encode("utf-8")
                )
                self.wfile.write(b"data: [DONE]\\n\\n")
                self.wfile.flush()
                return

            self._send_json(200, {
                "id": req_id,
                "object": "chat.completion",
                "created": created,
                "model": model_name,
                "choices": choices,
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": total_completion,
                    "total_tokens": prompt_tokens + total_completion,
                },
            })

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--alias", required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--max-ctx", type=int, default=16384)
    args = parser.parse_args()

    api_key = os.environ.get("ANCILLA_WORKER_API_KEY", "").strip()
    state = WorkerState(args.model_dir, args.alias, args.max_ctx, api_key)
    server = ThreadingHTTPServer((args.host, args.port), _make_handler(state))
    server.daemon_threads = True

    def _shutdown(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    def _bg_load() -> None:
        try:
            state.load()
            sys.stderr.write(f"[hf-worker] ready alias={args.alias} device={state.device} max_ctx={args.max_ctx}\\n")
            sys.stderr.flush()
        except Exception as exc:
            state.error = str(exc)
            sys.stderr.write(f"[hf-worker] load failed: {exc}\\n")
            sys.stderr.flush()

    threading.Thread(target=_bg_load, daemon=True).start()
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
        if torch.cuda.is_available():
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass


if __name__ == "__main__":
    main()
`;

export function ensureHfWorkerScript(runtimeDir: string): string {
  mkdirSync(runtimeDir, { recursive: true });
  const target = join(runtimeDir, "hf-transformers-worker.py");
  const expectedHash = createHash("sha256").update(HF_TRANSFORMERS_WORKER_PY, "utf8").digest("hex");
  if (existsSync(target)) {
    try {
      const current = readFileSync(target, "utf8");
      const curHash = createHash("sha256").update(current, "utf8").digest("hex");
      if (curHash === expectedHash) return target;
    } catch {
      /* overwrite stale or unreadable copy */
    }
  }
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, HF_TRANSFORMERS_WORKER_PY, { encoding: "utf8", mode: 0o700 });
  renameSync(tmp, target);
  return target;
}

"""Universal OpenAI-Compatible Client for Groq, Ollama, vLLM, OpenAI, and Gemini.

Provides a unified tool calling interface:
- Groq: https://api.groq.com/openai/v1
- Ollama: http://localhost:11434/v1
- vLLM: http://localhost:8000/v1
- Gemini (OpenAI endpoint): https://generativelanguage.googleapis.com/v1beta/openai
- OpenAI: https://api.openai.com/v1
"""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import mimetypes
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from scamlens.ai.base import BaseLLMClient
from scamlens.ai.tools import SCAMLENS_TOOLS, ToolDispatcher
from scamlens.core.config import get_settings
from scamlens.core.exceptions import ModelInferenceError

DEFAULT_PRESET_ENDPOINTS = {
    "groq": "https://api.groq.com/openai/v1",
    "openai": "https://api.openai.com/v1",
    "ollama": "http://localhost:11434/v1",
    "vllm": "http://localhost:8000/v1",
    "gemini": "https://generativelanguage.googleapis.com/v1beta/openai",
    "custom": "",
}


_XML_TOOL_CALL_RE = re.compile(
    r"<tool_call>\s*(\{.*?\})\s*(?:</tool_call>|$)",
    re.DOTALL | re.IGNORECASE,
)
_THINK_BLOCK_RE = re.compile(
    r"<think>.*?</think>",
    re.DOTALL | re.IGNORECASE,
)


def _extract_xml_tool_calls(
    content: str, turn: int
) -> Tuple[List[Dict[str, Any]], str]:
    """Extract Qwen/vLLM-style <tool_call>{...}</tool_call> blocks into OpenAI tool_calls."""
    if not content or "<tool_call>" not in content.lower():
        return [], content

    parsed_calls: List[Dict[str, Any]] = []
    for idx, match in enumerate(_XML_TOOL_CALL_RE.finditer(content)):
        raw_json = match.group(1).strip()
        try:
            obj = json.loads(raw_json)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict) or not obj.get("name"):
            continue
        args = obj.get("arguments", {})
        parsed_calls.append(
            {
                "id": f"xml_call_{turn}_{idx}",
                "type": "function",
                "function": {
                    "name": str(obj["name"]),
                    "arguments": json.dumps(args) if isinstance(args, dict) else str(args),
                },
            }
        )

    cleaned = _XML_TOOL_CALL_RE.sub("", content).strip()
    return parsed_calls, cleaned


def _clean_synthesis_text(content: str) -> str:
    """Strip <think> reasoning and stray <tool_call> XML blocks from final synthesis."""
    if not content:
        return ""
    cleaned = _THINK_BLOCK_RE.sub("", content)
    cleaned = _XML_TOOL_CALL_RE.sub("", cleaned)
    # Remove any unclosed trailing <tool_call> fragment
    cleaned = re.sub(r"<tool_call>.*$", "", cleaned, flags=re.DOTALL | re.IGNORECASE)
    return cleaned.strip()


class OpenAICompatibleClient(BaseLLMClient):
    """Universal client supporting the standard OpenAI Chat Completions & Tool Calling API."""

    def __init__(
        self,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        vision_model: Optional[str] = None,
        provider: str = "groq",
        ca_cert: Optional[str] = None,
    ):
        settings = get_settings()
        self.provider = provider.lower()

        # Base URL resolution
        if base_url:
            self.base_url = base_url.rstrip("/")
        elif self.provider == "custom":
            self.base_url = (settings.custom_ai_base_url or os.getenv("CUSTOM_AI_BASE_URL", "")).rstrip("/")
        elif self.provider == "vllm" and settings.vllm_base_url:
            self.base_url = settings.vllm_base_url.rstrip("/")
        else:
            default_url = DEFAULT_PRESET_ENDPOINTS.get(self.provider, DEFAULT_PRESET_ENDPOINTS["groq"])
            self.base_url = default_url.rstrip("/")

        # API key resolution
        if api_key is not None:
            self.api_key = api_key
        elif self.provider == "custom":
            self.api_key = settings.custom_ai_api_key or os.getenv("CUSTOM_AI_API_KEY", "")
        elif self.provider == "vllm" and settings.vllm_api_key:
            self.api_key = settings.vllm_api_key
        elif self.provider == "groq":
            self.api_key = settings.groq_api_key or os.getenv("GROQ_API_KEY", "")
        elif self.provider == "gemini":
            self.api_key = settings.gemini_api_key or os.getenv("GEMINI_API_KEY", "")
        elif self.provider == "openai":
            self.api_key = settings.openai_api_key or os.getenv("OPENAI_API_KEY", "")
        elif self.provider in ("ollama", "vllm"):
            self.api_key = os.getenv("OPENAI_API_KEY", "local-token")
        else:
            self.api_key = os.getenv("AI_API_KEY", "")

        # Model resolution
        if model:
            self.model = model
        elif self.provider == "custom":
            self.model = settings.custom_ai_model or os.getenv("CUSTOM_AI_MODEL") or "Qwen/Qwen3-8B"
        elif self.provider == "vllm" and settings.vllm_model:
            self.model = settings.vllm_model
        elif self.provider == "groq":
            self.model = settings.groq_model or "llama-3.3-70b-versatile"
        elif self.provider == "gemini":
            self.model = settings.gemini_model or "gemini-1.5-flash"
        elif self.provider == "openai":
            self.model = settings.openai_model or "gpt-4o-mini"
        elif self.provider == "ollama":
            self.model = "llama3.1:latest"
        elif self.provider == "vllm":
            self.model = "default"
        else:
            self.model = "llama-3.3-70b-versatile"

        # Vision model resolution
        if vision_model:
            self.vision_model = vision_model
        elif self.provider == "custom":
            self.vision_model = settings.custom_ai_vision_model or os.getenv("CUSTOM_AI_VISION_MODEL") or self.model
        elif self.provider == "groq":
            self.vision_model = settings.groq_vision_model or "llama-3.2-11b-vision-preview"
        elif self.provider == "gemini":
            self.vision_model = "gemini-1.5-flash"
        elif self.provider == "openai":
            self.vision_model = "gpt-4o-mini"
        else:
            self.vision_model = "llama-3.2-11b-vision-preview"

        # CA Cert resolution (for custom SSL certificates)
        if ca_cert:
            self.ca_cert = ca_cert
        elif self.provider == "custom":
            self.ca_cert = settings.custom_ai_ca_cert or os.getenv("CUSTOM_AI_CA_CERT")
        elif self.provider == "vllm":
            self.ca_cert = settings.vllm_ca_cert or settings.custom_ai_ca_cert or os.getenv("VLLM_CA_CERT") or os.getenv("CUSTOM_AI_CA_CERT")
        else:
            self.ca_cert = os.getenv("SSL_CERT_FILE")

    def _build_ssl_context(self, endpoint: str) -> Optional[Any]:
        """Build SSL context for custom/vLLM self-signed certs, or None for default trust store."""
        settings = get_settings()
        is_self_hosted = self.provider in ("custom", "vllm")
        ca_cert_path = (
            self.ca_cert
            or (getattr(settings, "custom_ai_ca_cert", None) if is_self_hosted else None)
            or (os.getenv("CUSTOM_AI_CA_CERT") if is_self_hosted else None)
            or os.getenv("SSL_CERT_FILE")
        )
        if ca_cert_path:
            p = Path(ca_cert_path)
            if not p.is_absolute():
                _PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent.parent
                p = (_PROJECT_ROOT / p).resolve()
            if p.is_file():
                import ssl

                return ssl.create_default_context(cafile=str(p))
        elif is_self_hosted and endpoint.startswith("https://") and (
            getattr(settings, "custom_ai_insecure_skip_verify", False)
            or os.getenv("CUSTOM_AI_INSECURE_SKIP_VERIFY", "").lower() in ("1", "true", "yes")
        ):
            import ssl

            return ssl._create_unverified_context()
        return None

    def check_reachability(self, timeout: float = 2.5) -> Dict[str, Any]:
        """Verify endpoint reachability and auth via GET /models (0 tokens, no LLM inference)."""
        checked_at = time.strftime("%H:%M:%S")
        try:
            from scamlens.core.time_utils import now_ist_hms

            checked_at = now_ist_hms()
        except Exception:
            pass

        if not self.base_url:
            return {
                "reachable": False,
                "status": "unconfigured",
                "label": "Not Configured",
                "detail": f"No base URL configured for provider '{self.provider}'.",
                "checked_at": checked_at,
                "zero_token_check": True,
            }

        if not self.api_key and self.provider not in ("ollama", "vllm", "custom"):
            return {
                "reachable": False,
                "status": "no_key",
                "label": "No API Key (Mock)",
                "detail": f"Configure {self.provider.upper()}_API_KEY for live inference.",
                "checked_at": checked_at,
                "zero_token_check": True,
            }

        endpoint = f"{self.base_url}/models"
        headers = {"User-Agent": "ScamLens-AI/0.1.0"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        req = urllib.request.Request(endpoint, headers=headers, method="GET")
        urlopen_kwargs: Dict[str, Any] = {"timeout": timeout}
        ssl_ctx = self._build_ssl_context(endpoint)
        if ssl_ctx is not None:
            urlopen_kwargs["context"] = ssl_ctx

        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, **urlopen_kwargs) as resp:
                latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
                body = resp.read().decode("utf-8", errors="replace")
                model_found: Optional[bool] = None
                try:
                    parsed = json.loads(body)
                    items = parsed.get("data") if isinstance(parsed, dict) else None
                    if isinstance(items, list):
                        ids = {str(m.get("id", "")) for m in items if isinstance(m, dict)}
                        model_found = self.model in ids
                except Exception:
                    pass
                detail = f"GET {endpoint} -> HTTP {resp.status} ({latency_ms} ms, 0 tokens)"
                if model_found is False:
                    detail += f" — note: '{self.model}' not in /models list"
                return {
                    "reachable": True,
                    "status": "online",
                    "label": "Online",
                    "status_code": resp.status,
                    "latency_ms": latency_ms,
                    "model_found": model_found,
                    "detail": detail,
                    "checked_at": checked_at,
                    "zero_token_check": True,
                }
        except urllib.error.HTTPError as exc:
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            if exc.code in (401, 403):
                return {
                    "reachable": False,
                    "status": "auth_error",
                    "label": f"Auth Error ({exc.code})",
                    "status_code": exc.code,
                    "latency_ms": latency_ms,
                    "detail": f"GET {endpoint} -> HTTP {exc.code} Unauthorized/Forbidden",
                    "checked_at": checked_at,
                    "zero_token_check": True,
                }
            if exc.code in (404, 405):
                # Some minimal OpenAI proxies omit /models while /chat/completions works
                return {
                    "reachable": True,
                    "status": "online",
                    "label": "Reachable",
                    "status_code": exc.code,
                    "latency_ms": latency_ms,
                    "detail": f"Endpoint responded (HTTP {exc.code} on /models; {latency_ms} ms, 0 tokens)",
                    "checked_at": checked_at,
                    "zero_token_check": True,
                }
            return {
                "reachable": False,
                "status": "error",
                "label": f"HTTP {exc.code}",
                "status_code": exc.code,
                "latency_ms": latency_ms,
                "detail": f"GET {endpoint} -> HTTP {exc.code}",
                "checked_at": checked_at,
                "zero_token_check": True,
            }
        except Exception as exc:
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            return {
                "reachable": False,
                "status": "unreachable",
                "label": "Unreachable",
                "latency_ms": latency_ms,
                "detail": f"GET {endpoint} failed: {exc}",
                "checked_at": checked_at,
                "zero_token_check": True,
            }

    def _call_chat_completions(
        self,
        payload: Dict[str, Any],
        on_retry: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Perform POST request to /chat/completions endpoint."""
        endpoint = f"{self.base_url}/chat/completions"

        # Safe offline mock fallback when testing or developing without key
        if not self.api_key and self.provider not in ("ollama", "vllm", "custom"):
            return {
                "choices": [{
                    "message": {
                        "content": (
                            f"[Simulated {self.provider.upper()} Output] Model: {self.model}. "
                            f"Configure {self.provider.upper()}_API_KEY for live inference."
                        ),
                        "tool_calls": None,
                    }
                }]
            }

        headers = {
            "Content-Type": "application/json",
            "User-Agent": "ScamLens-AI/0.1.0",
        }
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        req_data = json.dumps(payload).encode("utf-8")

        # SSL context for custom CA certificate or self-signed/private endpoints
        urlopen_kwargs: Dict[str, Any] = {"timeout": 60}
        ssl_ctx = self._build_ssl_context(endpoint)
        if ssl_ctx is not None:
            urlopen_kwargs["context"] = ssl_ctx

        max_retries = 3
        for attempt in range(max_retries + 1):
            req = urllib.request.Request(endpoint, data=req_data, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, **urlopen_kwargs) as resp:
                    resp_bytes = resp.read()
                    return json.loads(resp_bytes.decode("utf-8"))
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                if exc.code in (429, 500, 502, 503, 504) and attempt < max_retries:
                    delay_s = (
                        self._extract_retry_after(exc, err_body, attempt)
                        if exc.code == 429
                        else min(10.0, 1.5 * (2 ** attempt))
                    )
                    if callable(on_retry):
                        try:
                            on_retry({
                                "attempt": attempt + 1,
                                "max_retries": max_retries,
                                "delay_s": round(delay_s, 2),
                                "status_code": exc.code,
                                "reason": f"HTTP {exc.code} rate limit" if exc.code == 429 else f"HTTP {exc.code}",
                            })
                        except Exception:
                            pass
                    time.sleep(delay_s)
                    continue
                raise ModelInferenceError(
                    f"{self.provider.upper()} API HTTP error {exc.code} at {endpoint}: {err_body}"
                ) from exc
            except TimeoutError as exc:
                if attempt < max_retries:
                    delay_s = min(8.0, 1.5 * (2 ** attempt))
                    if callable(on_retry):
                        try:
                            on_retry({
                                "attempt": attempt + 1,
                                "max_retries": max_retries,
                                "delay_s": round(delay_s, 2),
                                "reason": "Request timed out",
                            })
                        except Exception:
                            pass
                    time.sleep(delay_s)
                    continue
                raise ModelInferenceError(
                    f"Failed to communicate with {self.provider.upper()} API at {endpoint}: {exc}"
                ) from exc
            except Exception as exc:
                is_timeout_url_err = (
                    isinstance(exc, urllib.error.URLError)
                    and isinstance(getattr(exc, "reason", None), TimeoutError)
                )
                if is_timeout_url_err and attempt < max_retries:
                    delay_s = min(8.0, 1.5 * (2 ** attempt))
                    if callable(on_retry):
                        try:
                            on_retry({
                                "attempt": attempt + 1,
                                "max_retries": max_retries,
                                "delay_s": round(delay_s, 2),
                                "reason": "Connection timed out",
                            })
                        except Exception:
                            pass
                    time.sleep(delay_s)
                    continue
                raise ModelInferenceError(
                    f"Failed to communicate with {self.provider.upper()} API at {endpoint}: {exc}"
                ) from exc

    @staticmethod
    def _extract_retry_after(exc: urllib.error.HTTPError, err_body: str, attempt: int) -> float:
        """Determine bounded retry wait (seconds) from Retry-After header or Groq error body."""
        header_val = exc.headers.get("Retry-After") if exc.headers else None
        if header_val:
            try:
                return min(35.0, max(0.5, float(header_val) + 0.5))
            except ValueError:
                pass
        match = re.search(r"try again in\s+(\d+(?:\.\d+)?)\s*(ms|s)", err_body, re.IGNORECASE)
        if match:
            val = float(match.group(1))
            secs = val / 1000.0 if match.group(2).lower() == "ms" else val
            return min(35.0, max(0.5, secs + 0.5))
        return min(30.0, 3.0 * (attempt + 1))

    def chat_completion(
        self,
        messages: List[Dict[str, Any]],
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: str = "auto",
        temperature: float = 0.2,
        model: Optional[str] = None,
        max_tokens: Optional[int] = None,
        on_retry: Optional[Any] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """Standard OpenAI chat completion call with tool definitions."""
        payload: Dict[str, Any] = {
            "model": model or self.model,
            "messages": messages,
            "temperature": temperature,
            **kwargs,
        }
        if max_tokens is not None:
            payload["max_tokens"] = max_tokens
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = tool_choice

        return self._call_chat_completions(payload, on_retry=on_retry)

    def generate_text(
        self,
        prompt: str,
        system_prompt: Optional[str] = None,
        temperature: float = 0.2,
    ) -> str:
        """Simple text generation using the OpenAI format."""
        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        messages.append({"role": "user", "content": prompt})

        response = self.chat_completion(messages=messages, temperature=temperature)
        choices = response.get("choices", [])
        if not choices:
            raise ModelInferenceError("Empty response choices received.")
        return choices[0].get("message", {}).get("content", "")

    def generate_json(
        self,
        prompt: str,
        system_prompt: Optional[str] = None,
        temperature: float = 0.1,
    ) -> Dict[str, Any]:
        """Structured JSON generation using response_format={'type': 'json_object'}."""
        sys_p = system_prompt or "You are an AI scam investigator. Output must be valid JSON."
        if "json" not in sys_p.lower():
            sys_p += " Output must be valid JSON."

        messages = [
            {"role": "system", "content": sys_p},
            {"role": "user", "content": prompt},
        ]
        payload = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            "response_format": {"type": "json_object"},
        }

        if not self.api_key and self.provider not in ("ollama", "vllm", "custom"):
            return {
                "assessment": "SIMULATED_MOCK",
                "provider": self.provider,
                "model": self.model,
            }

        response = self._call_chat_completions(payload)
        content = response["choices"][0]["message"]["content"]
        try:
            return json.loads(content)
        except json.JSONDecodeError as exc:
            raise ModelInferenceError(f"Failed to parse JSON response: {content}") from exc

    def analyze_image(
        self,
        image_path: str,
        prompt: str,
        system_prompt: Optional[str] = None,
    ) -> str:
        """Multimodal image/screenshot analysis via OpenAI standard image_url format."""
        path = Path(image_path)
        if not path.is_file():
            raise FileNotFoundError(f"Image not found at path: {image_path}")

        mime_type, _ = mimetypes.guess_type(str(path))
        if not mime_type:
            mime_type = "image/png"

        with open(path, "rb") as f:
            encoded_bytes = base64.b64encode(f.read()).decode("utf-8")

        data_url = f"data:{mime_type};base64,{encoded_bytes}"

        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})

        user_content = [
            {"type": "text", "text": prompt},
            {"type": "image_url", "image_url": {"url": data_url}},
        ]
        messages.append({"role": "user", "content": user_content})

        response = self.chat_completion(
            messages=messages,
            model=self.vision_model,
            temperature=0.2,
        )
        return response["choices"][0]["message"]["content"]

    def _run_single_tool_call(
        self,
        tc: Dict[str, Any],
        turn: int,
        tool_dispatcher: ToolDispatcher,
    ) -> Tuple[Dict[str, Any], Dict[str, Any], List[Any]]:
        """Execute one OpenAI tool_call dict and return history record, ToolMessage, and evidence."""
        tc_id = tc.get("id", f"call_{turn}")
        fn = tc.get("function", {})
        fn_name = fn.get("name", "")
        args_str = fn.get("arguments", "{}")
        try:
            args = json.loads(args_str) if isinstance(args_str, str) else args_str
        except Exception:
            args = {}
        if not isinstance(args, dict):
            args = {}

        t0 = time.perf_counter()
        if hasattr(tool_dispatcher, "execute_tool_with_evidence"):
            tool_result, evidence = tool_dispatcher.execute_tool_with_evidence(fn_name, args)
        else:
            tool_result = tool_dispatcher.execute_tool(fn_name, args)
            evidence = []
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        history_entry = {
            "id": tc_id,
            "tool": fn_name,
            "arguments": args,
            "result": tool_result,
            "execution_time_ms": elapsed_ms,
        }
        tool_message = {
            "role": "tool",
            "tool_call_id": tc_id,
            "content": json.dumps(tool_result),
        }
        return history_entry, tool_message, evidence

    def run_agent_loop(
        self,
        initial_prompt: str,
        system_prompt: str,
        tools: Optional[List[Dict[str, Any]]] = None,
        dispatcher: Optional[ToolDispatcher] = None,
        max_turns: int = 5,
        parallel_tools: bool = True,
        on_event: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Execute an agentic tool calling loop in OpenAI format.

        Compatible with Groq, OpenAI, Ollama, vLLM, and Gemini.
        1. Model receives messages and available tools.
        2. If model generates tool_calls, dispatcher executes them (concurrently when parallel_tools=True).
        3. Tool results are appended with role: 'tool' and sent back to model.
        4. Loop repeats until model generates final text answer or max_turns is reached
           (on the final allowed turn after tools ran, tools are omitted to force synthesis).
        """
        tools_to_use = tools or SCAMLENS_TOOLS
        tool_dispatcher = dispatcher or ToolDispatcher()

        def _emit(stage: str, message: str, **extra: Any) -> None:
            if callable(on_event):
                try:
                    on_event({"stage": stage, "message": message, **extra})
                except Exception:
                    pass

        messages: List[Dict[str, Any]] = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": initial_prompt},
        ]
        executed_tool_calls: List[Dict[str, Any]] = []
        collected_evidence: List[Any] = []

        for turn in range(max_turns):
            # Force final text synthesis on the last turn if tools already executed
            is_forced_synthesis = (turn == max_turns - 1) and bool(executed_tool_calls)
            call_index = turn + 1
            active_tools = None if is_forced_synthesis else tools_to_use
            _emit(
                "orchestrator_turn",
                (
                    f"[LLM CALL #{call_index}] {self.provider}/{self.model} — Turn {call_index}/{max_turns}: synthesizing correlated findings..."
                    if is_forced_synthesis
                    else f"[LLM CALL #{call_index}] {self.provider}/{self.model} — Turn {call_index}/{max_turns}: selecting forensic tools..."
                ),
                detail=f"msgs={len(messages)}, tools={len(active_tools) if active_tools else 0}",
                data={
                    "turn": call_index,
                    "max_turns": max_turns,
                    "call_index": call_index,
                    "forced_synthesis": is_forced_synthesis,
                    "provider": self.provider,
                    "model": self.model,
                    "messages_count": len(messages),
                    "tools_count": len(active_tools) if active_tools else 0,
                    "llm_call": True,
                },
            )
            t_llm0 = time.perf_counter()
            response = self.chat_completion(
                messages=messages,
                tools=active_tools,
                tool_choice="auto",
            )
            llm_latency_ms = round((time.perf_counter() - t_llm0) * 1000.0, 2)
            choice = response["choices"][0]
            message = choice["message"]
            tool_calls = message.get("tool_calls")
            usage = response.get("usage") or {}
            resp_model = response.get("model") or self.model
            finish_reason = choice.get("finish_reason")
            content_str = message.get("content") or ""

            # Support models/endpoints (e.g. Qwen3 without --enable-auto-tool-choice)
            # that emit <tool_call>{...}</tool_call> XML inside content instead of tool_calls
            if not tool_calls and active_tools is not None and content_str:
                xml_calls, cleaned_content = _extract_xml_tool_calls(content_str, turn)
                if xml_calls:
                    tool_calls = xml_calls
                    content_str = cleaned_content
                    message = {
                        "role": "assistant",
                        "content": cleaned_content or None,
                        "tool_calls": xml_calls,
                    }

            requested_names = [tc.get("function", {}).get("name", "") for tc in (tool_calls or [])]

            _emit(
                "llm_call_done",
                f"[LLM CALL #{call_index}] {self.provider}/{resp_model} responded",
                detail=(
                    f"Decision: requested {len(requested_names)} tool(s) -> {', '.join(requested_names)}"
                    if requested_names
                    else f"Output: {'simulated mock' if '[Simulated ' in content_str else 'final synthesis'} ({len(content_str)} chars)"
                ),
                data={
                    "call_index": call_index,
                    "turn": call_index,
                    "max_turns": max_turns,
                    "provider": self.provider,
                    "model": resp_model,
                    "latency_ms": llm_latency_ms,
                    "usage": usage,
                    "finish_reason": finish_reason,
                    "tool_calls_count": len(requested_names),
                    "tool_names": requested_names,
                    "response_chars": len(content_str),
                    "simulated": "[Simulated " in content_str,
                    "llm_call": True,
                },
            )

            # Append assistant message to context
            messages.append(message)

            if not tool_calls:
                cleaned_final = _clean_synthesis_text(content_str)
                if not cleaned_final and executed_tool_calls:
                    tool_list = ", ".join(entry["tool"] for entry in executed_tool_calls)
                    cleaned_final = (
                        f"Executed {len(executed_tool_calls)} forensic tool(s) ({tool_list}) "
                        f"and collected {len(collected_evidence)} evidence indicator(s)."
                    )
                return {
                    "final_response": cleaned_final,
                    "tool_history": executed_tool_calls,
                    "evidence_items": collected_evidence,
                    "turns": turn + 1,
                }

            _emit(
                "orchestrator_tools_dispatched",
                f"Dispatching {len(tool_calls)} tool(s): {', '.join(requested_names)}",
                data={"tools": requested_names, "parallel": parallel_tools},
            )

            # Execute requested tools (in parallel when multiple calls emitted), emitting completions live
            if parallel_tools and len(tool_calls) > 1:
                workers = min(8, len(tool_calls))
                ordered_results: List[Optional[Tuple[Dict[str, Any], Dict[str, Any], List[Any]]]] = [
                    None
                ] * len(tool_calls)
                with ThreadPoolExecutor(max_workers=workers) as executor:
                    future_to_idx = {
                        executor.submit(self._run_single_tool_call, tc, turn, tool_dispatcher): idx
                        for idx, tc in enumerate(tool_calls)
                    }
                    for fut in as_completed(future_to_idx):
                        idx = future_to_idx[fut]
                        history_entry, tool_message, evidence = fut.result()
                        ordered_results[idx] = (history_entry, tool_message, evidence)
                        _emit(
                            "orchestrator_tool_done",
                            f"Tool '{history_entry['tool']}' completed ({history_entry['execution_time_ms']} ms, {len(evidence)} indicator(s))",
                            data={
                                "tool": history_entry["tool"],
                                "arguments": history_entry["arguments"],
                                "execution_time_ms": history_entry["execution_time_ms"],
                                "findings_count": len(evidence),
                                "findings_summary": [f.summary for f in evidence],
                            },
                        )
                batch = [item for item in ordered_results if item is not None]
                for history_entry, tool_message, evidence in batch:
                    executed_tool_calls.append(history_entry)
                    messages.append(tool_message)
                    collected_evidence.extend(evidence)
            else:
                for tc in tool_calls:
                    history_entry, tool_message, evidence = self._run_single_tool_call(
                        tc, turn, tool_dispatcher
                    )
                    executed_tool_calls.append(history_entry)
                    messages.append(tool_message)
                    collected_evidence.extend(evidence)
                    _emit(
                        "orchestrator_tool_done",
                        f"Tool '{history_entry['tool']}' completed ({history_entry['execution_time_ms']} ms, {len(evidence)} indicator(s))",
                        data={
                            "tool": history_entry["tool"],
                            "arguments": history_entry["arguments"],
                            "execution_time_ms": history_entry["execution_time_ms"],
                            "findings_count": len(evidence),
                            "findings_summary": [f.summary for f in evidence],
                        },
                    )

        return {
            "final_response": messages[-1].get("content", "") or "",
            "tool_history": executed_tool_calls,
            "evidence_items": collected_evidence,
            "turns": max_turns,
        }


"""Talking to the AI models.

Text work (writing, editing, research analysis, comment triage, lessons) goes through the engine's LLM layer,
so any provider the engine supports works (LLM_PROVIDER). Looking at frames (the edit review) needs a model
that can see images: that uses Claude directly through the Anthropic SDK (ANTHROPIC_API_KEY)."""

from __future__ import annotations

import base64
import json
import logging
import os

log = logging.getLogger("shortsbot.ai")


def engine_llm(settings):
    from purffle_shorts.llm import LLM
    return LLM(settings)


def vision_available() -> bool:
    return bool(os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN"))


def vision_json(model: str, images: list[tuple[bytes, str]], prompt: str, schema: dict,
                system: str = "", effort: str = "medium") -> dict:
    """Show Claude some JPEG images (each with a caption) and get JSON matching ``schema`` back."""
    import anthropic

    client = anthropic.Anthropic()
    content: list[dict] = []
    for data, caption in images:
        content.append({"type": "text", "text": caption})
        content.append({"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                                    "data": base64.b64encode(data).decode()}})
    content.append({"type": "text", "text": prompt})
    kwargs = dict(
        model=model,
        max_tokens=16000,
        messages=[{"role": "user", "content": content}],
        output_config={"effort": effort, "format": {"type": "json_schema", "schema": schema}},
    )
    if system:
        kwargs["system"] = system
    # Refusal fallbacks route a declined request to another model inside the same call.
    response = client.beta.messages.create(betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kwargs)
    if response.stop_reason == "refusal":
        raise RuntimeError("the vision review was declined")
    text = next((b.text for b in response.content if b.type == "text"), "")
    return json.loads(text)

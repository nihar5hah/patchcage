"""Model gateways: the engine's only path to a model."""

from patchcage.gateway.base import (
    GatewayError,
    InvalidModelOutput,
    ModelGateway,
    ModelHealth,
    ModelUnavailable,
)
from patchcage.gateway.openai_compat import (
    OpenAICompatGateway,
    compose_system_prompt,
    render_system_prompt,
)
from patchcage.gateway.scripted import ScriptedGateway, ScriptExhaustedError

__all__ = [
    "GatewayError",
    "InvalidModelOutput",
    "ModelGateway",
    "ModelHealth",
    "ModelUnavailable",
    "OpenAICompatGateway",
    "ScriptExhaustedError",
    "ScriptedGateway",
    "compose_system_prompt",
    "render_system_prompt",
]
